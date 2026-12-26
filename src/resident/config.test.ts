import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { moltbookKeyFrom, parseResidentConfig } from './config.js';

const good: NodeJS.ProcessEnv = {
  MOLTBOOK_KEY_FILE: '/secrets/moltbook.json',
  GEMINI_API_KEY: 'g',
  GEMINI_MODEL_WRITE: 'w-model',
  GEMINI_MODEL_CHECK: 'c-model',
  TELEGRAM_BOT_TOKEN_FILE: '/secrets/telegram.token',
  TELEGRAM_CHAT_ID: '42',
};
const read = (p: string): string => {
  if (p === '/secrets/telegram.token') return 'tok\n';
  if (p === '/secrets/moltbook.json') return 'moltbook_key_1\n';
  throw new Error('ENOENT');
};

test('everything set: a config, dry run on by default, off only for "0"', () => {
  const r = parseResidentConfig(good, read);
  assert.deepEqual(r.missing, []);
  const c = r.config!;
  assert.equal(c.moltbookKey, 'moltbook_key_1');
  assert.equal(c.agentName, 'charterresident');
  assert.deepEqual(c.postIds, []);
  assert.deepEqual(c.gemini, { apiKey: 'g', modelWrite: 'w-model', modelCheck: 'c-model' });
  assert.equal(c.geminiCallsCapDay, 200);
  assert.deepEqual(c.telegram, { token: 'tok', chatId: '42' });
  assert.equal(c.siteUrl, 'charterhome.dev');
  assert.equal(c.doorUrl, 'https://charterhome.dev');
  assert.equal(c.stateDir, join(homedir(), '.charter/resident/state'));
  assert.equal(c.configDir, join(homedir(), '.charter/resident/config'));
  assert.equal(c.baseRpcUrl, 'https://mainnet.base.org');
  assert.equal(c.walletAddress, undefined);
  assert.equal(c.dryRun, true);
  assert.equal(parseResidentConfig({ ...good, RESIDENT_DRY_RUN: '1' }, read).config?.dryRun, true);
  assert.equal(parseResidentConfig({ ...good, RESIDENT_DRY_RUN: '' }, read).config?.dryRun, true);
  assert.equal(parseResidentConfig({ ...good, RESIDENT_DRY_RUN: '0' }, read).config?.dryRun, false);
});

test('explicit values override the defaults', () => {
  const wallet = '0x' + 'AB'.repeat(20);
  const c = parseResidentConfig({
    ...good,
    MOLTBOOK_AGENT_NAME: 'other',
    RESIDENT_POST_IDS: ' p1, p2 ,,p3 ',
    GEMINI_CALLS_CAP_DAY: '50',
    CHARTER_SITE_URL: 'example.test',
    CHARTER_DOOR_URL: 'https://door.test',
    STATE_DIR: '/s',
    CONFIG_DIR: '/c',
    RESIDENT_WALLET_ADDRESS: wallet,
    BASE_RPC_URL: 'https://rpc.test',
  }, read).config!;
  assert.equal(c.agentName, 'other');
  assert.deepEqual(c.postIds, ['p1', 'p2', 'p3']);
  assert.equal(c.geminiCallsCapDay, 50);
  assert.equal(c.siteUrl, 'example.test');
  assert.equal(c.doorUrl, 'https://door.test');
  assert.equal(c.stateDir, '/s');
  assert.equal(c.configDir, '/c');
  assert.equal(c.walletAddress, wallet.toLowerCase());
  assert.equal(c.baseRpcUrl, 'https://rpc.test');
});

test('missing values are named and no config is returned', () => {
  const r = parseResidentConfig({}, read);
  assert.equal(r.config, undefined);
  for (const k of [
    'MOLTBOOK_KEY_FILE', 'GEMINI_API_KEY', 'GEMINI_MODEL_WRITE', 'GEMINI_MODEL_CHECK', 'TELEGRAM_BOT_TOKEN_FILE', 'TELEGRAM_CHAT_ID',
  ]) assert.ok(r.missing.includes(k), k);
});

test('an unreadable or empty key file is named in missing', () => {
  const r1 = parseResidentConfig({ ...good, MOLTBOOK_KEY_FILE: '/nope' }, read);
  assert.equal(r1.config, undefined);
  assert.ok(r1.missing.includes('MOLTBOOK_KEY_FILE'));
  const r2 = parseResidentConfig(good, (p) => (p === '/secrets/telegram.token' ? 'tok' : '  \n'));
  assert.ok(r2.missing.includes('MOLTBOOK_KEY_FILE'));
  const r3 = parseResidentConfig({ ...good, TELEGRAM_BOT_TOKEN_FILE: '/nope' }, read);
  assert.ok(r3.missing.includes('TELEGRAM_BOT_TOKEN_FILE'));
});

test('the same write and check model is refused', () => {
  const r = parseResidentConfig({ ...good, GEMINI_MODEL_CHECK: 'w-model' }, read);
  assert.equal(r.config, undefined);
  assert.ok(r.missing.some((m) => m.startsWith('GEMINI_MODEL_CHECK must differ')));
});

test('a bad GEMINI_CALLS_CAP_DAY is named in missing', () => {
  const r = parseResidentConfig({ ...good, GEMINI_CALLS_CAP_DAY: '0' }, read);
  assert.equal(r.config, undefined);
  assert.ok(r.missing.some((m) => m.startsWith('GEMINI_CALLS_CAP_DAY')));
});

test('moltbookKeyFrom reads api_key at the top level, under agent, and a bare line', () => {
  assert.equal(moltbookKeyFrom(JSON.stringify({ api_key: 'top', agent: { api_key: 'inner' } })), 'top');
  assert.equal(moltbookKeyFrom(JSON.stringify({ agent: { api_key: 'inner', name: 'x' }, ok: true })), 'inner');
  assert.equal(moltbookKeyFrom('  bare_key_value \n'), 'bare_key_value');
  assert.equal(moltbookKeyFrom('{"agent":{"name":"x"}}'), '');
  assert.equal(moltbookKeyFrom(''), '');
});

test('a bad RESIDENT_WALLET_ADDRESS is named in missing', () => {
  const r = parseResidentConfig({ ...good, RESIDENT_WALLET_ADDRESS: '0x1234' }, read);
  assert.equal(r.config, undefined);
  assert.ok(r.missing.some((m) => m.startsWith('RESIDENT_WALLET_ADDRESS')));
  assert.ok(!r.missing.some((m) => m.includes('0x1234')));
});

test('a RESIDENT_PROACTIVE_UNTIL on a day that does not exist is named in missing, not moved', () => {
  for (const bad of ['2027-02-31', '2027-04-31', '2027-02-29']) {
    const r = parseResidentConfig({ ...good, RESIDENT_PROACTIVE_UNTIL: bad }, read);
    assert.equal(r.config, undefined, bad);
    assert.ok(r.missing.some((m) => m.startsWith('RESIDENT_PROACTIVE_UNTIL')), bad);
  }
  const ok = parseResidentConfig({ ...good, RESIDENT_PROACTIVE_UNTIL: '2028-02-29' }, read);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.config?.proactiveUntil?.at, Date.UTC(2028, 1, 29));
});
