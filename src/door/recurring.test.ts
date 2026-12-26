import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOUNTIES, BountyStore, bountiesCommand, bountyById, type Bounty, type BountyClaim } from './bounties.js';
import { claimPeriod, maxCostMicro, paidHoursBetween, parseRecurringStarts, proofReused, publicRecurring, RECURRING_BOUNTIES, recurringRefusal, type RecurringBounty } from './recurring.js';
import { DoorLedger, TICK_TXS_FILE, type DoorLease } from './ledger.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2027-01-04T00:00:00Z');
const w = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const hash = (i: number) => '0x' + i.toString(16).padStart(64, '0');
const home = (i: number) => i.toString(16).padStart(16, '0');
const lease32 = (i: number) => i.toString(16).padStart(32, '0');

/** A weekly bounty, 3 USDC, two takers, four weeks, and a cap of three payouts: the cap bites before the takers do. */
const WEEKLY: RecurringBounty = {
  id: 'weekly-fault', title: 't', payMicro: '3000000', summary: 's', proof: ['leaseId', 'report'], checks: 'c',
  recurring: { periodDays: 7, takersPerPeriod: 2, maxPeriods: 4, capMicro: '9000000', minPaidHours: 144, claimGraceHours: 48 },
};
const only = (b: Bounty) => (id: string) => (id === b.id ? b : bountyById(id));

function store(b: Bounty = WEEKLY) {
  const dir = mkdtempSync(join(tmpdir(), 'recurring-'));
  const file = join(dir, 'bounty-claims.jsonl');
  let n = 0;
  const clock = { t: START };
  const s = new BountyStore(file, () => clock.t, only(b));
  /** A pending claim by wallet `i` for week `week` (1 based). */
  const add = (i: number, week: number, report = `report ${++n}`) =>
    s.add(b.id, { payoutWallet: w(i), leaseId: lease32(i), report }, 'tok', { period: week, periodStart: START + (week - 1) * 7 * DAY, payMicro: b.payMicro, homeId: home(i) });
  return { dir, file, s, add, clock };
}
const at = (week: number) => ({ period: week, periodStart: START + (week - 1) * 7 * DAY });

test('the proposed tasks ship with clean copy, a grace shorter than the hours needed, and a cap the periods cannot pass', () => {
  assert.equal(JSON.stringify(RECURRING_BOUNTIES).includes('—'), false);
  for (const b of RECURRING_BOUNTIES) {
    const r = b.recurring;
    assert.ok(r.claimGraceHours < r.minPaidHours, `${b.id}: a claim in the grace can only be for the period before`);
    assert.ok(r.minPaidHours <= r.periodDays * 24);
    assert.ok(maxCostMicro(b) <= BigInt(r.capMicro));
    assert.ok(BOUNTIES.every((o) => o.id !== b.id));
  }
  assert.equal(RECURRING_BOUNTIES.reduce((s, b) => s + maxCostMicro(b), 0n), 36_000_000n);
});

test('maxCostMicro is the lower of the cap and what every period can pay', () => {
  assert.equal(maxCostMicro(WEEKLY), 9_000_000n);
  assert.equal(maxCostMicro({ ...WEEKLY, recurring: { ...WEEKLY.recurring, capMicro: '99000000' } }), 24_000_000n);
  // A cap that is not a whole number of payouts never pays part of one.
  assert.equal(maxCostMicro({ ...WEEKLY, recurring: { ...WEEKLY.recurring, capMicro: '8999999' } }), 6_000_000n);
});

test('parseRecurringStarts: nothing set is nothing on; a bad entry stops the door', () => {
  assert.equal(parseRecurringStarts(undefined).size, 0);
  assert.equal(parseRecurringStarts('  ').size, 0);
  const m = parseRecurringStarts(' network-week@2027-01-04T00:00:00Z , weekly-fault@2027-01-11T00:00:00Z ');
  assert.deepEqual([...m], [['network-week', START], ['weekly-fault', START + 7 * DAY]]);
  for (const bad of ['network-week', 'nope@2027-01-04T00:00:00Z', 'rent-cold@2027-01-04T00:00:00Z', 'network-week@soon', 'network-week@2027-01-04T05:00:00Z', 'network-week@2027-01-04T00:00:00Z,network-week@2027-01-11T00:00:00Z']) {
    assert.throws(() => parseRecurringStarts(bad), /CHARTER_RECURRING_BOUNTIES/, bad);
  }
});

test('claimPeriod: a claim counts for the week before until its grace ends, to the millisecond', () => {
  const end1 = START + 7 * DAY;
  assert.equal(claimPeriod(WEEKLY, START, START - 1), undefined);
  assert.deepEqual(claimPeriod(WEEKLY, START, START), at(1));
  assert.deepEqual(claimPeriod(WEEKLY, START, end1 - 1), at(1));
  assert.deepEqual(claimPeriod(WEEKLY, START, end1), at(1));
  assert.deepEqual(claimPeriod(WEEKLY, START, end1 + 48 * HOUR - 1), at(1));
  assert.deepEqual(claimPeriod(WEEKLY, START, end1 + 48 * HOUR), at(2));
  const last = START + 28 * DAY + 48 * HOUR;
  assert.deepEqual(claimPeriod(WEEKLY, START, last - 1), at(4));
  assert.equal(claimPeriod(WEEKLY, START, last), undefined);
});

const leaseOf = (o: Partial<DoorLease>): DoorLease =>
  ({ leaseId: lease32(1), homeId: home(1), payer: w(1), createdAt: START, ticksPaidByRenter: 0, offer: { intervalSeconds: 3600 }, ...o }) as DoorLease;

test('paidHoursBetween counts only this home, this payer, and time inside the period that has passed', () => {
  const end = START + 7 * DAY;
  const hours = (ls: DoorLease[], to = end) => paidHoursBetween(ls, home(1), w(1), START, to);
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 150, paidThrough: START + 150 * HOUR })]), 150);
  // Started a day before and paid past the end: the period holds 168 hours and no more.
  assert.equal(hours([leaseOf({ createdAt: START - DAY, ticksPaidByRenter: 300, paidThrough: START + 276 * HOUR })]), 168);
  // Hours bought ahead do not count until they have passed.
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 168, paidThrough: end })], START + 10 * HOUR), 10);
  // Paid up before the period began.
  assert.equal(hours([leaseOf({ createdAt: START - 10 * DAY, ticksPaidByRenter: 200, paidThrough: START - 40 * HOUR })]), 0);
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 150, paidThrough: START + 150 * HOUR, payer: w(2) })]), 0);
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 150, paidThrough: START + 150 * HOUR, homeId: home(2) })]), 0);
  // A host that answers a far paid-through for one paid hour buys one hour.
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 1, paidThrough: end })]), 1);
  // Two leases of the home, one after the other.
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 50, paidThrough: START + 50 * HOUR }), leaseOf({ leaseId: lease32(2), createdAt: START + 60 * HOUR, ticksPaidByRenter: 100, paidThrough: START + 160 * HOUR })]), 150);
  // A lease from before the ledger kept paidThrough.
  assert.equal(hours([leaseOf({ ticksPaidByRenter: 30 })]), 30);
});

test('paidHoursBetween: a home that slept counts the hours paid in the period, not the hours they lasted', () => {
  const end = START + 7 * DAY;
  // 140 hours used before the week; the last 12 paid hours carry it asleep through all 168 hours of it.
  const slept = leaseOf({ createdAt: START - 6 * DAY, ticksPaidByRenter: 152, paidThrough: end, slept: true });
  assert.equal(paidHoursBetween([slept], home(1), w(1), START, end, () => 12), 12);
  // Nothing known about when it paid is nothing counted.
  assert.equal(paidHoursBetween([slept], home(1), w(1), START, end), 0);
  // Really paid for in the week.
  const paid = leaseOf({ ticksPaidByRenter: 144, paidThrough: START + 400 * HOUR, slept: true });
  assert.equal(paidHoursBetween([paid], home(1), w(1), START, end, () => 144), 144);
  // Bought at once, a day in: only a day has passed.
  assert.equal(paidHoursBetween([paid], home(1), w(1), START, START + DAY, () => 144), 24);
  // More receipts than settled hours count as the hours.
  assert.equal(paidHoursBetween([leaseOf({ ticksPaidByRenter: 2, slept: true })], home(1), w(1), START, end, () => 9), 2);
});

test('ticksSettledIn counts a lease\'s receipts inside the window, each transaction once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticks-'));
  const ledger = new DoorLedger(join(dir, 'door-ledger.json'));
  assert.equal(ledger.ticksSettledIn(lease32(1), 0, Number.MAX_SAFE_INTEGER), 0);
  [START - 1, START, START + HOUR, START + 2 * HOUR].forEach((t, i) => ledger.tickTx(lease32(1), hash(i), t));
  ledger.tickTx(lease32(1), hash(1), START + 1);
  ledger.tickTx(lease32(2), hash(9), START);
  appendFileSync(join(dir, TICK_TXS_FILE), `{"leaseId":"${lease32(1)}","tx`);
  assert.equal(ledger.ticksSettledIn(lease32(1), START, START + 2 * HOUR), 2);
});

test('a pending claim holds its place, a rejected one gives it back, and a week\'s places end with the week', () => {
  const { s, add } = store();
  const a = add(1, 1);
  add(2, 1);
  const full = () => recurringRefusal(WEEKLY, s.liveFor('weekly-fault'), { ...at(1), payoutWallet: w(3), homeId: home(3) });
  assert.equal(full(), 'period_full');
  assert.equal(recurringRefusal(WEEKLY, s.liveFor('weekly-fault'), { ...at(2), payoutWallet: w(3), homeId: home(3) }), undefined);
  s.reject(a.claimId, 'no');
  assert.equal(full(), undefined);
});

test('a wallet, and a home, is paid once a period and again the next one', () => {
  const { s, add } = store();
  add(1, 1);
  const refusal = (week: number, wallet: number, h: number) => recurringRefusal(WEEKLY, s.liveFor('weekly-fault'), { ...at(week), payoutWallet: w(wallet), homeId: home(h) });
  assert.equal(refusal(1, 1, 9), 'already_claimed');
  assert.equal(refusal(1, 9, 1), 'already_claimed');
  assert.equal(refusal(2, 1, 1), undefined);
});

test('claims stop at the cap, counting the pending ones, and after the last period', () => {
  const { s, add } = store();
  add(1, 1);
  add(2, 1);
  add(1, 2);
  assert.equal(recurringRefusal(WEEKLY, s.liveFor('weekly-fault'), { ...at(3), payoutWallet: w(1), homeId: home(1) }), 'cap_reached');
  assert.equal(recurringRefusal(WEEKLY, [], { ...at(5), payoutWallet: w(1), homeId: home(1) }), 'closed');
});

test('moving the start does not reopen a paid week or add periods', () => {
  const { s, add } = store({ ...WEEKLY, recurring: { ...WEEKLY.recurring, capMicro: '99000000' } } as RecurringBounty);
  const roomy = { ...WEEKLY, recurring: { ...WEEKLY.recurring, capMicro: '99000000' } };
  for (const week of [1, 2, 3, 4]) add(1, week);
  const live = s.liveFor('weekly-fault');
  const shifted = { period: 1, periodStart: START + DAY, payoutWallet: w(1), homeId: home(1) };
  assert.equal(recurringRefusal(roomy, live, shifted), 'already_claimed');
  // A new start after all four weeks, numbered 1 again, is still a fifth period.
  assert.equal(recurringRefusal(roomy, live, { period: 1, periodStart: START + 60 * DAY, payoutWallet: w(5), homeId: home(5) }), 'closed');
});

test('markPaid refuses a third taker, the same wallet twice, a payout past the cap and a fifth period', () => {
  const t1 = store();
  const three = [1, 2, 3].map((i) => t1.add(i, 1));
  t1.s.markPaid(three[0]!.claimId, hash(1));
  t1.s.markPaid(three[1]!.claimId, hash(2));
  assert.throws(() => t1.s.markPaid(three[2]!.claimId, hash(3)), /period_full/);

  const t2 = store();
  const twice = [t2.add(1, 1), t2.add(1, 1)];
  t2.s.markPaid(twice[0]!.claimId, hash(1));
  assert.throws(() => t2.s.markPaid(twice[1]!.claimId, hash(2)), /already_claimed/);

  const t3 = store();
  const capped = [t3.add(1, 1), t3.add(1, 2), t3.add(1, 3), t3.add(1, 4)];
  capped.slice(0, 3).forEach((c, i) => t3.s.markPaid(c.claimId, hash(i + 1)));
  assert.throws(() => t3.s.markPaid(capped[3]!.claimId, hash(4)), /cap_reached/);

  const t4 = store();
  assert.throws(() => t4.s.markPaid(t4.add(1, 5).claimId, hash(1)), /closed/);
  assert.equal(t4.s.all()[0]!.state, 'pending');
});

test('the cap counts what each claim was promised, not what the bounty pays now', () => {
  const { s, add, file, clock } = store();
  s.markPaid(add(1, 1).claimId, hash(1));
  s.markPaid(add(2, 1).claimId, hash(2));
  const later = add(1, 2);
  const cheaper: RecurringBounty = { ...WEEKLY, payMicro: '1000000', recurring: { ...WEEKLY.recurring, capMicro: '8000000' } };
  const again = new BountyStore(file, () => clock.t, only(cheaper));
  assert.throws(() => again.markPaid(later.claimId, hash(3)), /cap_reached/);
});

test('markPaid refuses a proof already paid for, and one wallet\'s last payout transaction used again', () => {
  const { s, add } = store();
  const a = add(1, 1, 'GET /x answered 500');
  const b = add(2, 1, '  get /x   answered 500 ');
  const c = add(1, 2);
  s.markPaid(a.claimId, hash(1));
  assert.throws(() => s.markPaid(b.claimId, hash(2)), /proof_already_used/);
  assert.throws(() => s.markPaid(c.claimId, hash(1)), /payout transaction/);
  s.markPaid(c.claimId, hash(3));
});

test('proofReused compares a tx, an address without its query, and a report without its spacing', () => {
  const live = [{ claimId: 'a', state: 'paid', report: 'One  two', url: 'https://h1.x.test/log.json', txHash: hash(1) }] as BountyClaim[];
  assert.equal(proofReused(live, { report: ' one two\n' }), true);
  assert.equal(proofReused(live, { url: 'https://h1.x.test/log.json?week=2' }), true);
  assert.equal(proofReused(live, { url: 'https://h1.x.test/week-2.json' }), false);
  // The home's site decodes each path name and answers a folder with its index.html, so a
  // respelled address is the same file the earlier claim already served.
  assert.equal(proofReused(live, { url: 'https://h1.x.test/%6cog.json' }), true);
  assert.equal(proofReused(live, { url: 'https://h1.x.test/log%2ejson' }), true);
  const folder = [{ claimId: 'b', state: 'paid', url: 'https://h1.x.test/week/index.html' }] as BountyClaim[];
  assert.equal(proofReused(folder, { url: 'https://h1.x.test/week/' }), true);
  assert.equal(proofReused(folder, { url: 'https://h1.x.test/week-2/' }), false);
  // A name that does not decode is compared as written, and never throws.
  assert.equal(proofReused(live, { url: 'https://h1.x.test/%zz.json' }), false);
  assert.equal(proofReused(live, { txHash: hash(1) }), true);
  assert.equal(proofReused(live, { report: 'three' }), false);
});

test('claim records from before recurring bounties load and keep their rules', () => {
  const { s, file, add } = store();
  const old = (id: string, wallet: number, state = 'pending') =>
    JSON.stringify({ claimId: id.repeat(32), bountyId: 'rent-cold', state, payoutWallet: w(wallet), leaseId: lease32(wallet), report: 'r', tokenHash: '00', createdAt: 1, updatedAt: 1, ...(state === 'paid' ? { payoutTx: hash(wallet) } : {}) }) + '\n';
  appendFileSync(file, old('a', 1, 'paid') + old('b', 1) + old('c', 2));
  assert.throws(() => s.markPaid('b'.repeat(32), hash(9)), /already paid to wallet/);
  // The same payer and the same payout tx as another wallet's claim: one-off rules do not look at either.
  assert.equal(s.markPaid('c'.repeat(32), hash(1)).state, 'paid');
  // A one-off payout neither fills a week nor counts to a recurring cap.
  assert.equal(recurringRefusal(WEEKLY, s.liveFor('weekly-fault'), { ...at(1), payoutWallet: w(1), homeId: home(1) }), undefined);
  assert.equal(s.markPaid(add(1, 1).claimId, hash(5)).period, 1);
});

test('publicRecurring shows the period, the places left and when the next one opens', () => {
  const { s, add } = store();
  const row = (now: number) => publicRecurring(s.forBounty('weekly-fault'), WEEKLY, START, now) as Record<string, any>;
  const before = row(START - 1);
  assert.equal(before.status, 'not_open');
  assert.equal(before.period, null);
  assert.equal(before.nextPeriodOpensAt, START);

  add(1, 1);
  const r = row(START + 6.5 * DAY);
  assert.equal(r.status, 'open');
  assert.deepEqual(r.period, { number: 1, opensAt: START, endsAt: START + 7 * DAY, claimBy: START + 9 * DAY, placesLeft: 1 });
  assert.equal(r.nextPeriodOpensAt, START + 7 * DAY);
  assert.deepEqual([r.payUsdc, r.pendingClaims, r.slots, r.slotsLeft], ['3.00', 1, 2, 1]);
  assert.deepEqual(r.recurring, { periodDays: 7, takersPerPeriod: 2, maxPeriods: 4, capUsdc: '9.00', paidUsdc: '0.00', minPaidHours: 144, claimGraceHours: 48 });

  // Week 2 has begun and week 1 can still be claimed.
  const grace = row(START + 8 * DAY);
  assert.equal(grace.period.number, 2);
  assert.deepEqual(grace.claimsCountFor, { number: 1, placesLeft: 1, claimBy: START + 9 * DAY });

  add(2, 1);
  const full = row(START + 6.6 * DAY);
  assert.equal(full.status, 'full');
  assert.equal(full.period.placesLeft, 0);
  assert.equal(JSON.stringify(full).includes(w(1)), false);
});

test('publicRecurring: places left never pass the cap, the last week has no next one, and a spent cap closes it', () => {
  const { s, add } = store();
  const row = (now: number) => publicRecurring(s.forBounty('weekly-fault'), WEEKLY, START, now) as Record<string, any>;
  const paid = [add(1, 1), add(2, 1)];
  assert.equal(row(START + 9 * DAY).period.placesLeft, 1);
  assert.equal(row(START + 22 * DAY).nextPeriodOpensAt, null);
  assert.equal(row(START + 30 * DAY - 1).status, 'open');
  assert.equal(row(START + 30 * DAY).status, 'closed');
  paid.push(add(1, 2));
  assert.equal(row(START + 16 * DAY).status, 'full');
  paid.forEach((c, i) => s.markPaid(c.claimId, hash(i + 1)));
  const spent = row(START + 16 * DAY);
  assert.deepEqual([spent.status, spent.nextPeriodOpensAt, spent.recurring.paidUsdc], ['closed', null, '9.00']);
});

test('the list names a recurring claim\'s period and leaves a one-off line as it was', () => {
  const { dir, s, add } = store();
  const one = s.add('paid-inference', { payoutWallet: w(1), leaseId: lease32(1), txHash: hash(1) }, 'tok');
  const c = add(1, 2);
  const out: string[] = [];
  assert.equal(bountiesCommand(['list'], { CHARTER_DATA_DIR: dir }, () => START, (m) => out.push(m)), 0);
  const lines = out[0]!.split('\n');
  assert.ok(lines.includes(`${one.claimId} paid-inference pending lease ${lease32(1)} to ${w(1)} ${new Date(START).toISOString()}`));
  assert.ok(lines.includes(`${c.claimId} weekly-fault pending lease ${lease32(1)} to ${w(1)} ${new Date(START).toISOString()} period 2`));
});
