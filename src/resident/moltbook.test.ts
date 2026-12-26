import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoltbookChallengeMissingError, MoltbookClient, MoltbookError, MoltbookUnknownResultError, MOLTBOOK_API } from './moltbook.js';

interface Call {
  url: string;
  init: RequestInit;
}
type Reply = { status?: number; body?: unknown; raw?: string };

function fake(replies: Reply[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(i++, replies.length - 1)];
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const rawComment = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  content: `text ${id}`,
  author: { id: `a-${id}`, name: `n-${id}` },
  created_at: '2026-12-12T10:00:00.000Z',
  is_spam: false,
  is_deleted: false,
  replies: [],
  ...extra,
});

test('refuses a base on another host', () => {
  assert.throws(() => new MoltbookClient('k', fetch, 'https://moltbook.com.evil.test/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'http://www.moltbook.com/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'https://www.moltbook.com.evil.test/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'not a url'));
  assert.doesNotThrow(() => new MoltbookClient('k', fetch, MOLTBOOK_API));
});

test('comments flattens the tree and follows the cursor', async () => {
  const { fn, calls } = fake([
    { body: { comments: [rawComment('c1', { replies: [rawComment('c2', { parent_id: 'c1' })] })], has_more: true, next_cursor: 'CUR 1' } },
    { body: { comments: [rawComment('c3')], has_more: false, next_cursor: null } },
  ]);
  const all = await new MoltbookClient('k', fn).comments('p1');
  assert.deepEqual(all.map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.equal(all[1].parentId, 'c1');
  assert.equal(all[0].parentId, undefined);
  assert.equal(all[0].postId, 'p1');
  assert.equal(all[0].text, 'text c1');
  assert.equal(all[0].authorId, 'a-c1');
  assert.equal(all[0].authorName, 'n-c1');
  assert.equal(typeof all[0].createdAt, 'number');
  assert.equal(all[0].createdAt, Date.parse('2026-12-12T10:00:00.000Z'));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/posts/p1/comments?sort=new&limit=100`);
  assert.equal(calls[1].url, `${MOLTBOOK_API}/posts/p1/comments?sort=new&limit=100&cursor=CUR%201`);
});

test('comments reads a thread nested deeper than the call stack', async () => {
  // Built as text: JSON.stringify of this tree overflows the same stack the reader must not.
  let inner = '{"id":"leaf","content":"x","author":{"id":"a","name":"n"},"created_at":"2026-12-12T10:00:00.000Z","replies":[]}';
  for (let i = 19999; i >= 0; i--) {
    inner = `{"id":"c${i}","content":"x","author":{"id":"a","name":"n"},"created_at":"2026-12-12T10:00:00.000Z","replies":[${inner}]}`;
  }
  const { fn } = fake([{ raw: `{"comments":[${inner}],"has_more":false}` }]);
  const all = await new MoltbookClient('k', fn).comments('p1');
  assert.equal(all.length, 20001);
  assert.equal(all[0].id, 'c0');
  assert.equal(all[all.length - 1].id, 'leaf');
});

test('comments stops after 10 pages', async () => {
  const { fn, calls } = fake([{ body: { comments: [rawComment('c')], has_more: true, next_cursor: 'x' } }]);
  const all = await new MoltbookClient('k', fn).comments('p1');
  assert.equal(calls.length, 10);
  assert.equal(all.length, 10);
});

test('a comment with no author is kept with empty authorId and authorName', async () => {
  const { fn } = fake([{ body: { comments: [{ id: 'c9', content: 'hi', created_at: '2026-12-12T10:00:00Z' }], has_more: false } }]);
  const [c] = await new MoltbookClient('k', fn).comments('p1');
  assert.equal(c.id, 'c9');
  assert.equal(c.authorId, '');
  assert.equal(c.authorName, '');
  assert.equal(c.isSpam, false);
  assert.equal(c.isDeleted, false);
});

test('comment returns the challenge when verification is required', async () => {
  const v = { verification_code: 'code-1', challenge_text: 'a lobster', expires_at: '2026-12-12T10:05:00.000Z' };
  const top = fake([{ status: 201, body: { success: true, comment: { id: 'n1' }, verification_required: true, verification: v } }]);
  const r1 = await new MoltbookClient('k', top.fn).comment('p1', 'c1', 'hello');
  assert.deepEqual(r1, { id: 'n1', challenge: { code: 'code-1', text: 'a lobster', expiresAt: Date.parse('2026-12-12T10:05:00.000Z') } });
  assert.deepEqual(JSON.parse(top.calls[0].init.body as string), { content: 'hello', parent_id: 'c1' });
  assert.equal(top.calls[0].url, `${MOLTBOOK_API}/posts/p1/comments`);
  assert.equal(top.calls[0].init.method, 'POST');

  const nested = fake([{ status: 201, body: { comment: { id: 'n2', verification_required: true, verification: v } } }]);
  const r2 = await new MoltbookClient('k', nested.fn).comment('p1', 'c1', 'hello');
  assert.equal(r2.id, 'n2');
  assert.equal(r2.challenge?.code, 'code-1');

  const none = fake([{ status: 201, body: { comment: { id: 'n3' } } }]);
  assert.deepEqual(await new MoltbookClient('k', none.fn).comment('p1', 'c1', 'hello'), { id: 'n3' });
});

test('verify: 200 success true, 200/400 wrong answer false, 410 throws', async () => {
  const ok = fake([{ body: { success: true } }]);
  assert.equal(await new MoltbookClient('k', ok.fn).verify('c', '15.00'), true);
  assert.deepEqual(JSON.parse(ok.calls[0].init.body as string), { verification_code: 'c', answer: '15.00' });
  assert.equal(ok.calls[0].url, `${MOLTBOOK_API}/verify`);

  const wrong200 = fake([{ body: { success: false, error: 'Incorrect answer' } }]);
  assert.equal(await new MoltbookClient('k', wrong200.fn).verify('c', '1'), false);

  const wrong400 = fake([{ status: 400, body: { success: false, error: 'Incorrect answer' } }]);
  assert.equal(await new MoltbookClient('k', wrong400.fn).verify('c', '1'), false);

  const gone = fake([{ status: 410, body: { error: 'Verification code expired' } }]);
  await assert.rejects(new MoltbookClient('k', gone.fn).verify('c', '1'), (e: unknown) => e instanceof MoltbookError && e.status === 410);
});

test('a 429 carries retryAfterSeconds', async () => {
  const { fn } = fake([{ status: 429, body: { error: 'Slow down', retry_after_seconds: 42 } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.equal(e.status, 429);
    assert.equal(e.retryAfterSeconds, 42);
    assert.match(e.message, /^429 Slow down$/);
    return true;
  });
});

test('error messages are cut to 200 characters', async () => {
  const { fn } = fake([{ status: 500, body: { message: 'x'.repeat(500) } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && e.message.length === 200);
});

test('an HTML body or broken JSON throws MoltbookError, and the message never contains the key', async () => {
  const key = 'sekret-123';
  const cases: Reply[] = [
    { status: 502, raw: '<html>bad gateway sekret-123</html>' },
    { status: 200, raw: '{broken json' },
    { status: 200, raw: '<html>ok</html>' },
  ];
  for (const r of cases) {
    const { fn } = fake([r]);
    await assert.rejects(new MoltbookClient(key, fn).home(), (e: unknown) => {
      assert.ok(e instanceof MoltbookError);
      assert.ok(!String(e.message).includes(key));
      return true;
    });
  }
  const boom = (async () => {
    throw new Error('connect failed with Bearer sekret-123');
  }) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient(key, boom).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.ok(!String(e.message).includes(key));
    return true;
  });
});

test('every request goes to www.moltbook.com with a Bearer header', async () => {
  const { fn, calls } = fake([
    { body: { activity_on_your_posts: [] } },
    { body: { recentPosts: [] } },
    { body: { comments: [], has_more: false } },
    { status: 201, body: { comment: { id: 'x' } } },
    { body: { success: true } },
    { body: { comments: [], has_more: false } },
    { body: { success: true } },
  ]);
  const c = new MoltbookClient('sekret-123', fn);
  await c.home();
  await c.ownPosts('charterresident');
  await c.comments('p1');
  await c.comment('p1', 'c1', 'hi');
  await c.verify('c', '1');
  await c.commentAlive('p1', 'c1');
  await c.markRead('p1');
  assert.equal(calls.length, 7);
  for (const call of calls) {
    assert.equal(new URL(call.url).host, 'www.moltbook.com');
    assert.equal((call.init.headers as Record<string, string>).Authorization, 'Bearer sekret-123');
    assert.ok(!call.url.includes('sekret-123'));
  }
  assert.equal(calls[6].url, `${MOLTBOOK_API}/notifications/read-by-post/p1`);
  assert.equal(calls[6].init.method, 'POST');
});

test('home maps activity_on_your_posts', async () => {
  const { fn, calls } = fake([
    { body: { activity_on_your_posts: [{ post_id: 'p1', new_notification_count: 3 }, { post_id: 'p2', new_notification_count: 1 }, { new_notification_count: 5 }] } },
  ]);
  const h = await new MoltbookClient('k', fn).home();
  assert.deepEqual(h.activity, [{ postId: 'p1', newCount: 3 }, { postId: 'p2', newCount: 1 }]);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/home`);
});

test('ownPosts returns post ids newest first from the profile route', async () => {
  const { fn, calls } = fake([
    {
      body: {
        recentPosts: [
          { id: 'old', created_at: '2026-12-10T00:00:00Z' },
          { id: 'new', created_at: '2026-12-12T00:00:00Z' },
          { id: 'mid', created_at: '2026-12-11T00:00:00Z' },
        ],
      },
    },
  ]);
  assert.deepEqual(await new MoltbookClient('k', fn).ownPosts('charter resident'), ['new', 'mid', 'old']);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/agents/profile?name=charter%20resident`);
});

test('commentAlive is false when gone, deleted or spam', async () => {
  const page = (cs: unknown[]) => ({ body: { comments: cs, has_more: false } });
  const alive = fake([page([rawComment('c1')])]);
  assert.equal(await new MoltbookClient('k', alive.fn).commentAlive('p', 'c1'), true);
  const gone = fake([page([rawComment('other')])]);
  assert.equal(await new MoltbookClient('k', gone.fn).commentAlive('p', 'c1'), false);
  const del = fake([page([rawComment('c1', { is_deleted: true })])]);
  assert.equal(await new MoltbookClient('k', del.fn).commentAlive('p', 'c1'), false);
  const spam = fake([page([rawComment('c1', { is_spam: true })])]);
  assert.equal(await new MoltbookClient('k', spam.fn).commentAlive('p', 'c1'), false);
});

test('the key is scrubbed from server error text', async () => {
  const { fn } = fake([{ status: 401, body: { error: 'bad key sekret-123 and sekret-123 again' } }]);
  await assert.rejects(new MoltbookClient('sekret-123', fn).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.ok(!e.message.includes('sekret-123'));
    assert.equal(e.message, '401 bad key [redacted] and [redacted] again');
    return true;
  });
});

test('verification required without a challenge throws MoltbookChallengeMissingError (502)', async () => {
  const { fn } = fake([{ status: 201, body: { comment: { id: 'n1' }, verification_required: true } }]);
  await assert.rejects(new MoltbookClient('k', fn).comment('p', 'c', 'hi'), (e: unknown) => {
    assert.ok(e instanceof MoltbookChallengeMissingError);
    assert.ok(e instanceof MoltbookError);
    assert.equal(e.status, 502);
    assert.match(e.message, /challenge is missing/);
    return true;
  });
});

test('a 2xx comment with no id throws MoltbookUnknownResultError', async () => {
  const { fn } = fake([{ status: 201, body: { success: true } }]);
  await assert.rejects(new MoltbookClient('k', fn).comment('p', 'c', 'hi'), (e: unknown) => {
    assert.ok(e instanceof MoltbookUnknownResultError);
    assert.ok(e instanceof MoltbookError);
    return true;
  });
});

test('retry_after_seconds as a numeric string is parsed', async () => {
  const { fn } = fake([{ status: 429, body: { error: 'slow', retry_after_seconds: '30' } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && e.retryAfterSeconds === 30);
  const bad = fake([{ status: 429, body: { error: 'slow', retry_after_seconds: 'soon' } }]);
  await assert.rejects(new MoltbookClient('k', bad.fn).home(), (e: unknown) => e instanceof MoltbookError && e.retryAfterSeconds === undefined);
});

test('every fetch passes redirect error', async () => {
  const { fn, calls } = fake([{ body: {} }]);
  await new MoltbookClient('k', fn).home();
  assert.equal(calls[0].init.redirect, 'error');
});

test('comment: the live shape (2026-12-13) has no verification_required flag; a pending status with a challenge is a challenge', async () => {
  // What POST /posts/:id/comments answered on 2026-12-13: no flag anywhere, the challenge under comment.verification.
  const live = {
    success: true,
    message: 'Comment added!',
    comment: {
      id: 'n9',
      verification_status: 'pending',
      verificationStatus: 'pending',
      verification: { verification_code: 'moltbook_verify_x', challenge_text: 'Lo]bSt-Er SwImS^ aT/ FoUr', expires_at: '2026-12-13 10:10:08.172172+00' },
    },
  };
  const r = await new MoltbookClient('k', fake([{ status: 201, body: live }]).fn).comment('p1', 'c1', 'hello');
  assert.equal(r.id, 'n9');
  assert.equal(r.challenge?.code, 'moltbook_verify_x');
  assert.equal(r.challenge?.text, 'Lo]bSt-Er SwImS^ aT/ FoUr');
});

test('comment: a pending status with no challenge is a missing challenge, never a published reply', async () => {
  for (const body of [{ comment: { id: 'n1', verification_status: 'pending' } }, { comment: { id: 'n1', verificationStatus: 'pending' } }, { comment: { id: 'n1' }, verification_status: 'pending' }]) {
    await assert.rejects(new MoltbookClient('k', fake([{ status: 201, body }]).fn).comment('p', 'c', 'hi'), MoltbookChallengeMissingError);
  }
});

test('comment: a verified status with no challenge is published', async () => {
  const body = { comment: { id: 'n1', verification_status: 'verified' } };
  assert.deepEqual(await new MoltbookClient('k', fake([{ status: 201, body }]).fn).comment('p', 'c', 'hi'), { id: 'n1' });
});

test('a repeat that Moltbook answers with the earlier item is an error, not a missing challenge', async () => {
  const { fn } = fake([{ status: 200, body: { success: true, already_existed: true, post: { id: 'p1', verification_status: 'pending' } } }]);
  await assert.rejects(new MoltbookClient('k', fn).createPost('agents', 'T', 'B'), (e: unknown) => e instanceof MoltbookError && e.status === 409 && /already exists as p1/.test(e.message));
});
