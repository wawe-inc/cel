// Values of the host read as the types they were declared: a decimal, a timestamp or a duration may come in a
// form of the host's, as JSON or a database gives it, and is read as one where an expression reads it

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import DecimalJs from 'decimal.js'
import { Environment, CheckError } from '../src/index.js'

// a counter never set reads 0, as a host may want
class Counters extends Map {
  has() { return true }
  get(name) { return super.get(name) ?? '0' }
}

const env = new Environment({ limits: { maxCost: 100_000 } })
  .registerType('Stock', { qty: 'decimal', price: 'decimal', receivedAt: 'timestamp', shelfLife: 'duration', discounts: 'list<decimal>' })
  .registerVariable('stock', 'Stock')
  .registerVariable('stocks', 'list<Stock>')
  .registerVariable('counters', 'map<string, decimal>')
  .registerVariable('clock', 'timestamp')
  .registerVariable('start', 'timestamp')
  .registerVariable('limit', 'decimal')
  .registerVariable('grid', 'list<list<decimal>>')
  .registerFunction('fee(decimal): decimal', d => (Number(d) * 0.001).toFixed(3))

const activation = {
  stock: { qty: '3', price: '0.1', receivedAt: '1751378410000000001', shelfLife: '1.5s', discounts: ['1.10', '2', '0.333'] },
  stocks: [{ qty: '50', price: '100', receivedAt: '2025-07-01T13:00:00Z', shelfLife: '90000000000', discounts: [] }],
  counters: new Counters([['qty', '50']]),
  clock: '1751378460000000000',
  start: new Date(1751378400000),
  limit: 100n,
  grid: [['1', '2'], ['3']],
}
const run = (src, extra = {}) => env.run(src, { ...activation, ...extra })

describe('declared values: decimals', () => {
  it('reads a field, a variable and a map\'s value from their strings', () => {
    assert.equal(run('stock.qty * stock.price'), '0.3')
    assert.equal(run('stock.qty * stock.price == 0.3'), true)
    assert.equal(run('counters.qty / 2'), '25')
    assert.equal(run('counters["qty"] + 1'), '51')
    assert.equal(run('stocks[0].qty <= counters.qty / 2'), false)
  })
  it('takes a bigint or a number as well', () => {
    assert.equal(run('limit + 0.5'), '100.5')
    assert.equal(run('limit * 2'), '200')
    assert.equal(run('limit', { limit: 0.25 }), '0.25')
  })
  it('keeps what a Map subclass gives for a name it does not hold', () => {
    assert.equal(run('counters.missing'), '0')
    assert.equal(run('counters.missing + 1'), '1')
  })
  it('reads a map\'s values as a loop takes them', () => {
    assert.equal(run('counters.all(k, v, v > 0)'), true)
    assert.deepEqual(run('counters.transformMap(k, v, v * 2)'), new Map([['qty', '100']]))
  })
  it('reads a list of them whole, however deep', () => {
    assert.deepEqual(run('stock.discounts.sort()'), ['0.333', '1.1', '2'])
    assert.equal(run('math.greatest(stock.discounts)'), '2')
    assert.equal(run('decimal("1.1") in stock.discounts'), true)
    assert.deepEqual(run('grid.map(l, l.map(d, d * 2))'), [['2', '4'], ['6']])
  })
  it('reads one through an optional', () => {
    assert.equal(run('stock.?qty.orValue(decimal("0")) + 1'), '4')
    assert.equal(run('counters.?qty.value() + 1'), '51')
  })
  it('gives a custom function its string and reads the one it returns', () => {
    assert.equal(run('fee(counters.qty * 1000) + 1'), '51')
  })
  it('refuses what is no decimal where it is read', () => {
    assert.throws(() => run('stock.qty + 1', { stock: { ...activation.stock, qty: 'many' } }), /not a decimal/)
    assert.throws(() => run('stock.qty + 1', { stock: { ...activation.stock, qty: true } }), /a decimal is a string/)
    assert.throws(() => run('stock.discounts.size() > 0 && stock.discounts[0] > 0', { stock: { ...activation.stock, discounts: ['1', 'x'] } }), /not a decimal/)
  })
  it('charges the string it reads', () => {
    const tight = new Environment({ limits: { maxCost: 1000 } }).registerVariable('d', 'decimal')
    assert.throws(() => tight.run('d > 0', { d: '1'.repeat(5000) }), /cost limit/)
  })
})

describe('declared values: timestamps and durations', () => {
  it('reads nanoseconds since the epoch, a Date and an RFC 3339 string', () => {
    assert.equal(run('string(stock.receivedAt)'), '2025-07-01T14:00:10.000000001Z')
    assert.equal(run('string(clock - start)'), '60s')
    assert.equal(run('stocks[0].receivedAt < stock.receivedAt'), true)
    assert.equal(run('clock', { clock: 1751378460000000000n }).ms, 1751378460000)
  })
  it('reads a duration string and nanoseconds', () => {
    assert.equal(run('stock.shelfLife.getMilliseconds()'), 500n)
    assert.equal(run('string(stocks[0].shelfLife)'), '90s')
    assert.equal(run('stock.shelfLife == duration("1500ms")', { stock: { ...activation.stock, shelfLife: 1500000000n } }), true)
  })
  it('takes the VM\'s own forms as they are', () => {
    assert.equal(run('string(clock)', { clock: { __celTimestamp: true, ms: 0, ns: 5 } }), '1970-01-01T00:00:00.000000005Z')
    assert.equal(run('string(clock)', { clock: { __celTimestamp: true, ms: 0 } }), '1970-01-01T00:00:00Z')
  })
  it('refuses what is none, or out of range', () => {
    assert.throws(() => run('clock > start', { clock: 'tomorrow' }), /not a timestamp/)
    assert.throws(() => run('clock > start', { clock: new Date(NaN) }), /timestamp overflow/)
    assert.throws(() => run('clock > start', { clock: '999999999999999999999999' }), /timestamp overflow/)
    assert.throws(() => run('clock > start', { clock: { __celTimestamp: true, ms: 0, ns: 1000000 } }), /a timestamp is/)
    assert.throws(() => run('stock.shelfLife > duration("1s")', { stock: { ...activation.stock, shelfLife: 'long' } }), /cannot parse/)
  })
})

describe('declared values: null', () => {
  const stats = new Environment()
    .registerType('Stats', { ratio: 'decimal', visits: 'int', note: 'string', at: 'timestamp', sub: 'Stats' })
    .registerVariable('s', 'Stats').registerVariable('m', 'map<string, int>')
  const given = { s: { ratio: null, visits: null, note: null, at: null, sub: null }, m: { a: null } }
  it('leaves a field of a type null is no value of unset where the host gives it as null, as one it leaves out', () => {
    for (const activation of [given, { s: {}, m: {} }]) {
      assert.equal(stats.run('has(s.ratio) || has(s.visits) || has(s.note) || has(s.at)', activation), false)
      assert.equal(stats.run('s.?ratio.orValue(decimal("0")) == 0 && s.?note.orValue("none") == "none"', activation), true)
    }
    assert.equal(stats.run('has(s.ratio) && s.ratio > 0.4', { s: { ratio: '0.5' } }), true)
  })
  it('leaves a field of an object type that the host gives as null unset as well, which compares with null', () => {
    assert.equal(stats.run('!has(s.sub) && s.sub == null', given), true)
  })
  it('keeps null a value of a map, whose has() tells whether it holds the key, as cel-spec has it', () => {
    assert.equal(stats.run('has(m.a)', given), true)
  })
  it('takes a field declared T? as null, which compares with null, and fails arithmetic on it', () => {
    const nullable = new Environment().registerType('Stats', { ratio: 'decimal?', at: 'timestamp?', n: 'int?', marks: 'list<decimal?>' }).registerVariable('s', 'Stats')
    const s = { ratio: null, at: null, n: null, marks: ['1', null] }
    assert.equal(nullable.check('s.ratio'), 'decimal?')
    assert.equal(nullable.run('s.ratio == null && s.at == null && s.n == null && !has(s.ratio)', { s }), true)
    assert.equal(nullable.run('s.ratio != null && s.ratio > 0.5', { s }), false)
    assert.equal(nullable.run('s.ratio != null && s.ratio > 0.5', { s: { ...s, ratio: '0.75' } }), true)
    assert.deepEqual(nullable.run('s.marks', { s }), ['1', null])
    assert.throws(() => nullable.run('s.ratio > 0.5', { s }), /no such overload/)
    assert.throws(() => nullable.run('s.ratio * 2', { s }), /no such overload/)
  })
  it('points a comparison with null to has(), and a read of null to has() as well', () => {
    assert.throws(() => stats.check('s.ratio == null'), /decimal == null_type: has\(s\.ratio\) tells whether the host gave it, or a field declared with a \? \(as decimal\?\) compares with null/)
    assert.throws(() => stats.run('s.ratio > 1', given), /the host gave null where a decimal was declared, which has\(\) tells/)
  })
})

describe('declared values: objects of a decimal library', () => {
  const money = new Environment().registerVariable('spent', 'decimal').registerVariable('fees', 'list<decimal>')
  it('reads a decimal.js Decimal, or any object whose toString writes a decimal', () => {
    assert.equal(money.run('spent * 2', { spent: new DecimalJs('5000.125') }), '10000.25')
    class Money { constructor(v) { this.v = v } toString() { return this.v } }
    assert.equal(money.run('spent + 1', { spent: new Money('0.5') }), '1.5')
    assert.deepEqual(money.run('fees.map(f, f * 2)', { fees: [new DecimalJs('0.1'), '0.2', 3n] }), ['0.2', '0.4', '6'])
  })
  it('refuses a plain object, a Date or a list as one', () => {
    assert.throws(() => money.run('spent > 0', { spent: { value: '1' } }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('spent > 0', { spent: new Date(0) }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('spent > 0', { spent: ['1'] }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('spent > 0', { spent: new DecimalJs(NaN) }), /not a decimal/)
  })
})

describe('declared values: what they cost', () => {
  it('charges the strings of a list it reads whole', () => {
    const tight = new Environment({ limits: { maxCost: 100_000 } }).registerVariable('ds', 'list<decimal>')
    const long = '1.' + '0'.repeat(2_000_000)
    const t = performance.now()
    assert.throws(() => tight.run('ds.size() == 10', { ds: Array(10).fill(long) }), /cost limit/)
    assert.ok(performance.now() - t < 1000)
  })
  it('charges what a custom function is given, where a decimal made converts it', () => {
    const tight = new Environment({ limits: { maxCost: 1_000_000 } }).registerFunction('count(list<A>): int', l => BigInt(l.length))
    const t = performance.now()
    assert.throws(() => tight.run('cel.bind(b, [lists.range(100000), lists.range(100000)], decimal("1") > decimal("0") && lists.range(10000).all(i, count(b) > 0))'), /cost limit/)
    assert.ok(performance.now() - t < 2000)
    assert.equal(tight.run('cel.bind(b, [lists.range(1000)], decimal("1") > decimal("0") && lists.range(100).all(i, count(b) > 0))'), true)
  })
  it('leaves what an evaluation a custom function runs spends to that evaluation', () => {
    const inner = new Environment().registerVariable('l', 'list<string>')
    const words = Array(20).fill('x'.repeat(100))
    const tight = new Environment({ limits: { maxCost: 500 } }).registerFunction('spend(int): int', () => BigInt(inner.run('l.join(",")', { l: words }).length))
    assert.equal(tight.run('[1, 2, 3].all(i, spend(i) > 0)'), true)
    assert.equal(tight.run('decimal("1") > decimal("0") && [1, 2, 3].all(i, spend(i) > 0)'), true)
  })
  it('converts a list once in an evaluation, however often it is read', () => {
    const tight = new Environment({ limits: { maxCost: 100_000 } }).registerVariable('ds', 'list<decimal>')
    assert.equal(tight.run('cel.bind(m, {"a": lists.range(1000).map(i, decimal(i))}, lists.range(1000).all(j, m.a[j] >= 0))'), true)
    assert.equal(tight.run('lists.range(1000).all(j, ds[j % 3] >= 0)', { ds: ['1', '2', '3'] }), true)
  })
})

describe('declared values: compared whole', () => {
  it('refuses to compare a map or an object that holds them whole, whose spellings the host chose', () => {
    assert.throws(() => env.check('stock == stocks[0]'), CheckError)
    assert.throws(() => env.check('stock in stocks'), /cannot compare Stock whole/)
    assert.throws(() => env.check('counters == {"qty": decimal("50")}'), /cannot compare map<string, decimal> whole/)
  })
  it('refuses one the host gave however the expression passed it on', () => {
    assert.throws(() => env.check('[stock] == stocks'), /cannot compare list<Stock> whole/)
    assert.throws(() => env.check('cel.bind(p, stock, p == stocks[0])'), /cannot compare Stock whole/)
    assert.throws(() => env.check('stocks.exists(p, p == stock)'), /cannot compare Stock whole/)
    assert.throws(() => env.check('{"a": stock} == {"a": stock}'), /cannot compare map<string, Stock> whole/)
  })
  it('compares what they hold one by one, and a list of decimals whole', () => {
    assert.equal(run('stock.qty == stocks[0].qty'), false)
    assert.equal(run('stock.discounts == [decimal("1.1"), decimal("2"), decimal("0.333")]'), true)
    assert.equal(run('"qty" in counters'), true)
  })
  it('compares one with null or optional.none(), which hold nothing to compare', () => {
    assert.equal(run('stock != null'), true)
    assert.equal(run('stocks.exists(p, p == null)'), false)
    assert.equal(run('null in stocks'), false)
    assert.equal(run('stocks[?5] == optional.none()'), true)
    assert.equal(run('optional.none() != stocks[?0]'), true)
  })
  it('compares whole what the expression made itself', () => {
    assert.equal(run('{"a": duration("1s")} == {"a": duration("1000ms")}'), true)
    assert.equal(run('[{"a": decimal("1")}] == [{"a": decimal("1.0")}]'), true)
    assert.equal(run('{"x": {"a": duration("1s")}}["x"] == {"a": duration("1s")}'), true)
    assert.equal(run('{"a": timestamp("2025-07-01T00:00:00Z")} in [{"a": timestamp("2025-07-01T00:00:00.000Z")}]'), true)
  })
})
