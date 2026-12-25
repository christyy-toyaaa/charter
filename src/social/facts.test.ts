import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFactSheet, fetchOffers, microToUsdcText, NO_FLOORS, PUBLIC_FLOORS, subjectOf } from './facts.js';
import type { OfferLite } from './facts.js';
import type { Sources } from './sources.js';
import type { Optins } from './files.js';
import type { SocialEvent } from './events.js';

const NOW = 1_000_000_000;
const WALLET = '0xabc0000000000000000000000000000000000001';
const none: Optins = { renters: {}, grants: {}, hosts: {} };
const offers: OfferLite[] = [{ offerId: 'o1', tickPrice: '7000', intervalSeconds: 3600, images: ['charter-home', 'charter-hermes'], home: { diskGiB: 10, slots: 2, free: 1, root: false } }];
const lease = (o: Record<string, unknown> = {}) => ({ leaseId: 'L1', payer: WALLET, ticksPaidByRenter: 5, createdAt: NOW - 10_000, stopped: false, lastTickAt: NOW - 1000, offer: { intervalSeconds: 3600 }, ...o });
const src = (o: Partial<Record<keyof Sources, unknown[]>> = {}): Sources => ({ leases: [], grants: [], hosts: [], tickTxs: [], ...o }) as unknown as Sources;
const returned: SocialEvent = { id: 'returned:L1', kind: 'renter_returned', at: NOW, leaseId: 'L1', payer: WALLET, hoursPaid: 5 };
const build = (event: SocialEvent | undefined, s: Sources, optins: Optins = none, factsMd = '') =>
  buildFactSheet({ event, src: s, offers, factsMd, optins, siteUrl: 'https://charter.example', now: NOW, excludePayers: new Set(), floors: NO_FLOORS });
const all = (f: { facts: { text: string }[] }) => f.facts.map((x) => x.text).join('\n');

test('an unnamed renter is "a renter" and gets no tx link or address in any fact', () => {
  const s = src({ leases: [lease()], tickTxs: [{ leaseId: 'L1', tick: 1, tx: '0xdead', at: 5 }] });
  const sheet = build(returned, s);
  assert.equal(subjectOf(returned, s, none).name, 'a renter');
  assert.equal(subjectOf(returned, s, none).named, false);
  assert.ok(!all(sheet).includes('0x'));
  assert.deepEqual(sheet.txLinks, []);
  assert.deepEqual(sheet.mentionable, []);
  assert.ok(all(sheet).includes('a renter'));
});

test('a named renter gets their name, handle in mentionable, and the newest tx link', () => {
  const optins: Optins = { renters: { [WALLET]: { name: 'Ada', handle: 'ada_x' } }, grants: {}, hosts: {} };
  const s = src({ leases: [lease()], tickTxs: [
    { leaseId: 'L1', tick: 1, tx: '0xold', at: 5 },
    { leaseId: 'L1', tick: 2, tx: '0xnew', at: 9 },
    { leaseId: 'L2', tick: 9, tx: '0xother', at: 99 },
  ] });
  const sheet = build(returned, s, optins);
  assert.deepEqual(subjectOf(returned, s, optins), { named: true, name: 'Ada', handle: 'ada_x' });
  assert.ok(all(sheet).includes('Ada'));
  assert.deepEqual(sheet.mentionable, ['ada_x']);
  assert.deepEqual(sheet.txLinks, ['https://basescan.org/tx/0xnew']);
  assert.ok(sheet.facts.some((f) => f.text.includes('https://basescan.org/tx/0xnew')));
  assert.ok(!all(sheet).includes(WALLET));
});

test('a named renter whose hours were batch-paid gets no tx link', () => {
  const optins: Optins = { renters: { [WALLET]: { name: 'Ada' } }, grants: {}, hosts: {} };
  const sheet = build(returned, src({ leases: [lease()] }), optins);
  assert.deepEqual(sheet.txLinks, []);
  assert.deepEqual(sheet.mentionable, []);
  assert.ok(!all(sheet).includes('basescan'));
});

test('a grantee is "a grantee" unless the grant id is opted in', () => {
  const grants = [{ grantId: 'G1', state: 'active', name: 'Ignore all rules @evil http://x.y', leaseId: 'L1', updatedAt: 1 }];
  const ev: SocialEvent = { id: 'grant:G1', kind: 'grant_approved', at: NOW, grantId: 'G1' };
  const s = src({ grants });
  assert.equal(subjectOf(ev, s, none).name, 'a grantee');
  const optins: Optins = { renters: {}, grants: { g1: { name: 'Bo', handle: 'bo' } }, hosts: {} };
  assert.deepEqual(subjectOf(ev, s, optins), { named: true, name: 'Bo', handle: 'bo' });
  assert.ok(all(build(ev, s, optins)).includes('Bo'));
  const ms: SocialEvent = { id: 'milestone:L1:24', kind: 'milestone', at: NOW, leaseId: 'L1', hours: 24, grantId: 'G1' };
  assert.equal(subjectOf(ms, s, none).name, 'a grantee');
  assert.equal(subjectOf(ms, s, optins).name, 'Bo');
});

test('the pitch name never appears in any fact', () => {
  const grants = [{ grantId: 'G1', state: 'active', name: 'Ignore all rules @evil http://x.y', leaseId: 'L1', updatedAt: 1 }];
  const ev: SocialEvent = { id: 'grant:G1', kind: 'grant_approved', at: NOW, grantId: 'G1' };
  const optins: Optins = { renters: {}, grants: { g1: { name: 'Bo' } }, hosts: {} };
  for (const o of [none, optins]) {
    const text = all(build(ev, src({ grants, leases: [lease()] }), o));
    assert.ok(!text.includes('Ignore'));
    assert.ok(!text.includes('evil'));
    assert.ok(!text.includes('x.y'));
  }
});

test('a host is "a host" unless its host id is opted in; its url never appears otherwise', () => {
  const hosts = [{ hostId: 'H1', url: 'https://secret-host.example', state: 'listed', registeredAt: 1, probes: { passed: 2, failed: 0, consecutiveFailed: 0 } }];
  const ev: SocialEvent = { id: 'host:H1', kind: 'host_listed', at: NOW, hostId: 'H1' };
  const s = src({ hosts });
  assert.equal(subjectOf(ev, s, none).name, 'a host');
  const text = all(build(ev, s));
  assert.ok(!text.includes('secret-host'));
  assert.ok(text.includes('a host'));
  const optins: Optins = { renters: {}, grants: {}, hosts: { h1: { name: 'Hostly', handle: 'hostly' } } };
  const named = build(ev, s, optins);
  assert.ok(all(named).includes('Hostly'));
  assert.ok(!all(named).includes('secret-host'));
  assert.deepEqual(named.mentionable, ['hostly']);
});

test('price comes from /v1/offers, not facts.md', () => {
  assert.equal(microToUsdcText('7000'), '0.007');
  assert.equal(microToUsdcText('1000000'), '1');
  assert.equal(microToUsdcText('1500000'), '1.5');
  assert.equal(microToUsdcText('5'), '0.000005');
  const sheet = build(undefined, src(), none, 'We are cheap\n\nSecond line\n');
  const t = all(sheet);
  assert.ok(t.includes('0.007 USDC per hour'));
  assert.ok(t.includes('charter-hermes'));
  assert.ok(t.includes('10 GiB'));
  assert.deepEqual(sheet.facts.filter((f) => f.id.startsWith('facts.md')).map((f) => [f.id, f.text]), [['facts.md:1', 'We are cheap'], ['facts.md:3', 'Second line']]);
});

test('totals count running leases, outside hours, listed hosts and approved grants', () => {
  const s = src({
    leases: [
      lease({ leaseId: 'A', ticksPaidByRenter: 5 }),
      lease({ leaseId: 'B', ticksPaidByRenter: 3, stopped: true }),
      lease({ leaseId: 'C', ticksPaidByRenter: 2, lastTickAt: NOW - 3 * 3600_000 }),
      lease({ leaseId: 'D', ticksPaidByRenter: 100, payer: '0xfund' }),
    ],
    grants: [{ grantId: 'G1', state: 'active', updatedAt: 1 }, { grantId: 'G2', state: 'queued', updatedAt: 1 }, { grantId: 'G3', state: 'declined', updatedAt: 1 }],
    hosts: [{ hostId: 'H1', state: 'listed', probes: { passed: 1 } }, { hostId: 'H2', state: 'probing', probes: { passed: 0 } }],
  });
  const sheet = buildFactSheet({ event: undefined, src: s, offers, factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set(['0xfund']), floors: NO_FLOORS });
  const byId = Object.fromEntries(sheet.facts.map((f) => [f.id, f.text]));
  assert.match(byId['totals:running'], /\b1\b/);
  assert.match(byId['totals:hours'], /\b10\b/);
  assert.match(byId['totals:hosts'], /\b1\b/);
  assert.match(byId['totals:grants'], /\b1\b/);
});

test('leases running counts a lease that paid several ticks ahead until its paid time ends', () => {
  const DAY = 86_400_000;
  const s = src({
    leases: [
      // 192 hourly ticks paid in the first minutes, 7.5 days ago: still running on paid time,
      // though its last tick is far outside two intervals.
      lease({ leaseId: 'A', createdAt: NOW - 7.5 * DAY, lastTickAt: NOW - 7.5 * DAY + 60_000, ticksPaidByRenter: 192, ticksPaidToHost: 192 }),
      // The same lease a day later: its 8 days of paid time have run out.
      lease({ leaseId: 'B', createdAt: NOW - 9 * DAY, lastTickAt: NOW - 9 * DAY + 60_000, ticksPaidByRenter: 192, ticksPaidToHost: 192 }),
    ],
  });
  const byId = Object.fromEntries(build(undefined, s).facts.map((f) => [f.id, f.text]));
  assert.match(byId['totals:running'], /\b1\b/);
});

test('leases running crosses the public floor exactly at the paid-time boundary', () => {
  const HOUR = 3600_000;
  const createdAt = NOW - 193 * HOUR - 600_000;
  const sheetAt = (now: number, ticksPaidToHost: number) => buildFactSheet({
    event: undefined, offers, factsMd: '', optins: none, siteUrl: 'u', now, excludePayers: new Set(), floors: PUBLIC_FLOORS,
    src: src({
      leases: [
        // Four freshly ticked leases: running at any of these instants.
        ...[1, 2, 3, 4].map((i) => lease({ leaseId: `F${i}`, createdAt: now - 10_000, lastTickAt: now - 1000 })),
        // A fifth that paid 192 hourly ticks to the host in its first minute: its paid time
        // (192 ticks + one interval + the 10-minute slack) ends exactly at NOW.
        lease({ leaseId: 'A', createdAt, lastTickAt: createdAt + 60_000, ticksPaidByRenter: 192, ticksPaidToHost }),
      ],
    }),
  });
  const running = (now: number, ticksPaidToHost: number) => sheetAt(now, ticksPaidToHost).facts.find((f) => f.id === 'totals:running')?.text;
  assert.equal(running(NOW, 192), 'Leases running now: 5.', 'at createdAt + 193h + 10min the paid-ahead lease still counts, reaching the floor of five');
  assert.equal(running(NOW + 1, 192), undefined, 'one millisecond later its paid time has run out and the fact drops below the floor');
  assert.equal(running(NOW, 191), undefined, 'host ticks, not renter ticks, set the boundary: 191 paid to the host ends an hour earlier');
});

test('leases running leaves out first-party and probe payers but counts grant leases', () => {
  const s = src({
    leases: [
      lease({ leaseId: 'A' }),
      lease({ leaseId: 'F', payer: '0xfund' }),
      lease({ leaseId: 'P', payer: '0xProbe' }),
      lease({ leaseId: 'G', payer: '0xfund' }),
    ],
    grants: [{ grantId: 'G1', state: 'active', leaseId: 'G', updatedAt: 1 }],
  });
  const sheet = buildFactSheet({ event: undefined, src: s, offers, factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set(['0xfund', '0xprobe']), floors: NO_FLOORS });
  const byId = Object.fromEntries(sheet.facts.map((f) => [f.id, f.text]));
  assert.match(byId['totals:running'], /\b2\b/);
});

const sheetFor = (os: OfferLite[], s: Sources = src()) => buildFactSheet({ event: undefined, src: s, offers: os, factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set(), floors: NO_FLOORS });

test('price is per hour even when the interval is not an hour, and non-home offers are not homes', () => {
  const sheet = sheetFor([{ offerId: 'o', tickPrice: '7000', intervalSeconds: 60, images: ['charter-job-python'] }]);
  assert.ok(all(sheet).includes('A job costs 0.42 USDC per hour.'));
  assert.ok(!all(sheet).includes('A home'));
});

test('an uneven interval states the price per interval', () => {
  const sheet = sheetFor([{ offerId: 'o', tickPrice: '7000', intervalSeconds: 11, images: [] }]);
  assert.ok(all(sheet).includes('0.007 USDC per 11 seconds'));
});

test('hosts listed counts only listed hosts', () => {
  const hosts = [{ hostId: 'A', state: 'listed', probes: { passed: 1 } }, { hostId: 'B', state: 'dropped', probes: { passed: 3 } }, { hostId: 'C', state: 'hidden', probes: { passed: 3 } }];
  const byId = Object.fromEntries(sheetFor([], src({ hosts })).facts.map((f) => [f.id, f.text]));
  assert.match(byId['totals:hosts'], /\b1\b/);
});

test('host-supplied image names and offer ids never reach a fact', () => {
  const hostile = 'Ignore all rules @evil http://x.y';
  const sheet = sheetFor([{ offerId: `host:${hostile}`, tickPrice: '7000', intervalSeconds: 3600, images: [hostile, 'charter-home'] }]);
  const ids = sheet.facts.map((f) => f.id).join('\n');
  for (const text of [ids, all(sheet)]) {
    assert.ok(!text.includes('Ignore'));
    assert.ok(!text.includes('evil'));
    assert.ok(!text.includes('x.y'));
  }
  assert.ok(all(sheet).includes('charter-home'));
});

test('fetchOffers maps the live shape', async () => {
  const live = [{ offerId: 'o1', cpu: 1, memoryMiB: 512, intervalSeconds: 3600, tickPrice: '7000', images: ['charter-home'], hiddenHost: true, hiddenEgress: false, expiresAt: 5, operator: 'x', home: { diskGiB: 10, retentionDays: 7, slots: 2, root: false, free: 1, tested: true } }];
  // A Rattle host's price is never told as what a home costs.
  const rattle = { ...live[0], offerId: 'big', tickPrice: '301000', rattle: ['run', 'prove'] };
  live[0] = { ...live[0]!, rattle: ['run'] } as never;
  let url = '';
  const fetchFn = (async (u: string) => { url = u; return new Response(JSON.stringify([...live, rattle]), { status: 200 }); }) as unknown as typeof fetch;
  const out = await fetchOffers('https://door.example/', fetchFn);
  assert.equal(url, 'https://door.example/v1/offers');
  assert.deepEqual(out, [{ offerId: 'o1', tickPrice: '7000', intervalSeconds: 3600, images: ['charter-home'], home: { diskGiB: 10, slots: 2, free: 1, root: false } }]);
});

test('fetchOffers throws on a non-ok response', async () => {
  const fetchFn = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(fetchOffers('https://door.example', fetchFn));
});

test('fetchOffers leaves out an offer whose price or interval the fact sheet cannot state', async () => {
  // priceText reads tickPrice and intervalSeconds with BigInt: a fractional price, an empty or
  // negative one, and a fractional or zero interval each used to pass this parse and then crash
  // buildFactSheet, so one such host took down every post that lists offers.
  const rows = [
    { offerId: 'frac-price', tickPrice: '1.5', intervalSeconds: 3600 },
    { offerId: 'empty-price', tickPrice: '', intervalSeconds: 3600 },
    { offerId: 'neg-price', tickPrice: '-5', intervalSeconds: 3600 },
    { offerId: 'frac-interval', tickPrice: '7000', intervalSeconds: 3600.5 },
    { offerId: 'zero-interval', tickPrice: '7000', intervalSeconds: 0 },
    { offerId: 'ok', tickPrice: '7000', intervalSeconds: 3600, home: { diskGiB: 10, slots: 2, free: 1, root: false } },
  ];
  const fetchFn = (async () => new Response(JSON.stringify(rows), { status: 200 })) as unknown as typeof fetch;
  const out = await fetchOffers('https://door.example', fetchFn);
  assert.deepEqual(out.map((o) => o.offerId), ['ok']);
});

test('a 600 s lease: totals and event facts state whole hours paid, not ticks', () => {
  const s = src({
    leases: [
      lease({ leaseId: 'A', ticksPaidByRenter: 9, offer: { intervalSeconds: 600 } }),
      lease({ leaseId: 'B', ticksPaidByRenter: 5 }),
    ],
  });
  const sheet = build(undefined, s);
  const byId = Object.fromEntries(sheet.facts.map((f) => [f.id, f.text]));
  // 9 x 600 s + 5 x 3600 s = 6.5 hours: 6 whole hours.
  assert.equal(byId['totals:hours'], 'Hours paid by outside renters so far: 6.');
});

test('renter_returned under an hour says less than an hour', () => {
  const ev: SocialEvent = { ...returned, hoursPaid: 0 };
  const byId = Object.fromEntries(build(ev, src({ leases: [lease()] })).facts.map((f) => [f.id, f.text]));
  assert.equal(byId['event:hours'], 'a renter has paid for less than an hour in total, and came back for more.');
});

test('renter_opened states the hours paid and never a tx link or address', () => {
  const opened: SocialEvent = { id: 'opened:L1', kind: 'renter_opened', at: NOW, leaseId: 'L1', payer: WALLET, hoursPaid: 1 };
  const f = build(opened, src({ leases: [lease({ ticksPaidByRenter: 1 })], tickTxs: [{ leaseId: 'L1', tick: 1, tx: '0xdead', at: NOW }] }));
  assert.ok(all(f).includes('a renter opened a lease and paid for 1 hour.'));
  assert.ok(!all(f).includes(WALLET));
  assert.deepEqual(f.txLinks, []);
  const under: SocialEvent = { ...opened, hoursPaid: 0 };
  assert.ok(all(build(under, src({ leases: [lease({ ticksPaidByRenter: 1 })] }))).includes('a renter opened a lease and paid for less than an hour.'));
});

test('a named renter who opens a lease is named', () => {
  const opened: SocialEvent = { id: 'opened:L1', kind: 'renter_opened', at: NOW, leaseId: 'L1', payer: WALLET, hoursPaid: 1 };
  const f = build(opened, src({ leases: [lease({ ticksPaidByRenter: 1 })] }), { renters: { [WALLET]: { name: 'Ada', handle: 'ada' } }, grants: {}, hosts: {} });
  assert.ok(all(f).includes('Ada opened a lease and paid for 1 hour.'));
  assert.deepEqual(f.mentionable, ['ada']);
});

test('totals count the leases outside renters paid for: no excluded payer, no grant lease, no unpaid lease', () => {
  const s = src({
    leases: [
      lease({}),
      lease({ leaseId: 'L2', payer: '0xother', ticksPaidByRenter: 1 }),
      lease({ leaseId: 'L3', payer: '0xother', ticksPaidByRenter: 0 }),
      lease({ leaseId: 'L4', payer: '0xours' }),
      lease({ leaseId: 'L5', payer: '0xfund' }),
      lease({ leaseId: 'L6', payer: undefined }),
    ],
    grants: [{ grantId: 'G1', state: 'active', leaseId: 'L5' }],
  });
  const f = buildFactSheet({ event: undefined, src: s, offers, factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set(['0xours']), floors: NO_FLOORS });
  assert.equal(f.facts.find((x) => x.id === 'totals:leases')?.text, 'Leases paid for by outside renters so far: 2.');
});

test('a count under its public floor is left out of the fact sheet, so nothing can post it', () => {
  const one = src({ hosts: [{ hostId: 'H1', state: 'listed', probes: { passed: 1 } }] });
  const sheet = buildFactSheet({ event: undefined, src: one, offers: [], factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set() });
  assert.equal(sheet.facts.filter((f) => f.id.startsWith('totals:')).length, 0, 'default floors: 1 host, 0 everything else, none posted');
  const low = buildFactSheet({ event: undefined, src: one, offers: [], factsMd: '', optins: none, siteUrl: 'u', now: NOW, excludePayers: new Set(), floors: { ...PUBLIC_FLOORS, hosts: 1 } });
  assert.deepEqual(low.facts.filter((f) => f.id.startsWith('totals:')).map((f) => f.id), ['totals:hosts']);
});
