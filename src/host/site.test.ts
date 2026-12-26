import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execBytes } from '../exec.js';
import { SITE_MAX_BYTES, SITE_MAX_FILES, tarOf } from '../publish.js';
import { parseSite, siteReader, dockerSiteCopy, type Site } from './site.js';

const files = (s: Site | 'too_big'): Record<string, string> => {
  assert.notEqual(s, 'too_big');
  return Object.fromEntries([...(s as Site)].map(([k, v]) => [k, v.toString('utf8')]));
};
/** The archive `docker cp <box>:/home/tenant/charter-public -` writes: every name under the folder's own. */
const archive = (entries: Record<string, string | Buffer>): Buffer =>
  tarOf(Object.entries(entries).map(([path, data]) => ({ path: `charter-public/${path}`, data: Buffer.from(data) })));

test('parseSite: regular files are kept by their path in the folder, long and non-ASCII names too', () => {
  const long = `${'d'.repeat(90)}/${'f'.repeat(90)}.html`;
  assert.deepEqual(files(parseSite(archive({ 'index.html': 'hi', 'a/b.css': 'x', [long]: 'long', 'été.html': 'e' }))), { 'index.html': 'hi', 'a/b.css': 'x', [long]: 'long', 'été.html': 'e' });
});

test('parseSite: a real tar with symlinks and hard links gives only the regular files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'site-'));
  const pub = join(dir, 'charter-public');
  mkdirSync(join(pub, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'secret'), 'secret');
  writeFileSync(join(pub, 'a.txt'), 'a');
  writeFileSync(join(pub, 'sub', 'b.txt'), 'b');
  symlinkSync('/etc/passwd', join(pub, 'passwd'));
  symlinkSync('../secret', join(pub, 'secret'));
  symlinkSync('/etc', join(pub, 'etc'));
  linkSync(join(pub, 'a.txt'), join(pub, 'z-hard.txt'));
  const tar = execFileSync('tar', ['-cf', '-', '-C', dir, 'charter-public'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const got = files(parseSite(tar));
  assert.deepEqual(Object.values(got).sort(), ['a', 'b']);
  assert.ok(!('passwd' in got) && !('secret' in got));
});

test('parseSite: names that climb out, hidden names and names outside the folder are left out; .well-known stays', () => {
  const tar = tarOf([
    { path: 'charter-public/../evil', data: Buffer.from('x') },
    { path: 'other/file', data: Buffer.from('x') },
    { path: 'charter-public/.env', data: Buffer.from('x') },
    { path: 'charter-public/.git/config', data: Buffer.from('x') },
    { path: 'charter-public/.well-known/card.json', data: Buffer.from('ok') },
  ]);
  assert.deepEqual(files(parseSite(tar)), { '.well-known/card.json': 'ok' });
});

test('parseSite: over the size cap or the file cap the whole site is too big', () => {
  const half = Buffer.alloc(SITE_MAX_BYTES / 2);
  assert.notEqual(parseSite(archive({ a: half, b: half })), 'too_big', 'exactly the cap is served');
  assert.equal(parseSite(archive({ a: half, b: half, c: 'x' })), 'too_big');
  const many = Object.fromEntries(Array.from({ length: SITE_MAX_FILES + 1 }, (_, i) => [`f${i}`, '']));
  assert.equal(parseSite(archive(many)), 'too_big');
});

test('parseSite: a cut or damaged archive throws, so it is never served as a whole site', () => {
  const tar = archive({ a: 'x'.repeat(2000) });
  assert.throws(() => parseSite(tar.subarray(0, 1024)));
  const bad = Buffer.from(tar);
  bad.write('zzzzzzzz', 124);
  assert.throws(() => parseSite(bad));
});

test('siteReader: one copy serves every request until it is old, and requests at once share it', async () => {
  let now = 0;
  const asked: string[] = [];
  const read = siteReader({ now: () => now, ttlMs: 100, copy: async (id) => (asked.push(id), archive({ a: String(asked.length) })) });
  const [x, y] = await Promise.all([read('l1'), read('l1')]);
  assert.equal(x, y);
  assert.deepEqual(asked, ['l1']);
  now = 99;
  await read('l1');
  assert.equal(asked.length, 1);
  now = 101;
  assert.deepEqual(files((await read('l1')) as Site), { a: '2' });
  await read('l2');
  assert.deepEqual(asked, ['l1', 'l1', 'l2'], 'another lease is another copy');
});

test('siteReader: a copy still running past the ttl is shared, and its age runs from when it lands', async () => {
  let now = 0;
  let land!: (b: Buffer) => void;
  const asked: string[] = [];
  const read = siteReader({
    now: () => now,
    ttlMs: 100,
    copy: (id) => {
      asked.push(id);
      return asked.length === 1 ? new Promise<Buffer>((r) => (land = r)) : Promise.resolve(archive({ a: '2' }));
    },
  });
  const first = read('l1');
  now = 150;
  const second = read('l1');
  assert.deepEqual(asked, ['l1'], 'no second copy while the first is still running');
  land(archive({ a: '1' }));
  assert.equal(await first, await second);
  now = 240;
  await read('l1');
  assert.deepEqual(asked, ['l1'], 'age runs from landing at 150, not from starting at 0');
  now = 251;
  assert.deepEqual(files((await read('l1')) as Site), { a: '2' });
});

test('siteReader: a failed copy is not kept', async () => {
  let n = 0;
  const read = siteReader({ now: () => 0, copy: async () => { if (n++ === 0) throw new Error('docker'); return 'none' as const; } });
  await assert.rejects(read('l1'));
  assert.equal(await read('l1'), 'none');
});

test('dockerSiteCopy: copies the one folder of the lease\'s own box; no folder is none, any other failure throws', async () => {
  const calls: string[][] = [];
  let answer: Awaited<ReturnType<ReturnType<typeof execBytes>>> = { code: 0, stdout: Buffer.from('tar'), stderr: '', over: false };
  const copy = dockerSiteCopy(async (args) => (calls.push(args), answer));
  assert.deepEqual(await copy('abc123'), Buffer.from('tar'));
  assert.deepEqual(calls, [['cp', 'charter-abc123:/home/tenant/charter-public', '-']], 'never -L: a symlink is copied as a symlink');
  answer = { code: 1, stdout: Buffer.alloc(0), stderr: 'Error response from daemon: Could not find the file /home/tenant/charter-public in container charter-abc123', over: false };
  assert.equal(await copy('abc123'), 'none');
  answer = { code: 1, stdout: Buffer.alloc(0), stderr: 'Cannot connect to the Docker daemon', over: false };
  await assert.rejects(copy('abc123'));
  answer = { code: 137, stdout: Buffer.alloc(0), stderr: '', over: true };
  assert.equal(await copy('abc123'), 'too_big');
  await assert.rejects(copy('../x'));
});

test('execBytes: hands back raw bytes, and stops a program that writes past the limit', async () => {
  const node = execBytes(process.execPath);
  const r = await node(['-e', 'process.stdout.write(Buffer.from([0,255,128]))'], { maxBytes: 10, timeoutMs: 10_000 });
  assert.deepEqual([r.code, [...r.stdout], r.over], [0, [0, 255, 128], false]);
  const big = await node(['-e', 'const b=Buffer.alloc(65536);(function w(){while(process.stdout.write(b));process.stdout.once("drain",w)})()'], { maxBytes: 100_000, timeoutMs: 10_000 });
  assert.equal(big.over, true);
  const slow = await node(['-e', 'setInterval(()=>{},1000)'], { maxBytes: 10, timeoutMs: 100 });
  assert.notEqual(slow.code, 0);
  assert.equal(slow.over, false);
});
