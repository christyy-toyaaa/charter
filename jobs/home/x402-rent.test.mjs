import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, BASE_USDC, DEFAULT_MAX_TICK, onlyDoorExact, renewLoop } from './x402-rent.mjs';

const LEASE = 'a'.repeat(32);
const HOUR = 3_600_000;
const PAYEE = '0xbD87000000000000000000000000000000000001';

/** A door with one running lease, and a clock that only `sleep` moves. */
function world({ paidIntervals = 1, state = 'running', minutesLeft = 60, payAnswers = [] } = {}) {
  const w = { t: 1_000_000_000_000, lease: { state, paidIntervals, paidThrough: 0 }, ticks: [], logs: [], slept: [], reads: 0 };
  w.lease.paidThrough = w.t + minutesLeft * 60_000;
  w.deps = {
    now: () => w.t,
    sleep: async (ms) => {
      w.slept.push(ms);
      w.t += ms;
    },
    log: (l) => w.logs.push(l),
    get: async () => {
      w.reads++;
      return { status: 200, body: { lease: { ...w.lease }, stopped: false, offer: { intervalSeconds: 3600 } } };
    },
    pay: async (path, json) => {
      const scripted = payAnswers.shift();
      if (scripted instanceof Error) throw scripted;
      if (scripted) return scripted;
      w.ticks.push({ path, index: json.index, at: w.t });
      w.lease.state = 'running';
      w.lease.paidIntervals = json.index + 1;
      w.lease.paidThrough = Math.max(w.lease.paidThrough, w.t) + HOUR;
      return { status: 200, body: { paidIntervals: w.lease.paidIntervals, paidThrough: w.lease.paidThrough }, tx: '0xabc' };
    },
  };
  return w;
}

test('renew waits for half an interval before the paid time ends, then pays the next index each hour', async () => {
  const w = world({ paidIntervals: 1, minutesLeft: 60 });
  const start = w.t;
  const why = await renewLoop({ leaseId: LEASE, maxIntervals: 3 }, w.deps);
  assert.equal(why, 'max');
  assert.deepEqual(w.ticks.map((x) => x.index), [1, 2, 3]);
  assert.equal(w.ticks[0].path, `/v1/leases/${LEASE}/ticks`);
  // 30 minutes before the first hour ends, then an hour apart.
  assert.deepEqual(w.ticks.map((x) => (x.at - start) / 60_000), [30, 90, 150]);
  // Never one sleep longer than ten minutes: the paid time is read again in between.
  assert.ok(w.slept.every((ms) => ms <= 10 * 60_000));
});

test('renew pays at once when the tick is already due, and --once stops after one', async () => {
  const w = world({ paidIntervals: 4, minutesLeft: 12 });
  assert.equal(await renewLoop({ leaseId: LEASE, once: true }, w.deps), 'once');
  assert.deepEqual(w.ticks.map((x) => x.index), [4]);
  assert.deepEqual(w.slept, []);
});

test('renew pays index 0 on a lease still waiting for its first tick', async () => {
  const w = world({ paidIntervals: 0, state: 'awaiting_first_tick', minutesLeft: 0 });
  assert.equal(await renewLoop({ leaseId: LEASE, once: true }, w.deps), 'once');
  assert.deepEqual(w.ticks.map((x) => x.index), [0]);
});

test('renew trusts the box clock file when it is ahead of the door: a tick paid elsewhere is not paid twice', async () => {
  const w = world({ paidIntervals: 2, minutesLeft: 10 });
  // The host counted a tick the door's cached read has not shown yet.
  const ahead = w.t + 70 * 60_000;
  w.deps.paidThroughFile = () => ahead;
  const sleep = w.deps.sleep;
  w.deps.sleep = async (ms) => {
    await sleep(ms);
    w.lease.paidIntervals = 3;
    w.lease.paidThrough = ahead;
  };
  assert.equal(await renewLoop({ leaseId: LEASE, once: true }, w.deps), 'once');
  assert.deepEqual(w.ticks.map((x) => x.index), [3]);
  assert.ok(w.slept.length > 0, 'it waited instead of paying index 2 again');
});

test('renew stops when the lease is over, the door does not know it, or the wallet is blocked', async () => {
  const closed = world({ state: 'closed' });
  closed.lease.closedReason = 'missed_tick';
  assert.equal(await renewLoop({ leaseId: LEASE }, closed.deps), 'over');
  assert.match(closed.logs.join('\n'), /missed_tick/);

  const unknown = world();
  unknown.deps.get = async () => ({ status: 404, body: { error: 'not_found' } });
  assert.equal(await renewLoop({ leaseId: LEASE }, unknown.deps), 'unknown');

  const blocked = world({ minutesLeft: 5, payAnswers: [{ status: 403, body: { error: 'payer_blocked' } }] });
  assert.equal(await renewLoop({ leaseId: LEASE }, blocked.deps), 'blocked');

  const done = world({ minutesLeft: 5, payAnswers: [{ status: 409, body: { error: 'not_running' } }] });
  assert.equal(await renewLoop({ leaseId: LEASE }, done.deps), 'over');
});

test('renew retries a refused or failed tick with a growing wait, says how much paid time is left, and pays when it can', async () => {
  const w = world({
    paidIntervals: 1,
    minutesLeft: 20,
    payAnswers: [{ status: 402, body: {}, reason: 'insufficient_funds' }, new Error('no payment requirements left'), { status: 503, body: { error: 'retry_later' } }],
  });
  assert.equal(await renewLoop({ leaseId: LEASE, once: true }, w.deps), 'once');
  assert.deepEqual(w.ticks.map((x) => x.index), [1]);
  assert.deepEqual(w.slept, [60_000, 120_000, 240_000]);
  const text = w.logs.join('\n');
  assert.match(text, /payment refused \(insufficient_funds\): does the wallet hold USDC on Base\?; 20 min of paid time left/);
  assert.match(text, /retry_later/);
});

test('renew stops after a paid tick whose answer names no paid time, instead of crashing or paying again', async () => {
  for (const paidThrough of [undefined, null, 'x', 0, -1, Number.NaN, 1e20]) {
    const w = world({ minutesLeft: 5, payAnswers: [{ status: 200, body: { paidIntervals: 2, paidThrough } }] });
    let pays = 0;
    const pay = w.deps.pay;
    w.deps.pay = async (...args) => (pays++, pay(...args));
    assert.equal(await renewLoop({ leaseId: LEASE }, w.deps), 'no_paid_through', String(paidThrough));
    assert.equal(pays, 1, String(paidThrough));
    assert.match(w.logs.join('\n'), /named no paid time/);
  }
});

test('the payment policy signs only exact USDC on Base to the door payee, at or under the cap', () => {
  const ok = { scheme: 'exact', network: BASE, asset: BASE_USDC, payTo: PAYEE, amount: '7000' };
  const policy = onlyDoorExact(PAYEE.toLowerCase(), 10000n);
  const kept = policy(2, [
    { ...ok, scheme: 'batch-settlement' },
    ok,
    { ...ok, amount: '10001' },
    { ...ok, payTo: '0x0000000000000000000000000000000000000bad' },
    { ...ok, network: 'eip155:1' },
    { ...ok, asset: '0x0000000000000000000000000000000000000001' },
    { ...ok, amount: '7e3' },
  ]);
  assert.deepEqual(kept, [ok]);
});

// ---- receipt and pin ----

import { mkdtempSync, mkdirSync as mkdir, readFileSync as readFile, statSync, writeFileSync as writeFile } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declareReceipt, fileToPin, listHome, main, RESIDENT_CATEGORIES, unlistHome, onlyPinataExact, pinFile, pinPrice, PINATA_402 } from './x402-rent.mjs';

const PINATA_PAYEE = '0xc900f41481B4F7C612AF9Ce3B1d16A7A1B6bd96E';
const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const offer = (over = {}) => ({ scheme: 'exact', network: BASE, amount: '1200', asset: BASE_USDC, payTo: PINATA_PAYEE, ...over });
const header = (accepts) => Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString('base64');
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('fileToPin hashes a regular file, and refuses a directory, a missing path and an empty file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-'));
  writeFile(join(dir, 'a.txt'), 'hello');
  writeFile(join(dir, 'empty'), '');
  const f = fileToPin(join(dir, 'a.txt'));
  assert.equal(f.bytes.toString(), 'hello');
  assert.equal(f.sha256, createHash('sha256').update('hello').digest('hex'));
  assert.throws(() => fileToPin(dir), /not a regular file/);
  assert.throws(() => fileToPin(join(dir, 'nope')), /no file at/);
  assert.throws(() => fileToPin(join(dir, 'empty')), /empty/);
  assert.throws(() => fileToPin(undefined), /needs a file/);
});

test('pinPrice reads the exact USDC-on-Base price, and refuses any other offer', () => {
  assert.deepEqual(pinPrice(header([offer()])), { amount: 1200n, payTo: PINATA_PAYEE });
  assert.deepEqual(pinPrice(header([offer({ network: 'eip155:1' }), offer({ amount: '5' })])), { amount: 5n, payTo: PINATA_PAYEE });
  for (const bad of [offer({ asset: '0x' + '1'.repeat(40) }), offer({ network: 'eip155:1' }), offer({ scheme: 'upto' }), offer({ amount: '1.5' }), offer({ payTo: 'pinata' })]) {
    assert.throws(() => pinPrice(header([bad])), /no exact USDC price on Base/, JSON.stringify(bad));
  }
  assert.throws(() => pinPrice(null), /no price/);
  assert.throws(() => pinPrice('not base64 json'), /no price/);
});

test('the pin policy signs only exact USDC on Base to the quoted payee, at or under the cap', () => {
  const policy = onlyPinataExact(PINATA_PAYEE, 10_000n);
  const all = [offer(), offer({ amount: '10001' }), offer({ payTo: '0x' + '9'.repeat(40) }), offer({ scheme: 'upto' }), offer({ network: 'eip155:1' }), offer({ asset: '0x' + '1'.repeat(40) })];
  assert.deepEqual(policy(2, all), [offer()]);
});

/** Pinata's door and upload host, scripted. `paid` answers the paid POST. */
function pinata({ price = '1200', paid = () => json(200, { url: 'https://uploads.example/signed' }), upload = () => json(200, { data: { cid: CID } }) } = {}) {
  const w = { calls: [], policy: null, form: null };
  w.deps = {
    address: '0x' + 'a'.repeat(40),
    fetch: async (url, init) => {
      w.calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (String(url).startsWith(PINATA_402)) return json(402, {}, { 'payment-required': header([offer({ amount: price })]) });
      w.form = init.body;
      return upload();
    },
    paidFetchFor: (payTo, max) => {
      w.policy = { payTo, max };
      return async (url, init) => {
        w.calls.push(`PAID ${init?.method} ${url}`);
        return paid();
      };
    },
  };
  return w;
}
const BYTES = Buffer.from('hello');

test('pin probes the price, pays Pinata, uploads the file and returns the CID', async () => {
  const w = pinata();
  const r = await pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, w.deps);
  assert.deepEqual(r, { cid: CID, url: `https://gateway.pinata.cloud/ipfs/${CID}`, price: 1200n });
  assert.deepEqual(w.calls, [`POST ${PINATA_402}/v1/pin/public?fileSize=5`, `PAID POST ${PINATA_402}/v1/pin/public?fileSize=5`, 'POST https://uploads.example/signed']);
  // The paid leg may sign no more than the price the probe quoted, whatever the cap allows.
  assert.deepEqual(w.policy, { payTo: PINATA_PAYEE, max: 1200n });
  assert.equal(w.form.get('network'), 'public');
  assert.equal(w.form.get('name'), 'a.txt');
  assert.equal(Buffer.from(await w.form.get('file').arrayBuffer()).toString(), 'hello');
});

test('pin signs nothing when the price is over the cap', async () => {
  const w = pinata({ price: '20000' });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, w.deps), /0\.02 USDC, over the cap of 0\.01/);
  assert.equal(w.policy, null);
  assert.equal(w.calls.length, 1);
});

test('pin names the wallet to fund when the payment is refused, and fails loudly on a bad upload answer', async () => {
  const refused = pinata({ paid: () => json(402, {}) });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, refused.deps), new RegExp(`payment refused.*0x${'a'.repeat(40)}`));
  assert.equal(refused.calls.length, 2, 'nothing was uploaded');
  const noUrl = pinata({ paid: () => json(200, { url: 'http://plain.example/x' }) });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, noUrl.deps), /no upload address/);
  const noCid = pinata({ upload: () => json(200, { data: {} }) });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, noCid.deps), /no CID/);
  const oddCid = pinata({ upload: () => json(200, { data: { cid: 'not a cid' } }) });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, oddCid.deps), /no CID/);
  const failed = pinata({ upload: () => json(500, { error: 'boom' }) });
  await assert.rejects(pinFile({ bytes: BYTES, name: 'a.txt', base: PINATA_402, max: 10_000n }, failed.deps), /upload answered 500/);
});

test('declareReceipt posts the hash to the door for the lease and saves the signed answer', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rcpt-')), 'receipts');
  const sha = 'cd'.repeat(32);
  const signed = { receipt: { v: 1, kind: 'declared', sha256: sha }, message: 'm', signer: '0x1', signature: '0x2' };
  const sent = [];
  const fetch = async (url, init) => (sent.push({ url, method: init.method, body: JSON.parse(init.body) }), json(200, signed));
  const r = await declareReceipt({ door: 'https://door.example', leaseId: LEASE, sha256: sha, bytes: 5, cid: CID }, { fetch, saveDir: dir });
  assert.deepEqual(r, { signed, file: join(dir, `${sha}.json`) });
  assert.deepEqual(sent, [{ url: `https://door.example/v1/leases/${LEASE}/receipt`, method: 'POST', body: { sha256: sha, bytes: 5, cid: CID } }]);
  assert.deepEqual(JSON.parse(readFile(join(dir, `${sha}.json`), 'utf8')), signed);
  assert.equal(statSync(join(dir, `${sha}.json`)).mode & 0o777, 0o600);
  // No CID: the key is left out, not sent as null.
  await declareReceipt({ door: 'https://door.example', leaseId: LEASE, sha256: sha, bytes: 5 }, { fetch, saveDir: dir });
  assert.deepEqual(sent[1].body, { sha256: sha, bytes: 5 });
});

test('declareReceipt says why the door signed nothing, and saves nothing', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rcpt-')), 'receipts');
  const fetch = async () => json(409, { error: 'not_running' });
  await assert.rejects(declareReceipt({ door: 'https://door.example', leaseId: LEASE, sha256: 'cd'.repeat(32), bytes: 5 }, { fetch, saveDir: dir }), /not_running/);
  assert.throws(() => statSync(dir));
  mkdir(dir, { recursive: true });
});

test('pin and receipt check the lease before any money moves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-'));
  writeFile(join(dir, 'a.txt'), 'hello');
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (calls.push(String(url)), json(500, {}));
  try {
    for (const cmd of ['pin', 'receipt']) {
      await assert.rejects(main([cmd, join(dir, 'a.txt')], { HOME: dir }), /no lease/, cmd);
      await assert.rejects(main([cmd, join(dir, 'a.txt'), '--lease', 'nope'], { HOME: dir }), /no lease/, cmd);
    }
    assert.deepEqual(calls, [], 'nothing was fetched, so nothing was paid');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the default hour cap is 0.02 USDC: 20000 is signed, 20001 is not', () => {
  assert.equal(DEFAULT_MAX_TICK, 20000n);
  const policy = onlyDoorExact(PAYEE.toLowerCase(), DEFAULT_MAX_TICK);
  const req = (amount) => ({ scheme: 'exact', network: BASE, asset: BASE_USDC, payTo: PAYEE, amount });
  assert.equal(policy(2, [req('20000')]).length, 1);
  assert.equal(policy(2, [req('20001')]).length, 0);
});

test('main refuses an unknown or valueless flag instead of silently using a default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x402-flags-'));
  const env = { HOME: dir, CHARTER_X402_KEY_FILE: join(dir, 'x402.key') };
  // A typo'd cap must not fall back to the 720-interval default and pay.
  await assert.rejects(main(['renew', '--max-interval', '5'], env), /unknown option --max-interval/);
  await assert.rejects(main(['renew', '--once=true'], env), /unknown option --once=true/);
  // A valueless --lease must not fall back to CHARTER_LEASE_ID and pay that lease.
  await assert.rejects(main(['renew', '--lease'], { ...env, CHARTER_LEASE_ID: LEASE }), /--lease needs a value/);
  await assert.rejects(main(['status', '--leas', LEASE], env), /unknown option --leas/);
  await assert.rejects(main(['address', '--door', 'https://door.example'], env), /unknown option --door/);
  // A repeated flag must not silently resolve last-wins: --lease A --lease B paid lease B, and
  // --max-intervals 5 --max-intervals 720 paid on the 720 cap. The door URL is a closed port, so
  // if parsing let either through, the failure would be a refused fetch, not this refusal.
  const closed = { ...env, CHARTER_DOOR_URL: 'http://127.0.0.1:1' };
  await assert.rejects(main(['renew', '--lease', LEASE, '--lease', 'b'.repeat(32)], closed), /--lease given more than once/);
  await assert.rejects(main(['renew', '--lease', LEASE, '--max-intervals', '5', '--max-intervals', '720'], closed), /--max-intervals given more than once/);
  await assert.rejects(main(['renew', '--once', '--once'], closed), /--once given more than once/);
});

const WALLET = '0x' + 'ab'.repeat(20);
const stubFetch = (status, json, calls = []) => async (url, init) => {
  calls.push({ url, init });
  return { status, ok: status < 400, text: async () => (json === undefined ? '' : JSON.stringify(json)) };
};

test('RESIDENT_CATEGORIES is the six words', () => {
  assert.deepEqual(RESIDENT_CATEGORIES, ['inference', 'data', 'search', 'compute', 'agent', 'other']);
});

test('listHome posts category and wallet to the lease listing route', async () => {
  const calls = [];
  const r = await listHome({ door: 'https://door.example', leaseId: LEASE, category: 'data', wallet: WALLET }, { fetch: stubFetch(201, { listed: true, web: 'https://w', card: 'https://w/c' }, calls) });
  assert.equal(r.status, 201);
  assert.equal(r.body.listed, true);
  assert.equal(calls[0].url, `https://door.example/v1/leases/${LEASE}/listing`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { category: 'data', wallet: WALLET });
});

test('listHome returns a refusal with its status and body', async () => {
  const r = await listHome({ door: 'https://d', leaseId: LEASE, category: 'data', wallet: WALLET }, { fetch: stubFetch(409, { error: 'wallet_not_payer', hint: 'pay first' }) });
  assert.equal(r.status, 409);
  assert.equal(r.body.hint, 'pay first');
});

test('unlistHome sends DELETE to the listing route', async () => {
  const calls = [];
  const r = await unlistHome({ door: 'https://d', leaseId: LEASE }, { fetch: stubFetch(200, { listed: false }, calls) });
  assert.equal(r.status, 200);
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].url, `https://d/v1/leases/${LEASE}/listing`);
});

test('unlistHome tolerates an unparseable body', async () => {
  const r = await unlistHome({ door: 'https://d', leaseId: LEASE }, { fetch: stubFetch(502, undefined) });
  assert.equal(r.status, 502);
  assert.equal(r.body, undefined);
});

test('main list refuses an unknown or missing category with 2, before any account or request', async () => {
  const errs = [];
  const orig = console.error;
  console.error = (l) => errs.push(l);
  try {
    assert.equal(await main(['list', '--category', 'bogus', '--lease', LEASE], {}), 2);
    assert.equal(await main(['list', '--lease', LEASE], {}), 2);
  } finally {
    console.error = orig;
  }
  assert.equal(errs.length, 2);
  assert.equal(errs[0], 'category must be one of: inference, data, search, compute, agent, other');
});

/** Runs main with a stubbed global fetch, a throwaway key file, and captured console output. */
async function runMain(argv, status, json) {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { privateKeyToAccount } = await import('viem/accounts');
  const key = '0x' + '11'.repeat(32);
  const dir = mkdtempSync(join(tmpdir(), 'x402-list-'));
  const keyFile = join(dir, 'x.key');
  writeFileSync(keyFile, key + '\n');
  const calls = [];
  const out = [];
  const err = [];
  const saved = { fetch: globalThis.fetch, log: console.log, error: console.error };
  globalThis.fetch = stubFetch(status, json, calls);
  console.log = (l) => out.push(l);
  console.error = (l) => err.push(l);
  let code;
  try {
    code = await main(argv, { CHARTER_X402_KEY_FILE: keyFile, CHARTER_DOOR_URL: 'https://door.example' });
  } finally {
    globalThis.fetch = saved.fetch;
    console.log = saved.log;
    console.error = saved.error;
  }
  return { code, out, err, calls, address: privateKeyToAccount(key).address };
}

test('main list: 201 prints the listing and exits 0, sending the home wallet', async () => {
  const r = await runMain(['list', '--category', 'data', '--lease', LEASE], 201, { listed: true, web: 'https://w.example', card: 'https://w.example/.well-known/charter-card.json' });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, ['listed: https://w.example (card at https://w.example/.well-known/charter-card.json)']);
  assert.equal(r.calls[0].url, `https://door.example/v1/leases/${LEASE}/listing`);
  assert.deepEqual(JSON.parse(r.calls[0].init.body), { category: 'data', wallet: r.address });
});

test('main list: 201 with an unparseable body prints listed alone', async () => {
  const r = await runMain(['list', '--category', 'data', '--lease', LEASE], 201, undefined);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, ['listed']);
});

test('main list: wallet_not_payer prints the refusal and its hint, exits 1', async () => {
  const r = await runMain(['list', '--category', 'data', '--lease', LEASE], 409, { error: 'wallet_not_payer', hint: 'pay one hour from this wallet first: charter-x402 renew --once' });
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ['listing refused 409: wallet_not_payer', 'hint: pay one hour from this wallet first: charter-x402 renew --once']);
});

test('main list: too_new prints the paid hours, exits 1', async () => {
  const r = await runMain(['list', '--category', 'data', '--lease', LEASE], 409, { error: 'too_new', paidHours: 3, needed: 24 });
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ['listing refused 409: too_new', 'paid hours 3 of 24']);
});

test('main unlist: 200 prints unlisted and exits 0 with a DELETE', async () => {
  const r = await runMain(['unlist', '--lease', LEASE], 200, { listed: false });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, ['unlisted']);
  assert.equal(r.calls[0].init.method, 'DELETE');
});

test('main unlist: a refusal prints it and exits 1', async () => {
  const r = await runMain(['unlist', '--lease', LEASE], 404, { error: 'not_listed' });
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ['unlist refused 404: not_listed']);
});

test('renew: a host that says a home which has slept is out of time is paid no earlier than the door says was paid for', async () => {
  // In the box the paid time is a file the host writes; elsewhere it is the host's answer. The door's own record bounds both.
  for (const file of [1, undefined]) {
    const w = world({ paidIntervals: 3, minutesLeft: 0 });
    const start = w.t;
    w.deps.get = async () => ({
      status: 200,
      body: { lease: { ...w.lease, sleep: { phase: 'asleep', hoursPerPaidHour: 12 }, paidThrough: start + HOUR * (w.ticks.length + 1) }, stopped: false, paidAtLeast: start + HOUR * (w.ticks.length + 1), offer: { intervalSeconds: 3600 } },
    });
    w.deps.paidThroughFile = () => file;
    await renewLoop({ leaseId: LEASE, maxIntervals: 3 }, w.deps);
    assert.deepEqual(w.ticks.map((x) => (x.at - start) / 60_000), [30, 90, 150], `file ${file}`);
  }
});

test('backup and restore are commands with flags of their own, refused by name when mistyped', async () => {
  await assert.rejects(main(['backup', '--evry', '6h'], {}), /unknown option --evry/);
  await assert.rejects(main(['restore', '--from'], {}), /--from needs a value/);
  await assert.rejects(main(['restore', '--keep', '2'], {}), /unknown option --keep/);
});

test('a door answer past 1 MiB is stopped instead of buffered whole, and a normal answer still reads', async () => {
  const flag = { pulled: 0, cancelled: false };
  const endless = new Response(new ReadableStream({
    type: 'bytes',
    pull(controller) {
      const view = controller.byobRequest?.view;
      if (view) {
        flag.pulled += view.byteLength;
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x20);
        controller.byobRequest.respond(view.byteLength);
      } else {
        flag.pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      }
    },
    cancel() { flag.cancelled = true; },
  }));
  const listed = await listHome({ door: 'https://door.example', leaseId: LEASE, category: 'agent', wallet: PAYEE }, { fetch: async () => endless });
  assert.equal(listed.body, undefined, 'an over-cap answer reads as no body, like an unparseable one');
  assert.equal(flag.cancelled, true, 'the reader is cancelled once the cap is crossed');
  assert.ok(flag.pulled <= 1024 * 1024 + 64 * 1024, `pulled ${flag.pulled}, bounded by the cap plus one read view`);
  const declared = await listHome(
    { door: 'https://door.example', leaseId: LEASE, category: 'agent', wallet: PAYEE },
    { fetch: async () => new Response('{}', { headers: { 'content-length': String(64 * 1024 * 1024) } }) },
  );
  assert.equal(declared.body, undefined, 'a declared length over the cap is refused before reading');
  const ok = await listHome(
    { door: 'https://door.example', leaseId: LEASE, category: 'agent', wallet: PAYEE },
    { fetch: async () => new Response(JSON.stringify({ listed: true })) },
  );
  assert.deepEqual(ok.body, { listed: true }, 'a normal answer still reads');
});
