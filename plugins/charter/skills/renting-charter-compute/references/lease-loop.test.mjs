import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'lease-loop.sh');

// The mock charter records its argv and succeeds: the script must never call it for a malformed body.
const CHARTER_STUB = `#!/bin/sh
echo "$*" >> "$MOCK_LOG"
exit 0
`;

async function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'charter-lease-loop-'));
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'charter'), CHARTER_STUB);
  chmodSync(join(bin, 'charter'), 0o755);
  const keyFile = join(tmp, 'payer.key');
  writeFileSync(keyFile, `${'1'.repeat(64)}\n`);
  const mockLog = join(tmp, 'charter.log');
  writeFileSync(mockLog, '');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: tmp,
    CHARTER_KEY_FILE: keyFile,
    MOCK_LOG: mockLog,
  };
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const run = (body) => new Promise((resolve) => {
    const bodyPath = join(tmp, 'body.json');
    writeFileSync(bodyPath, body);
    const child = spawn('bash', [SCRIPT, bodyPath, '1'], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('exit', (code) => resolve({ code, out, err, calls: readFileSync(mockLog, 'utf8') }));
  });
  return { run };
}

const KEY = 'ssh-ed25519 AAAAvalidkey';
const MALFORMED = [
  // [name, body, message]
  ['home with no keys', '{"home":{"sshKeys":[]}}', /home\.sshKeys must hold 1 to 8/],
  ['home with no sshKeys field', '{"home":{}}', /home\.sshKeys must hold 1 to 8/],
  ['home whose sshKeys is a string', `{"home":{"sshKeys":"${KEY}"}}`, /home\.sshKeys must hold 1 to 8/],
  ['home with 9 keys', `{"home":{"sshKeys":[${Array(9).fill(`"${KEY}"`).join(',')}]}}`, /home\.sshKeys must hold 1 to 8/],
  ['python with no script', '{"python":{}}', /python\.script must be a string/],
  ['python whose script is a number', '{"python":{"script":123}}', /python\.script must be a string/],
  ['python whose script is a boolean', '{"python":{"script":true}}', /python\.script must be a string/],
  ['urls as a string', '{"urls":"https://a.example"}', /urls must hold 1 to 5 URL strings/],
  ['urls empty', '{"urls":[]}', /urls must hold 1 to 5 URL strings/],
  ['urls with a non-string', '{"urls":["https://a.example",42]}', /urls must hold 1 to 5 URL strings/],
  ['urls with a string that is no URL', '{"urls":["not a url"]}', /urls must hold 1 to 5 URL strings/],
  ['urls with a non-http scheme', '{"urls":["ftp://a.example"]}', /urls must hold 1 to 5 URL strings/],
  ['urls with an empty string', '{"urls":[""]}', /urls must hold 1 to 5 URL strings/],
  ['urls with a port past 65535', '{"urls":["https://a.example:65536"]}', /urls must hold 1 to 5 URL strings/],
  ['urls with 6 entries', `{"urls":[${Array(6).fill('"https://a.example"').join(',')}]}`,
    /urls must hold 1 to 5 URL strings/],
  ['python and home together', `{"python":{"script":"print(1)"},"home":{"sshKeys":["${KEY}"]}}`,
    /must hold exactly one of python, urls, home/],
  ['a URL holding a comma', '{"urls":["https://a.example/x,y"]}', /a URL contains a comma/],
  ['no job at all', '{}', /must hold one of python, urls, home/],
  ['referral that is not an address', '{"python":{"script":"print(1)"},"referral":"not-an-address"}',
    /referral must be a 0x address/],
  ['referral that is a number', '{"python":{"script":"print(1)"},"referral":42}',
    /referral must be a 0x address/],
];

test('lease-loop: malformed bodies fail with exit 2 and never reach the CLI', async (t) => {
  const { run } = await setup(t);
  for (const [name, body, message] of MALFORMED) {
    const r = await run(body);
    assert.equal(r.code, 2, `${name}: expected exit 2, got ${r.code} (stderr: ${r.err})`);
    assert.equal(r.calls, '', `${name}: charter must not be called`);
    assert.match(r.err, message, `${name}: stderr must name the problem`);
  }
});

test('lease-loop: unparseable and missing bodies fail with exit 2 and never reach the CLI', async (t) => {
  const { run } = await setup(t);
  for (const body of ['{not json', '']) {
    const r = await run(body);
    assert.equal(r.code, 2, `body ${JSON.stringify(body)}: expected exit 2, got ${r.code}`);
    assert.equal(r.calls, '', 'charter must not be called');
  }
  const missing = await new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT, join(tmpdir(), 'charter-lease-loop-no-such-body.json'), '1'], {
      env: { PATH: process.env.PATH, CHARTER_KEY_FILE: join(tmpdir(), 'x'), TMPDIR: tmpdir() },
    });
    let err = '';
    child.stderr.on('data', (b) => { err += b; });
    child.on('exit', (code) => resolve({ code, err }));
  });
  assert.equal(missing.code, 2, `missing file: expected exit 2, got ${missing.code}`);
});

test('lease-loop: well-formed bodies reach the CLI with the right argv', async (t) => {
  const { run } = await setup(t);
  const py = await run('{"python":{"script":"print(4)"}}');
  assert.equal(py.code, 0, `python: expected exit 0, got ${py.code} (stderr: ${py.err})`);
  assert.match(py.calls, /rent --max-intervals 1 --json --python \S+\/job\.py/);

  const urls = await run('{"urls":["https://a.example","https://b.example"]}');
  assert.equal(urls.code, 0, `urls: expected exit 0, got ${urls.code} (stderr: ${urls.err})`);
  assert.match(urls.calls, /rent --max-intervals 1 --json --urls https:\/\/a\.example,https:\/\/b\.example/);

  const home = await run(`{"home":{"sshKeys":["${KEY}"],"image":"charter-hermes"}}`);
  assert.equal(home.code, 0, `home: expected exit 0, got ${home.code} (stderr: ${home.err})`);
  assert.match(home.calls, /rent --max-intervals 1 --json --home \S+\/keys\.pub --image charter-hermes/);
  assert.doesNotMatch(home.calls, /--referral/, 'no referral in the body, none forwarded');
});

test('lease-loop: a referral in the body is forwarded as rent --referral', async (t) => {
  const { run } = await setup(t);
  const ref = '0xbD87E8Ff0691f0A924e5ce2A06821db818B62385';
  const py = await run(`{"python":{"script":"print(4)"},"referral":"${ref}"}`);
  assert.equal(py.code, 0, `python with referral: expected exit 0, got ${py.code} (stderr: ${py.err})`);
  assert.match(py.calls, new RegExp(`rent --max-intervals 1 --json --python \\S+/job\\.py --referral ${ref}`));

  const home = await run(`{"home":{"sshKeys":["${KEY}"]},"referral":"${ref}"}`);
  assert.equal(home.code, 0, `home with referral: expected exit 0, got ${home.code} (stderr: ${home.err})`);
  assert.match(home.calls, new RegExp(`rent --max-intervals 1 --json --home \\S+/keys\\.pub --referral ${ref}`));
});
