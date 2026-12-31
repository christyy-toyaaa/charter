import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import { coreRunsHere } from './test-core.js';
import { MAX_RANGES, rangeAnswerText, rangeFields, rangeVerdict, type RangeQuestion } from './tick-range-rule.js';
import { TickRanges } from './tick-ranges.js';

const TOP = (1n << 64n) - 1n;
const q = (o: Partial<RangeQuestion>): RangeQuestion => ({ price: 5000n, elsewhere: 0n, floor: 50_000n, voucher: 55_000n, late: 0n, mine: [], ...o });

test('the first voucher of a tick takes its price', () => {
  assert.deepEqual(rangeVerdict(q({})), { take: 5000n });
  assert.equal(rangeAnswerText(rangeVerdict(q({}))), 'take 5000');
});

test('a second full price for the same tick is refused', () => {
  assert.deepEqual(rangeVerdict(q({ mine: [[50_000n, 55_000n]], floor: 60_000n, voucher: 65_000n })), { no: 'price' });
  assert.equal(rangeAnswerText({ no: 'price' }), 'no price');
});

test('a re-sign over the same part owns the same part', () => {
  assert.deepEqual(rangeVerdict(q({ mine: [[50_000n, 55_000n]], floor: 50_000n, voucher: 55_000n })), { take: 5000n });
  // A voucher under the part the tick owns adds nothing to it.
  assert.deepEqual(rangeVerdict(q({ mine: [[50_000n, 55_000n]], floor: 45_000n, voucher: 50_000n })), { no: 'price' });
  assert.deepEqual(rangeVerdict(q({ mine: [[50_000n, 55_000n]], floor: 60_000n, voucher: 60_000n })), { take: 5000n });
});

test('a tick paid on another channel gets nothing more here', () => {
  assert.deepEqual(rangeVerdict(q({ elsewhere: 5000n })), { no: 'price' });
  assert.deepEqual(rangeVerdict(q({ elsewhere: 5000n, floor: 0n, voucher: 1n })), { no: 'price' });
  assert.deepEqual(rangeVerdict(q({ elsewhere: 5000n, voucher: 50_000n })), { take: 0n }, 'nothing new is no new part');
});

test('a late tick, nine ranges and ranges out of order are refused by name', () => {
  assert.deepEqual(rangeVerdict(q({ late: 1n })), { no: 'late' });
  const nine = Array.from({ length: MAX_RANGES + 1 }, (_, i) => [BigInt(i * 10), BigInt(i * 10 + 1)] as const);
  assert.deepEqual(rangeVerdict(q({ mine: nine })), { no: 'many' });
  assert.deepEqual(rangeVerdict(q({ price: 10_000n, mine: nine.slice(0, MAX_RANGES) })), { take: 5000n + 8n });
  assert.deepEqual(rangeVerdict(q({ mine: [[5n, 5n]] })), { no: 'order' });
  // A part starting before 0 is out of order too (core's in_order starts last at 0):
  // it must not count phantom size toward the tick, nor reach a core line as -100.
  assert.deepEqual(rangeVerdict(q({ price: 10_000n, floor: 0n, voucher: 0n, mine: [[-100n, 0n]] })), { no: 'order' });
  assert.deepEqual(rangeVerdict(q({ mine: [[20n, 30n], [5n, 10n]] })), { no: 'order' });
  assert.deepEqual(rangeVerdict(q({ mine: [[5n, 10n], [9n, 30n]] })), { no: 'order' });
  assert.deepEqual(rangeVerdict(q({ price: 10_000n, mine: [[5n, 10n], [10n, 30n]] })), { take: 5025n }, 'touching is in order');
});

test('numbers at the top of 64 bits: no too_big, never a wrapped sum', () => {
  assert.deepEqual(rangeVerdict(q({ price: TOP, elsewhere: TOP, floor: 0n, voucher: TOP })), { no: 'too_big' });
  assert.deepEqual(rangeVerdict(q({ price: TOP, elsewhere: 0n, floor: 0n, voucher: TOP })), { take: TOP });
  assert.deepEqual(rangeVerdict(q({ price: TOP, elsewhere: 1n, floor: 0n, voucher: TOP })), { no: 'too_big' });
});

/** The decision of TickRanges before it was a function, kept here word for word as a second opinion. */
function before(q: RangeQuestion): boolean {
  if (q.late) return false;
  const without = (rs: Array<[bigint, bigint]>, from: bigint, to: bigint) =>
    rs.flatMap(([a, b]): Array<[bigint, bigint]> => [...(a < from ? [[a, b < from ? b : from] as [bigint, bigint]] : []), ...(b > to ? [[a > to ? a : to, b] as [bigint, bigint]] : [])]);
  const mine = q.mine.map(([a, b]) => [a, b] as [bigint, bigint]);
  const next = q.voucher > q.floor ? [...without(mine, q.floor, q.voucher), [q.floor, q.voucher] as [bigint, bigint]] : mine;
  return q.elsewhere + next.reduce((s, [a, b]) => s + b - a, 0n) <= q.price;
}

/** A book on disk that holds exactly these numbers for channel `ch`, lease `a`, tick 1. */
function bookOf(question: RangeQuestion, file: string): void {
  const all: Record<string, { charged: string; leases: Record<string, { index: number; ranges: [string, string][] }> }> = {
    ch: { charged: String(question.floor), leases: { a: { index: 1, ranges: question.mine.map(([x, y]) => [String(x), String(y)]) } } },
  };
  if (question.elsewhere > 0n) all.other = { charged: '0', leases: { a: { index: 1, ranges: [['0', String(question.elsewhere)]] } } };
  if (question.late) all.later = { charged: '0', leases: { a: { index: 2, ranges: [] } } };
  writeFileSync(file, JSON.stringify(all));
}

// The book keeps a tick's parts in any order (they were appended), and TickRanges sorts them before it asks. Strict
// (CHARTER_CORE_RANGES=on) it decides by rangeVerdict; otherwise exactly as before the rule existed, many parts and all.
test('not strict: a late tick over a file with an unreadable part is refused as before kind 2 existed, not thrown', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ranges-')), 'ticks.json');
  const v = { price: 5000n, charged: 50_000n, unanswered: 0n, voucher: 55_000n };
  // The channel's own entry comes first and says a later tick is on record; what is unreadable is behind it.
  const book = JSON.stringify({ ch: { charged: 'x', leases: { a: { index: 3, ranges: [['0', '1']] } } }, other: { charged: '0', leases: { a: { index: 2, ranges: [['zero', '1']] } } } });
  writeFileSync(file, book);
  const off = new TickRanges(file);
  assert.equal(off.may('ch', { lease: 'a', index: 2 }, v), false);
  assert.equal(off.take('ch', { lease: 'a', index: 2 }, v), false);
  assert.equal(off.check('ch', { lease: 'a', index: 2 }, v).question, undefined, 'no question can be built, so none is asked');
  assert.equal(readFileSync(file, 'utf8'), book);
  // Not late: unreadable as before.
  assert.throws(() => off.may('ch', { lease: 'a', index: 3 }, v));
  // In charge the door's own records decide nothing they cannot say.
  assert.throws(() => new TickRanges(file, { strict: true }).may('ch', { lease: 'a', index: 2 }, v));
});

test('100,000 random questions: TickRanges.may on a book of the same numbers answers as rangeVerdict when strict, and as before when not', () => {
  let s = 7;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n][below(40)] ?? BigInt(below(40));
  const dir = mkdtempSync(join(tmpdir(), 'range-rule-'));
  const counts = { take: 0, late: 0, price: 0, order: 0, many: 0, too_big: 0 };
  for (let run = 0; run < 100_000; run++) {
    const mine: Array<readonly [bigint, bigint]> = [];
    let at = BigInt(below(5));
    const n = below(12);
    for (let i = 0; i < n; i++) {
      // Mostly in order; sometimes touching, sometimes broken.
      const from = below(10) === 0 ? BigInt(below(40)) : at + BigInt(below(3));
      const to = from + BigInt(below(8)) + (below(10) === 0 ? 0n : 1n);
      mine.push([from, to]);
      at = to;
    }
    const question: RangeQuestion = { price: BigInt(below(60)), elsewhere: below(3) === 0 ? num() : 0n, floor: num(), voucher: num(), late: below(20) === 0 ? 1n : 0n, mine };
    const file = join(dir, `${run % 16}.json`);
    bookOf(question, file);
    const said = rangeVerdict({ ...question, mine: [...mine].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) });
    counts['take' in said ? 'take' : said.no]++;
    const v = { price: question.price, charged: question.floor, unanswered: 0n, voucher: question.voucher };
    const shown = JSON.stringify(question, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x));
    const may = new TickRanges(file, { strict: true }).may('ch', { lease: 'a', index: 1 }, v);
    assert.equal(may, 'take' in said, `run ${run}, strict: ${shown}`);
    assert.equal(new TickRanges(file).may('ch', { lease: 'a', index: 1 }, v), before(question), `run ${run}, not strict, against the rule as it was: ${shown}`);
    if (!('no' in said && ['many', 'order'].includes(said.no))) assert.equal(may, before(question), `run ${run}: strict, a well formed book, against the rule as it was: ${shown}`);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

/** Questions whose numbers sit where the rule turns: beside each other, beside 0 and beside 2^64, and anywhere. */
function hard(n: number, seed: number): RangeQuestion[] {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const near = (v: bigint): bigint => (rnd() % 6 === 0 ? any() : clip(v + BigInt(rnd() % 7) - 3n));
  return Array.from({ length: n }, () => {
    const price = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 20) : any();
    const floor = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    const voucher = near(floor + price);
    const mine: Array<readonly [bigint, bigint]> = [];
    let at = rnd() % 2 ? near(floor) : BigInt(rnd() % 10);
    for (let i = rnd() % 11; i > 0; i--) {
      const from = rnd() % 15 === 0 ? any() : clip(at + BigInt(rnd() % 3));
      const to = rnd() % 15 === 0 ? any() : rnd() % 3 ? near(voucher) : clip(from + BigInt(rnd() % 6));
      mine.push([from, to]);
      at = to;
    }
    return { price, elsewhere: rnd() % 3 ? 0n : rnd() % 4 ? BigInt(rnd() % 20) : any(), floor, voucher, late: rnd() % 25 === 0 ? 1n : 0n, mine };
  });
}

const ask = (input: string | Buffer): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 2 as rangeVerdict does', { skip: coreRunsHere() }, () => {
  const qs = hard(200_000, 11);
  const got = ask(qs.map((q, i) => `2 ${i} ${rangeFields(q).join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((q, i) => {
    const want = rangeAnswerText(rangeVerdict(q));
    const k = want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `2 ${i} ${want}`, rangeFields(q).join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['take', 'no price', 'no order', 'no many', 'no late', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 2 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '2 7 5000 0 50000 55000 0 1 40000 45000';
  // A part already owned, and a new one: two prices.
  assert.equal(ask(`${good}\n`), '2 7 no price\n');
  // Many parts are answered while the line is within 512 bytes.
  const many = `2 7 5000 0 50000 55000 0 24 ${Array.from({ length: 24 }, (_, i) => `${i * 2} ${i * 2 + 1}`).join(' ')}`;
  assert.equal(ask(`${many}\n`), '2 7 no many\n');
  const bad = [
    good + ' ', good + ' 1', good.replace(' 1 40000', ' 2 40000'), good.replace(' 1 40000', ' 0 40000'), good.replace(' 1 40000 45000', ' 1 40000'),
    good.replace(' 5000 ', ' 05000 '), good.replace(' 45000', ' 18446744073709551616'), '2 7 5000 0 50000 55000 0', `${many} ${'1 '.repeat(250)}1`.slice(0, 513),
  ];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});
