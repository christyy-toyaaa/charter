/**
 * Kind 2 of charter-core (core/src/rules/ranges.rt, core/specs/Ranges.antt): whether one more voucher for a tick keeps
 * that tick at one price over all of a host's channels. `TickRanges` builds the question from its file; this answers it.
 * Every number is in micro-USDC.
 */

/** The most parts of one channel's total that one tick may own. More: refused as `many`, and nothing is signed. */
export const MAX_RANGES = 8;

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

export interface RangeQuestion {
  /** The tick's agreed price. */
  price: bigint;
  /** What the tick owns in the host's other channels. */
  elsewhere: bigint;
  /** The most any voucher on this channel is signed on top of: what the record says is charged, or booked as spent. */
  floor: bigint;
  /** The voucher about to be signed. */
  voucher: bigint;
  /** 1 when a later tick of this lease is already on record in any channel. */
  late: 0n | 1n;
  /** This tick's parts of this channel so far: ascending, disjoint, each from < to, at most MAX_RANGES. Each is (from, to]. */
  mine: readonly (readonly [from: bigint, to: bigint])[];
}

/** `take`: what the tick owns in this channel once the voucher is signed. */
export type RangeAnswer = { take: bigint } | { no: 'late' | 'price' | 'order' | 'many' | 'too_big' };

/** The size of (a, b] without (from, to]: its size less that of the two's overlap, which is 0 when they have none. */
function kept(a: bigint, b: bigint, from: bigint, to: bigint): bigint {
  const [low, high] = [a > from ? a : from, b < to ? b : to];
  return b - a - (high > low ? high - low : 0n);
}

/**
 * The rule. The tick owns, in this channel, its parts without (floor, voucher], and (floor, voucher] itself when the voucher
 * is above the floor. With what it owns elsewhere, that must be at most its price.
 */
export function rangeVerdict(q: RangeQuestion): RangeAnswer {
  if (q.late !== 0n) return { no: 'late' };
  if (q.mine.length > MAX_RANGES) return { no: 'many' };
  let last = 0n;
  let owned = q.voucher > q.floor ? q.voucher - q.floor : 0n;
  for (const [a, b] of q.mine) {
    if (a >= b || a < last) return { no: 'order' };
    last = b;
    owned += kept(a, b, q.floor, q.voucher);
  }
  if ([q.price, q.elsewhere, q.floor, q.voucher, last].some((n) => n < 0n || n > TOP) || q.elsewhere + owned > TOP) return { no: 'too_big' };
  return q.elsewhere + owned > q.price ? { no: 'price' } : { take: owned };
}

/** The answer as charter-core writes it, after its kind and id: `take 5000`, `no price`. */
export const rangeAnswerText = (a: RangeAnswer): string => ('take' in a ? `take ${a.take}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<price> <elsewhere> <floor> <voucher> <late> <n> <from1> <to1> ...`. */
export const rangeFields = (q: RangeQuestion): bigint[] => [q.price, q.elsewhere, q.floor, q.voucher, q.late, BigInt(q.mine.length), ...q.mine.flat()];
