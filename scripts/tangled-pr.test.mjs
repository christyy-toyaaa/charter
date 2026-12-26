import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountOf, Refused, tangled, UPSTREAM } from './tangled-pr.mjs';

const account = { handle: 'alice.tngl.sh', did: 'did:plc:alice', pds: 'https://pds.example', password: 'app-secret' };
const FORK = 'did:plc:fork';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const body = 'Closes https://github.com/drew-dot-com/charter/issues/5';

function world({ forks = [{ did: FORK, owner: account.did }], state = 'open', pulls = [], pullPages, commentPages, pullAnswer, refuse, files = 'src/a.ts', pushed = HEAD, branch = 'fix/a' } = {}) {
  // A paged list answer: page n is asked for with cursor n, and carries the next cursor while one is left.
  const paged = (pages, single) => (url) => {
    if (!pages) return { items: single };
    const at = Number(url.searchParams.get('cursor') ?? 0);
    return { items: pages[at] ?? [], ...(at + 1 < pages.length ? { cursor: String(at + 1) } : {}) };
  };
  const writes = [];
  const sentPasswordTo = [];
  const answers = {
    'com.atproto.server.createSession': () => ({ accessJwt: 'access' }),
    'com.atproto.server.getServiceAuth': (url) => ({ token: `for ${url.searchParams.get('lxm')}` }),
    'org.tangled.repo.listForks': () => ({
      items: forks.map(({ did, owner }) => ({ uri: `at://${did}/org.tangled.repo.manifest/self`, value: { declaration: { owner } } })),
    }),
    'org.tangled.repo.getRepoByRepoDid': () => ({ value: { declaration: { owner: 'did:plc:owner' } } }),
    'org.tangled.repo.listPulls': pullAnswer ?? paged(pullPages, pulls),
    'com.atproto.repo.getRecord': (url) => ({
      uri: `at://${UPSTREAM}/org.tangled.track.ticket/${url.searchParams.get('rkey')}`,
      cid: 'cid-1',
      value: { title: { text: 'fix: a' }, state, 'x-tngl-editor': account.did },
    }),
    'org.tangled.feed.listComments': paged(commentPages, [{ editor: 'did:plc:owner', createdAt: '2027-01-02T00:00:00Z', body: { text: 'Please add a test.' } }]),
    'com.atproto.repo.createRecord': () => ({ uri: `at://${UPSTREAM}/org.tangled.track.ticket/7` }),
    'com.atproto.repo.putRecord': () => ({}),
    'org.tangled.review.submitPatch': () => ({}),
  };
  const fetcher = async (address, init) => {
    const url = new URL(address);
    const method = url.pathname.replace('/xrpc/', '');
    if (init.body?.includes(account.password)) sentPasswordTo.push(url.origin);
    if (url.origin === 'https://knot.slop.cash' && init.method === 'POST')
      writes.push({ method, body: JSON.parse(init.body), token: init.headers.authorization });
    if (method === refuse) return Response.json({ error: 'Forbidden' }, { status: 403 });
    return Response.json(answers[method](url));
  };
  const git = (command) =>
    ({
      branch,
      'rev-parse': HEAD,
      'ls-remote': pushed ? `${pushed}\trefs/heads/${branch}` : '',
      fetch: '',
      'merge-base': BASE,
      diff: files,
    })[command];
  return { api: tangled({ fetcher, git, account }), writes, sentPasswordTo };
}

const refusal = (pattern) => (error) => error instanceof Refused && pattern.test(error.message);

test('open files the ticket, then the round from the fork, each with its own token', async () => {
  const { api, writes, sentPasswordTo } = world();
  assert.equal(await api.open('fix: a', body), '7');
  assert.deepEqual(writes.map((write) => [write.method, write.token]), [
    ['com.atproto.repo.createRecord', 'Bearer for com.atproto.repo.createRecord'],
    ['org.tangled.review.submitPatch', 'Bearer for org.tangled.review.submitPatch'],
  ]);
  assert.equal(writes[0].body.record.targetBranch, 'main');
  assert.deepEqual(writes[1].body.patch, { ticket: '7', sourceRepo: FORK, sourceBranch: 'fix/a', base: { oid: BASE }, head: { oid: HEAD } });
  assert.deepEqual(sentPasswordTo, ['https://pds.example']);
});

for (const [name, setup, title, text, pattern] of [
  ['the body names no issue', {}, 'fix: a', 'Closes #5', /full address/],
  ['there is no fork', { forks: [{ did: FORK, owner: 'did:plc:bob' }] }, 'fix: a', body, /press Fork/],
  ['the branch is not pushed', { pushed: '' }, 'fix: a', body, /git push git@tangled\.org:did:plc:fork fix\/a/],
  ['the fork holds an older commit', { pushed: BASE }, 'fix: a', body, /not pushed/],
  ['the branch is main', { branch: 'main' }, 'fix: a', body, /branch of your own/],
  ['nothing changed', { files: '' }, 'fix: a', body, /changes nothing/],
  ['a workflow changed', { files: 'src/a.ts\n.github/workflows/ci.yml' }, 'fix: a', body, /ci\.yml/],
  [
    'the same pull request is already open',
    { pulls: [{ author: account.did, state: 'open', uri: 'at://x/y/4', value: { title: { text: 'fix: a' } } }] },
    'fix: a',
    body,
    /pull request 4 open/,
  ],
])
  test(`open writes nothing when ${name}`, async () => {
    const { api, writes } = world(setup);
    await assert.rejects(api.open(title, text), refusal(pattern));
    assert.deepEqual(writes, []);
  });

test('a refused round names the pull request to update', async () => {
  const { api } = world({ refuse: 'org.tangled.review.submitPatch' });
  await assert.rejects(api.open('fix: a', body), refusal(/run update 7: HTTP 403 Forbidden/));
});

test('update sends a round to an open pull request and refuses a finished one', async () => {
  const { api, writes } = world();
  assert.equal(await api.update('7'), HEAD);
  assert.deepEqual(writes.map((write) => write.method), ['org.tangled.review.submitPatch']);
  await assert.rejects(world({ state: 'completed' }).api.update('7'), refusal(/is completed/));
});

test('close replaces the record it read', async () => {
  const { api, writes } = world();
  await api.close('7');
  assert.deepEqual(writes[0].body, {
    repo: UPSTREAM,
    collection: 'org.tangled.track.ticket',
    rkey: '7',
    record: { title: { text: 'fix: a' }, state: 'closed' },
    swapRecord: 'cid-1',
  });
});

test('open refuses a duplicate title that is past the first page of pulls, and writes nothing', async () => {
  const other = { author: 'did:plc:bob', state: 'open', uri: 'at://x/y/3', value: { title: { text: 'fix: b' } } };
  const mine = { author: account.did, state: 'open', uri: 'at://x/y/4', value: { title: { text: 'fix: a' } } };
  const { api, writes } = world({ pullPages: [[other], [mine]] });
  await assert.rejects(api.open('fix: a', body), refusal(/pull request 4 open/));
  assert.deepEqual(writes, []);
});

test('open refuses a list answer whose cursor never moves on, instead of paging forever', async () => {
  const stuck = world({ pullAnswer: () => ({ items: [], cursor: 'same' }) });
  await assert.rejects(stuck.api.open('fix: a', body), refusal(/cursor/));
  assert.deepEqual(stuck.writes, []);
  const malformed = world({ pullAnswer: () => ({ items: 'nope' }) });
  await assert.rejects(malformed.api.open('fix: a', body), refusal(/could not be listed/));
  assert.deepEqual(malformed.writes, []);
});

test('status gives the comments past the first page too', async () => {
  const comment = (text) => ({ editor: 'did:plc:owner', createdAt: '2027-01-02T00:00:00Z', body: { text } });
  const { api } = world({ commentPages: [[comment('First.')], [comment('Second.')]] });
  assert.deepEqual((await api.status('7')).comments.map((c) => c.text), ['First.', 'Second.']);
});

test('status gives the state and the comments', async () => {
  assert.deepEqual(await world().api.status('7'), {
    title: 'fix: a',
    state: 'open',
    comments: [{ by: 'did:plc:owner', at: '2027-01-02T00:00:00Z', text: 'Please add a test.' }],
  });
});

test('a password is offered only to an https server of an account that claims the handle', async () => {
  const answering = (document) => async (url) =>
    Response.json(url.includes('resolveHandle') ? { did: 'did:plc:alice' } : document);
  const service = [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example' }];
  assert.deepEqual(await accountOf(answering({ alsoKnownAs: ['at://alice.tngl.sh'], service }), 'alice.tngl.sh'), {
    handle: 'alice.tngl.sh',
    did: 'did:plc:alice',
    pds: 'https://pds.example',
  });
  await assert.rejects(accountOf(answering({ alsoKnownAs: ['at://mallory.example'], service }), 'alice.tngl.sh'), refusal(/does not claim/));
  await assert.rejects(
    accountOf(
      answering({ alsoKnownAs: ['at://alice.tngl.sh'], service: [{ id: '#atproto_pds', serviceEndpoint: 'http://pds.example' }] }),
      'alice.tngl.sh',
    ),
    refusal(/no https/),
  );
});
