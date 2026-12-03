// Values of the host read as the types they were declared: a decimal, a timestamp or a duration may come in a
// form of the host's, as JSON or a database gives it, and is read as one where an expression reads it

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import DecimalJs from 'decimal.js'
import { Environment, CheckError } from '../src/index.js'

// a name nothing is captured under reads 0, as a host may want
class Captured extends Map {
  has() { return true }
  get(name) { return super.get(name) ?? '0' }
}

const env = new Environment({ limits: { maxCost: 100_000 } })
  .registerType('Position', { qty: 'decimal', price: 'decimal', openedAt: 'timestamp', held: 'duration', marks: 'list<decimal>' })
  .registerVariable('position', 'Position')
  .registerVariable('positions', 'list<Position>')
  .registerVariable('captured', 'map<string, decimal>')
  .registerVariable('clock', 'timestamp')
  .registerVariable('start', 'timestamp')
  .registerVariable('limit', 'decimal')
  .registerVariable('ladder', 'list<list<decimal>>')
  .registerFunction('fee(decimal): decimal', d => (Number(d) * 0.001).toFixed(3))

const activation = {
  position: { qty: '3', price: '0.1', openedAt: '1751378410000000001', held: '1.5s', marks: ['1.10', '2', '0.333'] },
  positions: [{ qty: '50', price: '100', openedAt: '2025-07-01T13:00:00Z', held: '90000000000', marks: [] }],
  captured: new Captured([['qty', '50']]),
  clock: '1751378460000000000',
  start: new Date(1751378400000),
  limit: 100n,
  ladder: [['1', '2'], ['3']],
}
const run = (src, extra = {}) => env.run(src, { ...activation, ...extra })

describe('declared values: decimals', () => {
  it('reads a field, a variable and a map\'s value from their strings', () => {
    assert.equal(run('position.qty * position.price'), '0.3')
    assert.equal(run('position.qty * position.price == 0.3'), true)
    assert.equal(run('captured.qty / 2'), '25')
    assert.equal(run('captured["qty"] + 1'), '51')
    assert.equal(run('positions[0].qty <= captured.qty / 2'), false)
  })
  it('takes a bigint or a number as well', () => {
    assert.equal(run('limit + 0.5'), 100.5)
    assert.equal(run('limit * 2'), '200')
    assert.equal(run('limit', { limit: 0.25 }), '0.25')
  })
  it('keeps what a Map subclass gives for a name it does not hold', () => {
    assert.equal(run('captured.missing'), '0')
    assert.equal(run('captured.missing + 1'), '1')
  })
  it('reads a map\'s values as a loop takes them', () => {
    assert.equal(run('captured.all(k, v, v > 0)'), true)
    assert.deepEqual(run('captured.transformMap(k, v, v * 2)'), new Map([['qty', '100']]))
  })
  it('reads a list of them whole, however deep', () => {
    assert.deepEqual(run('position.marks.sort()'), ['0.333', '1.1', '2'])
    assert.equal(run('math.greatest(position.marks)'), '2')
    assert.equal(run('decimal("1.1") in position.marks'), true)
    assert.deepEqual(run('ladder.map(l, l.map(d, d * 2))'), [['2', '4'], ['6']])
  })
  it('reads one through an optional', () => {
    assert.equal(run('position.?qty.orValue(decimal("0")) + 1'), '4')
    assert.equal(run('captured.?qty.value() + 1'), '51')
  })
  it('gives a custom function its string and reads the one it returns', () => {
    assert.equal(run('fee(captured.qty * 1000) + 1'), '51')
  })
  it('refuses what is no decimal where it is read', () => {
    assert.throws(() => run('position.qty + 1', { position: { ...activation.position, qty: 'many' } }), /not a decimal/)
    assert.throws(() => run('position.qty + 1', { position: { ...activation.position, qty: true } }), /a decimal is a string/)
    assert.throws(() => run('position.marks.size() > 0 && position.marks[0] > 0', { position: { ...activation.position, marks: ['1', 'x'] } }), /not a decimal/)
  })
  it('charges the string it reads', () => {
    const tight = new Environment({ limits: { maxCost: 1000 } }).registerVariable('d', 'decimal')
    assert.throws(() => tight.run('d > 0', { d: '1'.repeat(5000) }), /cost limit/)
  })
})

describe('declared values: timestamps and durations', () => {
  it('reads nanoseconds since the epoch, a Date and an RFC 3339 string', () => {
    assert.equal(run('string(position.openedAt)'), '2025-07-01T14:00:10.000000001Z')
    assert.equal(run('string(clock - start)'), '60s')
    assert.equal(run('positions[0].openedAt < position.openedAt'), true)
    assert.equal(run('clock', { clock: 1751378460000000000n }).ms, 1751378460000)
  })
  it('reads a duration string and nanoseconds', () => {
    assert.equal(run('position.held.getMilliseconds()'), 500n)
    assert.equal(run('string(positions[0].held)'), '90s')
    assert.equal(run('position.held == duration("1500ms")', { position: { ...activation.position, held: 1500000000n } }), true)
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
    assert.throws(() => run('position.held > duration("1s")', { position: { ...activation.position, held: 'long' } }), /cannot parse/)
  })
})

describe('declared values: objects of a decimal library', () => {
  const money = new Environment().registerVariable('cash', 'decimal').registerVariable('fees', 'list<decimal>')
  it('reads a decimal.js Decimal, or any object whose toString writes a decimal', () => {
    assert.equal(money.run('cash * 2', { cash: new DecimalJs('5000.125') }), '10000.25')
    class Money { constructor(v) { this.v = v } toString() { return this.v } }
    assert.equal(money.run('cash + 1', { cash: new Money('0.5') }), '1.5')
    assert.deepEqual(money.run('fees.map(f, f * 2)', { fees: [new DecimalJs('0.1'), '0.2', 3n] }), ['0.2', '0.4', '6'])
  })
  it('refuses a plain object, a Date or a list as one', () => {
    assert.throws(() => money.run('cash > 0', { cash: { value: '1' } }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('cash > 0', { cash: new Date(0) }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('cash > 0', { cash: ['1'] }), /a decimal is a string of its digits/)
    assert.throws(() => money.run('cash > 0', { cash: new DecimalJs(NaN) }), /not a decimal/)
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
    assert.throws(() => env.check('position == positions[0]'), CheckError)
    assert.throws(() => env.check('position in positions'), /cannot compare Position whole/)
    assert.throws(() => env.check('captured == {"qty": decimal("50")}'), /cannot compare map<string, decimal> whole/)
  })
  it('refuses one the host gave however the expression passed it on', () => {
    assert.throws(() => env.check('[position] == positions'), /cannot compare list<Position> whole/)
    assert.throws(() => env.check('cel.bind(p, position, p == positions[0])'), /cannot compare Position whole/)
    assert.throws(() => env.check('positions.exists(p, p == position)'), /cannot compare Position whole/)
    assert.throws(() => env.check('{"a": position} == {"a": position}'), /cannot compare map<string, Position> whole/)
  })
  it('compares what they hold one by one, and a list of decimals whole', () => {
    assert.equal(run('position.qty == positions[0].qty'), false)
    assert.equal(run('position.marks == [decimal("1.1"), decimal("2"), decimal("0.333")]'), true)
    assert.equal(run('"qty" in captured'), true)
  })
  it('compares one with null or optional.none(), which hold nothing to compare', () => {
    assert.equal(run('position != null'), true)
    assert.equal(run('positions.exists(p, p == null)'), false)
    assert.equal(run('null in positions'), false)
    assert.equal(run('positions[?5] == optional.none()'), true)
    assert.equal(run('optional.none() != positions[?0]'), true)
  })
  it('compares whole what the expression made itself', () => {
    assert.equal(run('{"a": duration("1s")} == {"a": duration("1000ms")}'), true)
    assert.equal(run('[{"a": decimal("1")}] == [{"a": decimal("1.0")}]'), true)
    assert.equal(run('{"x": {"a": duration("1s")}}["x"] == {"a": duration("1s")}'), true)
    assert.equal(run('{"a": timestamp("2025-07-01T00:00:00Z")} in [{"a": timestamp("2025-07-01T00:00:00.000Z")}]'), true)
  })
})
