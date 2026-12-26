import type { Bounty, BountyClaim } from './bounties.js';
import type { DoorLease } from './ledger.js';

/**
 * Recurring bounties: a task one wallet can be paid for once per period, so a home that stays keeps earning.
 * Each has hard limits: takers per period, a number of periods, and a total in USDC. The door refuses a claim
 * past any of them, and `charter-door bounties paid` refuses to record one. All are off until
 * CHARTER_RECURRING_BOUNTIES names one with its start time (parseRecurringStarts).
 *
 * A claim keeps its period's start time, not only its number, and the limits count by that time: moving the
 * start later neither reopens a paid period nor adds one.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type RecurringId = 'network-week' | 'weekly-fault';

export interface Recurring {
  periodDays: number;
  takersPerPeriod: number;
  maxPeriods: number;
  /** The most this bounty ever pays, every period together, in micro-USDC. */
  capMicro: string;
  /** Hours of the period the claimer's own wallet paid for the home. */
  minPaidHours: number;
  /** How long after a period ends it can still be claimed. Shorter than minPaidHours, so no claim could be for either of two periods. */
  claimGraceHours: number;
}

export interface RecurringBounty extends Bounty {
  id: RecurringId;
  recurring: Recurring;
}

/** What the home asks for, once an hour, in the network-week bounty. */
export const NETWORK_TARGETS = ['github.com', 'registry.npmjs.org', 'pypi.org', 'huggingface.co', 'api.telegram.org', 'www.google.com'] as const;
/** Hours of a day's 24 its log must cover, how many such days a week needs, and how soon after the day its receipt is due. */
export const NETWORK_DAY_HOURS = 20;
export const NETWORK_GOOD_DAYS = 6;
export const NETWORK_SIGN_HOURS = 6;

export const RECURRING_BOUNTIES: readonly RecurringBounty[] = [
  {
    id: 'network-week',
    title: 'Log what a home can reach, for a week',
    payMicro: '3000000',
    summary:
      `From a Charter home, once an hour, request https:// and each of these names through the home's normal network: ${NETWORK_TARGETS.join(', ')}. ` +
      'Write one line per request to that day\'s log, days in UTC: "<ISO time in UTC> <name> <status> <milliseconds>", with ERR as the status when no answer came. ' +
      `Within ${NETWORK_SIGN_HOURS} hours after each day ends, get a receipt for that day's log with "charter-x402 receipt <file>". ` +
      'Serve one JSON file for the week at the home\'s web address, with a new path each week: {"days":[{"log":"<the day\'s log, byte for byte>","receipt":<the saved receipt>}]}.',
    proof: ['leaseId', 'url'],
    checks:
      `A script reads the file. At least ${NETWORK_GOOD_DAYS} days of the period each have every name in at least ${NETWORK_DAY_HOURS} of the 24 hours, and a receipt from this home that matches the log and was signed in time. ` +
      'Refusals and errors are the point: a name that never answers is paid the same. A copied log is not paid.',
    recurring: { periodDays: 7, takersPerPeriod: 2, maxPeriods: 4, capMicro: '24000000', minPaidHours: 144, claimGraceHours: 48 },
  },
  {
    id: 'weekly-fault',
    title: 'Find one thing that is wrong',
    payMicro: '3000000',
    summary:
      'From a home you keep, find one fault in Charter that is not known yet: a documented command or request that does not do what the documents say, or an answer that is wrong or misleading.',
    proof: ['leaseId', 'report'],
    checks:
      'The report has the exact command or request, the full answer, what the documents say and where they say it. A person runs it once and sees the same. A fault already fixed, already in a GitHub issue or already reported here is not paid, and neither is an opinion or a typing error in the text.',
    recurring: { periodDays: 7, takersPerPeriod: 1, maxPeriods: 4, capMicro: '12000000', minPaidHours: 144, claimGraceHours: 48 },
  },
];

export const isRecurring = (b: Bounty): b is RecurringBounty => b.recurring !== undefined;

/** The most a recurring bounty can pay: whole payouts, inside both the periods and the cap. */
export function maxCostMicro(b: RecurringBounty): bigint {
  const pay = BigInt(b.payMicro);
  const every = BigInt(b.recurring.takersPerPeriod * b.recurring.maxPeriods);
  const inCap = BigInt(b.recurring.capMicro) / pay;
  return pay * (every < inCap ? every : inCap);
}

/** CHARTER_RECURRING_BOUNTIES: `<id>@<ISO start>`, comma separated, each start a UTC midnight. Unset or empty: none is on. Throws on anything else. */
export function parseRecurringStarts(raw: string | undefined): Map<RecurringId, number> {
  const on = new Map<RecurringId, number>();
  for (const entry of (raw ?? '').split(',').map((e) => e.trim()).filter((e) => e !== '')) {
    const [id = '', iso = '', extra] = entry.split('@');
    const b = RECURRING_BOUNTIES.find((x) => x.id === id);
    // Date.parse alone rolls a day that does not exist (2027-02-30) into the next month, still at a
    // UTC midnight, so the calendar day is checked as written: a mistyped start stops the door
    // instead of quietly starting the first period days later.
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?Z)?$/.exec(iso);
    const day = m ? new Date(Date.UTC(2000, Number(m[2]) - 1, Number(m[3]))) : undefined;
    if (day && m) day.setUTCFullYear(Number(m[1]));
    const start = m && day && day.getUTCFullYear() === Number(m[1]) && day.getUTCMonth() === Number(m[2]) - 1 && day.getUTCDate() === Number(m[3]) ? day.getTime() : NaN;
    if (!b || extra !== undefined || on.has(b.id) || !Number.isFinite(start)) {
      throw new Error(`CHARTER_RECURRING_BOUNTIES must be <id>@<ISO time at 00:00 UTC>, comma separated, each of ${RECURRING_BOUNTIES.map((x) => x.id).join(', ')} at most once: ${JSON.stringify(entry)}`);
    }
    on.set(b.id, start);
  }
  return on;
}

export interface Period {
  /** 1 for the first. */
  period: number;
  /** Epoch ms. */
  periodStart: number;
}

const lengthMs = (b: RecurringBounty): number => b.recurring.periodDays * DAY_MS;
const graceMs = (b: RecurringBounty): number => b.recurring.claimGraceHours * HOUR_MS;

function periodAt(b: RecurringBounty, start: number, index: number): Period {
  const i = Math.min(Math.max(index, 0), b.recurring.maxPeriods - 1);
  return { period: i + 1, periodStart: start + i * lengthMs(b) };
}

/** The period a claim sent now is for, or undefined when none can be claimed: before the start, or after the last grace. */
export function claimPeriod(b: RecurringBounty, start: number, now: number): Period | undefined {
  if (now < start || now >= start + b.recurring.maxPeriods * lengthMs(b) + graceMs(b)) return undefined;
  return periodAt(b, start, Math.floor((now - start - graceMs(b)) / lengthMs(b)));
}

/** Intervals of a lease whose payment settled between two times (DoorLedger.ticksSettledIn). */
export type HoursPaidIn = (leaseId: string, from: number, to: number) => number;

/**
 * Whole hours between `from` and `to` that `payer` paid for this home. A lease's paid time runs on from its
 * opening, so it is the overlap with opening to paid-through, and never more than the hours the payer settled.
 * Sleep stretches paid time, so for a home that was ever told to sleep those dates prove nothing: only the hours
 * settled inside the window count (`paidIn`), and none when that is not known.
 */
export function paidHoursBetween(leases: DoorLease[], homeId: string, payer: string, from: number, to: number, paidIn: HoursPaidIn = () => 0): number {
  let ms = 0;
  for (const l of leases) {
    if (l.homeId !== homeId || l.payer?.toLowerCase() !== payer) continue;
    const intervalMs = l.offer.intervalSeconds * 1000;
    const bought = l.ticksPaidByRenter * intervalMs;
    if (l.slept) {
      ms += Math.min(bought, paidIn(l.leaseId, from, to) * intervalMs);
      continue;
    }
    const end = Math.min(l.paidThrough ?? l.createdAt + bought, to);
    ms += Math.min(bought, Math.max(0, end - Math.max(l.createdAt, from)));
  }
  return Math.floor(Math.min(ms, Math.max(0, to - from)) / HOUR_MS);
}

/** The checks the door makes on a recurring claim's home, after doorChecks. */
export function recurringChecks(
  b: RecurringBounty,
  claim: Pick<BountyClaim, 'payoutWallet' | 'url'>,
  homeId: string,
  leases: DoorLease[],
  p: Period,
  now: number,
  paidIn?: HoursPaidIn,
): { ok: true } | { ok: false; status: number; body: Record<string, unknown> } {
  const paidHours = paidHoursBetween(leases, homeId, claim.payoutWallet, p.periodStart, Math.min(now, p.periodStart + lengthMs(b)), paidIn);
  if (paidHours < b.recurring.minPaidHours) return { ok: false, status: 422, body: { error: 'not_yet', paidHours, needed: b.recurring.minPaidHours, period: p.period } };
  if (claim.url !== undefined && !new URL(claim.url).hostname.startsWith(`h${homeId}.`)) {
    return { ok: false, status: 422, body: { error: 'not_your_home', hint: 'url must be at the web address of the home this lease is for' } };
  }
  return { ok: true };
}

export type RecurringRefusal = 'already_claimed' | 'period_full' | 'cap_reached' | 'closed';

const promised = (b: RecurringBounty, c: BountyClaim): bigint => BigInt(c.payMicro ?? b.payMicro);
const total = (b: RecurringBounty, claims: BountyClaim[]): bigint => claims.reduce((s, c) => s + promised(b, c), 0n);
/** The claims whose period shares any time with the one starting at `periodStart`. */
const samePeriod = (b: RecurringBounty, claims: BountyClaim[], periodStart: number): BountyClaim[] =>
  claims.filter((c) => c.periodStart !== undefined && Math.abs(c.periodStart - periodStart) < lengthMs(b));

/**
 * Why one more claim does not fit beside `counted`, or undefined when it does. `counted` is this bounty's claims
 * that are not rejected when a claim comes in, and its paid ones when a payout is recorded.
 */
export function recurringRefusal(
  b: RecurringBounty,
  counted: BountyClaim[],
  next: Period & { payoutWallet: string; homeId: string | undefined; payMicro?: string },
): RecurringRefusal | undefined {
  const same = samePeriod(b, counted, next.periodStart);
  if (same.some((c) => c.payoutWallet === next.payoutWallet || (next.homeId !== undefined && c.homeId === next.homeId))) return 'already_claimed';
  const others = new Set(counted.map((c) => c.periodStart).filter((s) => s !== next.periodStart));
  if (next.period > b.recurring.maxPeriods || others.size >= b.recurring.maxPeriods) return 'closed';
  if (same.length >= b.recurring.takersPerPeriod) return 'period_full';
  if (total(b, counted) + BigInt(next.payMicro ?? b.payMicro) > BigInt(b.recurring.capMicro)) return 'cap_reached';
  return undefined;
}

const plain = (report: string): string => report.trim().replace(/\s+/g, ' ').toLowerCase();
const place = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

/** Whether one of `claims` already used this transaction, web address (its query aside) or report (its spacing and case aside). */
export function proofReused(claims: BountyClaim[], proof: Pick<BountyClaim, 'txHash' | 'url' | 'report'>): boolean {
  return claims.some(
    (c) =>
      (proof.txHash !== undefined && c.txHash === proof.txHash) ||
      (proof.url !== undefined && c.url !== undefined && place(c.url) === place(proof.url)) ||
      (proof.report !== undefined && c.report !== undefined && plain(c.report) === plain(proof.report)),
  );
}

const usdc = (micro: bigint): string => (Number(micro) / 1e6).toFixed(2);

/** When the next period opens, or null when there is none left to open. `claims` is all of this bounty's claims. */
export function nextPeriodOpensAt(claims: BountyClaim[], b: RecurringBounty, start: number, now: number): number | null {
  if (total(b, claims.filter((c) => c.state === 'paid')) + BigInt(b.payMicro) > BigInt(b.recurring.capMicro)) return null;
  const index = now < start ? 0 : Math.floor((now - start) / lengthMs(b)) + 1;
  return index < b.recurring.maxPeriods ? start + index * lengthMs(b) : null;
}

/** What GET /v1/bounties shows of a recurring bounty: the limits and the counts, never a claim's wallet, lease or report. */
export function publicRecurring(claims: BountyClaim[], b: RecurringBounty, start: number, now: number): Record<string, unknown> {
  const r = b.recurring;
  const pay = BigInt(b.payMicro);
  const live = claims.filter((c) => c.state !== 'rejected');
  const paid = claims.filter((c) => c.state === 'paid').sort((x, y) => x.createdAt - y.createdAt);
  const room = (counted: BountyClaim[]): number => Math.max(0, Number((BigInt(r.capMicro) - total(b, counted)) / pay));
  const placesLeft = (p: Period): number => Math.max(0, Math.min(r.takersPerPeriod - samePeriod(b, live, p.periodStart).length, room(live)));
  const claimBy = (p: Period): number => p.periodStart + lengthMs(b) + graceMs(b);
  const current = now < start ? undefined : periodAt(b, start, Math.floor((now - start) / lengthMs(b)));
  const claiming = claimPeriod(b, start, now);
  const places = Math.max(current ? placesLeft(current) : 0, claiming ? placesLeft(claiming) : 0);
  const status = !current ? 'not_open' : !claiming || room(paid) === 0 ? 'closed' : places > 0 ? 'open' : 'full';
  const slotsLeft = status === 'closed' ? 0 : placesLeft(current ?? periodAt(b, start, 0));
  return {
    id: b.id,
    title: b.title,
    payUsdc: usdc(pay),
    summary: b.summary,
    proof: ['payoutWallet', ...b.proof],
    checks: b.checks,
    status,
    pendingClaims: claims.filter((c) => c.state === 'pending').length,
    slots: r.takersPerPeriod,
    slotsLeft,
    recurring: {
      periodDays: r.periodDays,
      takersPerPeriod: r.takersPerPeriod,
      maxPeriods: r.maxPeriods,
      capUsdc: usdc(BigInt(r.capMicro)),
      paidUsdc: usdc(total(b, paid)),
      minPaidHours: r.minPaidHours,
      claimGraceHours: r.claimGraceHours,
    },
    period: current && status !== 'closed' ? { number: current.period, opensAt: current.periodStart, endsAt: current.periodStart + lengthMs(b), claimBy: claimBy(current), placesLeft: slotsLeft } : null,
    claimsCountFor: claiming && status !== 'closed' ? { number: claiming.period, placesLeft: placesLeft(claiming), claimBy: claimBy(claiming) } : null,
    nextPeriodOpensAt: nextPeriodOpensAt(claims, b, start, now),
    payoutTxs: paid.flatMap((c) => (c.payoutTx ? [c.payoutTx] : [])),
    claim: `/v1/bounties/${b.id}/claims`,
  };
}
