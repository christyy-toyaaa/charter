import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cli, USAGE, type CliIo } from './cli.js';
import type { Actions } from './server.js';

const ID = 'e'.repeat(32);

/** Actions that record what they were asked and answer with it. */
function io(files: Record<string, string> = {}, stdin = '') {
  const calls: unknown[][] = [];
  let made = 0;
  const rec =
    (name: string) =>
    async (...a: unknown[]) => {
      calls.push([name, ...a]);
      return { did: name };
    };
  const actions = {
    offers: rec('offers'),
    wallet: rec('wallet'),
    runPython: rec('runPython'),
    runRattle: rec('runRattle'),
    fetchPages: rec('fetchPages'),
    rentHome: rec('rentHome'),
    lease: rec('lease'),
    receipt: rec('receipt'),
    extend: rec('extend'),
    sleep: rec('sleep'),
    wake: rec('wake'),
    pitch: rec('pitch'),
    grantStatus: rec('grantStatus'),
  } as unknown as Actions;
  const i: CliIo = {
    actions: () => {
      made++;
      return actions;
    },
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: no such file, open '${p}'`);
      return files[p]!;
    },
    readStdin: async () => stdin,
    publish: async () => assert.fail('not asked to publish'),
  };
  return { i, calls, made: () => made };
}

test('each command calls its action with what was typed and prints one JSON document', async () => {
  const t = io({ 'job.py': 'print(1)', 'keys.pub': '# mine\nssh-ed25519 AAAA one\n\nssh-ed25519 BBBB two\n' }, 'print(2)');
  const run = async (...argv: string[]) => {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 0, r.out);
    assert.doesNotThrow(() => JSON.parse(r.out));
  };
  await run('offers');
  await run('wallet');
  await run('run-python', 'job.py');
  await run('run-python', '-', '--wait', '120');
  await run('fetch', 'https://a.example', 'https://b.example', '--wait', '200');
  await run('rent-home', 'keys.pub');
  await run('rent-home', 'keys.pub', '--image', 'charter-hermes');
  await run('lease', ID);
  await run('extend', ID, '3');
  await run('sleep', ID);
  await run('sleep', ID, '--wake-in', '8h', '--every', '1d', '--awake', '30m');
  await run('sleep', ID, '--wake-at', '2027-01-31T08:00:00Z');
  await run('wake', ID);
  assert.deepEqual(t.calls, [
    ['offers'],
    ['wallet'],
    ['runPython', 'print(1)', undefined, undefined],
    ['runPython', 'print(2)', 120, undefined],
    ['fetchPages', ['https://a.example', 'https://b.example'], 200, undefined],
    ['rentHome', ['ssh-ed25519 AAAA one', 'ssh-ed25519 BBBB two'], undefined, undefined],
    ['rentHome', ['ssh-ed25519 AAAA one', 'ssh-ed25519 BBBB two'], 'charter-hermes', undefined],
    ['lease', ID],
    ['extend', ID, 3],
    ['sleep', ID, {}],
    ['sleep', ID, { wakeInMinutes: 480, everyMinutes: 1440, awakeMinutes: 30 }],
    ['sleep', ID, { wakeAt: '2027-01-31T08:00:00Z' }],
    ['wake', ID],
  ]);
});

test('--referral on run-python, fetch and rent-home reaches the action', async () => {
  const ref = '0xab5801a7d398351b8be11c439e05c5b3259aec9b';
  const t = io({ 'job.py': 'print(1)', 'keys.pub': 'ssh-ed25519 AAAA one\n' });
  for (const argv of [
    ['run-python', 'job.py', '--referral', ref],
    ['fetch', 'https://a.example', '--wait', '90', '--referral', ref],
    ['rent-home', 'keys.pub', '--image', 'charter-hermes', '--referral', ref],
  ]) {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 0, r.out);
    assert.doesNotThrow(() => JSON.parse(r.out));
  }
  assert.deepEqual(t.calls, [
    ['runPython', 'print(1)', undefined, ref],
    ['fetchPages', ['https://a.example'], 90, ref],
    ['rentHome', ['ssh-ed25519 AAAA one'], 'charter-hermes', ref],
  ]);
});

test('a bad or misplaced --referral exits 2 before reading files or making actions', async () => {
  const ref = '0xab5801a7d398351b8be11c439e05c5b3259aec9b';
  const t = io();
  for (const argv of [
    ['run-python', 'missing.py', '--referral', 'not-an-address'],
    ['run-python', 'missing.py', '--referral'],
    ['fetch', 'https://a.example', '--referral', '0x1234'],
    ['rent-home', 'missing.pub', '--referral', '0xzzzz'],
    ['offers', '--referral', ref],
    ['extend', ID, '1', '--referral', ref],
  ]) {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(JSON.parse(r.out).error, /charter-mcp --help/);
  }
  assert.equal(t.made(), 0);
  assert.deepEqual(t.calls, []);
});

test('--wait only accepts 10 to 240 seconds, and 010 counts as 10', async () => {
  const t = io({}, 'print(2)');
  for (const wait of ['0', '9', '241', '999']) {
    const r = await cli(['run-python', '-', '--wait', wait], t.i);
    assert.equal(r.code, 2, `--wait ${wait}`);
    assert.match(JSON.parse(r.out).error, /charter-mcp --help/);
  }
  assert.deepEqual(t.calls, []);
  assert.equal(t.made(), 0);
  for (const [wait, want] of [['010', 10], ['10', 10], ['240', 240]] as const) {
    const r = await cli(['run-python', '-', '--wait', wait], t.i);
    assert.equal(r.code, 0, `--wait ${wait}: ${r.out}`);
  }
  assert.deepEqual(t.calls, [
    ['runPython', 'print(2)', 10, undefined],
    ['runPython', 'print(2)', 10, undefined],
    ['runPython', 'print(2)', 240, undefined],
  ]);
});

test('extend only accepts 1 to 24 intervals', async () => {
  const t = io();
  for (const hours of ['0', '00', '25', '99', '100']) {
    const r = await cli(['extend', ID, hours], t.i);
    assert.equal(r.code, 2, `extend ${hours}`);
    assert.match(JSON.parse(r.out).error, /charter-mcp --help/);
  }
  assert.deepEqual(t.calls, []);
  assert.equal(t.made(), 0);
  for (const hours of ['1', '01', '09', '24']) {
    const r = await cli(['extend', ID, hours], t.i);
    assert.equal(r.code, 0, `extend ${hours}: ${r.out}`);
  }
  assert.deepEqual(t.calls, [
    ['extend', ID, 1],
    ['extend', ID, 1],
    ['extend', ID, 9],
    ['extend', ID, 24],
  ]);
});

test('a command typed wrong is refused with exit 2 before any action runs', async () => {
  const t = io({ 'job.py': 'x' });
  for (const argv of [
    [],
    ['rent'],
    ['offers', '--wait', '10'],
    ['run-python'],
    ['run-python', 'job.py', 'extra.py'],
    ['run-python', 'job.py', '--wait'],
    ['run-python', 'job.py', '--wait', 'soon'],
    ['run-python', 'job.py', '--pay', 'more'],
    ['fetch'],
    ['rent-home'],
    ['lease'],
    ['extend', ID],
    ['extend', ID, 'many'],
    ['extend', ID, '1.5'],
    ['sleep'],
    ['sleep', ID, '--wake-in', '8'],
    ['sleep', ID, '--wake-in', '0h'],
    ['sleep', ID, '--wakeat', '1'],
    ['wake'],
    ['wake', ID, '--wake-in', '1h'],
    ['run-python', 'job.py', '--wait', '10', '--wait', '20'],
    ['exec', ID, 'ls', '--root', '--root'],
  ]) {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(JSON.parse(r.out).error, /charter-mcp --help/);
  }
  assert.deepEqual(t.calls, []);
});

test('a failure in an action is one JSON error and exit 1', async () => {
  const t = io();
  (t.i.actions() as unknown as Record<string, unknown>).lease = async () => {
    throw new Error('the door does not know this lease');
  };
  const r = await cli(['lease', ID], t.i);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out), { error: 'the door does not know this lease' });
  const missing = await cli(['run-python', 'nope.py'], io().i);
  assert.equal(missing.code, 1);
  assert.match(JSON.parse(missing.out).error, /ENOENT/);
});

test('the usage text marks every paid command and has no em dash', () => {
  for (const line of USAGE.split('\n')) {
    const paid = /charter-mcp (run-python|run-rattle|fetch|rent-home|extend) /.test(line);
    if (paid) assert.match(line + USAGE, /PAID/);
  }
  assert.equal((USAGE.match(/PAID/g) ?? []).length, 5);
  assert.ok(!USAGE.includes(String.fromCharCode(0x2014)));
});

test('cli pitch reads keys and pitch from files', async () => {
  const t = io({ 'keys.pub': '# mine\nssh-ed25519 AAAA one\n', 'pitch.txt': 'I run a bot.\nIt needs a home.\n', 'tok.txt': 'secret\n' });
  const run = async (...argv: string[]) => {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 0, r.out);
  };
  await run('pitch', '--name', 'Ada', '--keys', 'keys.pub', '--pitch-file', 'pitch.txt');
  await run('pitch', '--name', 'Ada', '--keys', 'keys.pub', '--pitch-file', 'pitch.txt', '--image', 'charter-hermes', '--link', 'https://example.com');
  await run('grant', '--id', 'g1', '--token-file', 'tok.txt');
  assert.deepEqual(t.calls, [
    ['pitch', { name: 'Ada', pitch: 'I run a bot.\nIt needs a home.', sshKeys: ['ssh-ed25519 AAAA one'] }],
    ['pitch', { name: 'Ada', pitch: 'I run a bot.\nIt needs a home.', sshKeys: ['ssh-ed25519 AAAA one'], image: 'charter-hermes', link: 'https://example.com' }],
    ['grantStatus', 'g1', 'secret'],
  ]);
  for (const argv of [['pitch', '--name', 'Ada'], ['pitch', '--keys', 'keys.pub', '--pitch-file', 'pitch.txt'], ['grant', '--id', 'g1'], ['grant', '--token-file', 'tok.txt']]) {
    const r = await cli(argv, t.i);
    assert.equal(r.code, 2, argv.join(' '));
  }
  assert.ok(!USAGE.includes('PAID, one interval: pitch'));
  assert.match(USAGE, /charter-mcp pitch[^\n]*\n\s+free: pitch/);
});

test('receipt takes one leaseId and asks for that lease\'s receipt', async () => {
  const t = io();
  const r = await cli(['receipt', ID], t.i);
  assert.equal(r.code, 0);
  assert.deepEqual(t.calls, [['receipt', ID]]);
  assert.equal((await cli(['receipt'], io().i)).code, 2);
  assert.equal((await cli(['receipt', ID, 'extra'], io().i)).code, 2);
  assert.match(USAGE, /charter-mcp receipt <leaseId>/);
});

const HOME = { leaseId: ID, state: 'running', ssh: { host: '37.27.86.235', port: 22003, user: 'tenant', how: 'Plain SSH: ssh -p 22003 tenant@37.27.86.235' }, http: { url: 'https://h0123456789abcdef.homes.example.net', port: 8080 } };

test('publish: reads the lease, sends the folder to its home and prints the address', async () => {
  const asked: unknown[][] = [];
  const run = (argv: string[], lease: unknown) =>
    cli(argv, {
      ...io().i,
      actions: () => ({ lease: async () => ({ lease }) }) as unknown as Actions,
      publish: async (...a) => (asked.push(a), { url: HOME.http.url, files: 1, bytes: 2, skipped: [], index: true, live: true }),
    });
  const r = await run(['publish', './site', '--lease', ID, '--identity', 'id'], HOME);
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(r.out).url, HOME.http.url);
  assert.deepEqual(asked, [['./site', { ssh: { host: '37.27.86.235', port: 22003 }, url: HOME.http.url }, 'id']]);
  for (const [lease, why] of [
    [{ ...HOME, http: undefined }, /no web address/],
    [{ ...HOME, ssh: { ...HOME.ssh, host: '-oProxyCommand=x', how: 'The host sent an address that is not a valid ssh login' } }, /no ssh address/],
    [{ ...HOME, state: 'closed' }, /closed/],
  ] as const) {
    const bad = await run(['publish', './site', '--lease', ID], lease);
    assert.equal(bad.code, 1);
    assert.match(JSON.parse(bad.out).error, why);
  }
  assert.equal(asked.length, 1, 'nothing was sent');
  assert.equal((await run(['publish', './site'], HOME)).code, 2);
  assert.equal((await run(['publish', '--lease', ID], HOME)).code, 2);
});

test('publish says why when the address was not seen serving the files', async () => {
  const run = async (http: object) =>
    JSON.parse(
      (await cli(['publish', 'd', '--lease', ID], {
        ...io().i,
        actions: () => ({ lease: async () => ({ lease: { ...HOME, http } }) }) as unknown as Actions,
        publish: async () => ({ url: HOME.http.url, files: 1, bytes: 2, skipped: [], index: true, live: false }),
      })).out,
    ).note as string;
  assert.match(await run(HOME.http), /port 8080/);
  assert.match(await run({ ...HOME.http, static: true }), /in a minute/);
});

test('run-rattle takes one crate folder, --unproved, --wait and --referral', async () => {
  const t = io();
  const ref = `0x${'1'.repeat(40)}`;
  for (const argv of [['./c'], ['./c', '--unproved'], ['--unproved', './c', '--wait', '200', '--referral', ref]]) {
    const r = await cli(['run-rattle', ...argv], t.i);
    assert.equal(r.code, 0, r.out);
  }
  assert.deepEqual(t.calls, [
    ['runRattle', { crateDir: './c', prove: true }, undefined, undefined],
    ['runRattle', { crateDir: './c', prove: false }, undefined, undefined],
    ['runRattle', { crateDir: './c', prove: false }, 200, ref],
  ]);
  for (const argv of [[], ['./a', './b'], ['./a', '--prove']]) assert.equal((await cli(['run-rattle', ...argv], t.i)).code, 2, argv.join(' '));
  assert.equal((await cli(['run-python', 'x.py', '--unproved'], t.i)).code, 2, 'a flag of run-rattle only');
});

test('exec, put and get pass what was typed, and exec exits 1 when the command failed', async () => {
  const asked: unknown[][] = [];
  let answer: unknown = { exitCode: 0 };
  const act = (name: string) => async (...a: unknown[]) => (asked.push([name, ...a]), answer);
  const run = (...argv: string[]) => cli(argv, { ...io({}, 'typed').i, actions: () => ({ homeExec: act('exec'), homePut: act('put'), homeGet: act('get') }) as unknown as Actions });
  assert.equal((await run('exec', ID, 'ls -la', '--timeout', '9', '--root', '--identity', 'k', '--accept-host-key', 'SHA256:x')).code, 0);
  assert.equal((await run('exec', ID, 'x', '--background')).code, 0);
  await run('put', ID, 'a.sh', 'b.sh', '--executable');
  await run('put', ID, '-', 'b.sh');
  await run('get', ID, 'out', 'here', '--overwrite');
  await run('get', ID, 'out');
  assert.deepEqual(asked, [
    ['exec', ID, { command: 'ls -la', timeoutSeconds: 9, person: true, user: 'root', identity: 'k', acceptHostKey: 'SHA256:x' }],
    ['exec', ID, { command: 'x', background: true, person: true }],
    ['put', ID, { path: 'b.sh', localPath: 'a.sh', executable: true, person: true }],
    ['put', ID, { path: 'b.sh', content: 'typed', person: true }],
    ['get', ID, { path: 'out', localPath: 'here', overwrite: true, person: true }],
    ['get', ID, { path: 'out', person: true }],
  ]);
  for (const [a, code] of [[{ exitCode: 3, stdout: 's' }, 1], [{ exitCode: null, timedOut: true }, 1], [{ state: 'running', exitCode: null }, 0], [{ state: 'stopped', exitCode: null }, 1]] as const) {
    answer = a;
    const r = await run('exec', ID, '--job', 'a'.repeat(16));
    assert.equal(r.code, code);
    assert.deepEqual(JSON.parse(r.out), a);
  }
  for (const argv of [['exec', ID], ['exec', ID, 'ls', '-la'], ['exec', ID, 'ls', 'b'], ['exec', ID, 'x', '--job', 'j'], ['exec', ID, 'x', '--timeout', '1s'], ['put', ID, 'a'], ['get', ID]]) assert.equal((await run(...argv)).code, 2, argv.join(' '));
});

test('rent-home --charter-key rents with the key kept on this machine', async () => {
  const t = io();
  assert.equal((await cli(['rent-home', '--charter-key'], t.i)).code, 0);
  assert.equal((await cli(['rent-home', '--charter-key', 'keys.pub'], t.i)).code, 2);
  assert.deepEqual(t.calls, [['rentHome', undefined, undefined, undefined]]);
});
