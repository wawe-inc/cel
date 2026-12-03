import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { run, Environment, Budget } from '../src/index.js'

const orders = [{ id: 'a', qty: 1.0 }, { id: 'b', qty: 5.0 }]

describe('nested comprehensions keep their variables apart', () => {
  it('an outer variable read inside an inner loop', () => {
    assert.deepEqual(run('[1, 2].map(x, [10, 20].map(y, x + y))'), [[11n, 21n], [12n, 22n]])
    assert.deepEqual(run('orders.map(o, orders.map(p, p.id + o.id))', { orders }), [['aa', 'ba'], ['ab', 'bb']])
  })

  it('an outer variable read after an inner loop', () => {
    assert.equal(run('[1, 2].exists(x, [3].exists(y, y == 3) && x == 2)'), true)
    assert.deepEqual(run('[1, 2].map(x, [10].exists(y, true) ? x : 0)'), [1n, 2n])
    assert.equal(run('orders.all(o, orders.exists(p, p.id == "a") && o.id == "b")', { orders }), false)
  })

  it('an inner loop in a filter', () => {
    assert.deepEqual(run('orders.filter(o, orders.exists(p, p.qty > o.qty)).map(o, o.id)', { orders }), ['a'])
  })

  it('an inner loop over the outer element', () => {
    assert.deepEqual(run('[[1, 2], [3]].map(l, l.map(x, x * 2))'), [[2n, 4n], [6n]])
  })

  it('a shadowed name reads the innermost binding', () => {
    assert.deepEqual(run('[1, 2].map(x, [10].map(x, x))'), [[10n], [10n]])
  })

  it('the range of a loop reads the enclosing scope, not its own variable', () => {
    assert.equal(run('x.all(x, x > 0)', { x: [1n, 2n] }), true)
  })

  it('a loop in the range of another', () => {
    assert.deepEqual(run('[1, 2].map(x, x * 2).filter(y, y > 2)'), [4n])
  })
})

describe('cel.bind', () => {
  it('binds nested names', () => {
    assert.equal(run('cel.bind(a, 1, cel.bind(b, 2, a + b))'), 3n)
  })

  it('binds inside a loop, once an element', () => {
    assert.deepEqual(run('[1, 2].map(x, cel.bind(y, x * 10, y + x))'), [11n, 22n])
  })

  it('shadows a variable of the activation', () => {
    assert.equal(run('cel.bind(x, 0, x == 0)', { x: 1n }), true)
  })

  it('reads an outer bound name from its initial value', () => {
    assert.equal(run('cel.bind(a, 2, cel.bind(b, a * 3, b + a))'), 8n)
  })
})

describe('three-argument map', () => {
  it('maps only the elements its condition holds for', () => {
    assert.deepEqual(run('[1, 2, 3].map(x, x > 1, x * 10)'), [20n, 30n])
  })
})

describe('macro accumulators', () => {
  it('no expression reads a loop\'s accumulator', () => {
    assert.throws(() => run('[1].exists(x, __result__)'), /no such variable: '__result__'/)
    assert.equal(run('[1].exists(x, __result__)', { __result__: true }), true)
  })
})

describe('a range that cannot be iterated', () => {
  it('is the result, as an error', () => {
    assert.throws(() => run('x.all(e, true)', { x: 1n }), /cannot iterate over int/)
    assert.throws(() => run('(1 / 0).exists(e, true)'), /division by zero/)
  })

  it('leaves an enclosing loop intact', () => {
    assert.equal(run('[1, 2].exists(x, x == 2 || x.all(e, true))'), true)
  })
})

describe('typed comprehensions', () => {
  it('give the loop variable the element type', () => {
    const env = new Environment().registerVariable('m', 'map<string, double>').registerVariable('l', 'list<int>')
    assert.equal(env.check('m.map(k, k)'), 'list<string>')
    assert.equal(env.check('l.map(x, double(x) / 2.0)'), 'list<double>')
    assert.equal(env.check('l.map(x, l.map(y, x + y))'), 'list<list<int>>')
  })
})

describe('reduce', () => {
  const env = new Environment().registerType('Trade', { id: 'string', pnl: 'double' })
    .registerVariable('trades', 'list<Trade>').registerVariable('pnl', 'list<double>')
  const trades = [5, -1, -2, 3, -1, -1, -1, 2].map((p, i) => ({ id: `t${i}`, pnl: p }))

  it('folds a list from its initial value, or gives that value for an empty one', () => {
    assert.equal(run('[1, 2, 3].reduce(a, x, 0, a + x)'), 6n)
    assert.equal(run('[].reduce(a, x, 7, a + x)'), 7n)
    assert.equal(run('{"a": 1, "b": 2}.reduce(a, k, "", a + k)'), 'ab')
    assert.deepEqual(run('[1, 2].reduce(a, x, [], a + [x * 10])'), [10n, 20n])
  })

  it('keeps state across a list: a losing streak, a drawdown', () => {
    const streak = 'trades.reduce(s, t, [0, 0], t.pnl < 0.0 ? [s[0] + 1, math.greatest(s[1], s[0] + 1)] : [0, s[1]])[1]'
    assert.equal(env.check(streak), 'int')
    assert.equal(env.run(streak, { trades }), 3n)
    const drawdown = 'pnl.reduce(s, x, {"eq": 0.0, "peak": 0.0, "dd": 0.0}, cel.bind(eq, s.eq + x, cel.bind(peak, math.greatest(s.peak, eq), {"eq": eq, "peak": peak, "dd": math.greatest(s.dd, peak - eq)}))).dd'
    assert.equal(env.run(drawdown, { pnl: [5, -1, -2, 3, -4, 1] }), 4)
  })

  it('holds its step to the initial value\'s type, and its variables to names that differ', () => {
    assert.throws(() => env.check('pnl.reduce(a, x, 0, 1.5)'), /the step of 'reduce' must be of its initial value's type, int, got double/)
    assert.throws(() => env.check('pnl.reduce(a, a, 0.0, a)'), /must differ/)
    assert.throws(() => env.check('pnl.reduce(a, x, 0.0)'), /takes 4 arguments/)
    assert.throws(() => new Environment({ library: { exclude: ['reduce'] } }).check('[1].reduce(a, x, 0, a + x)'), /not available/)
  })

  it('is dyn where its step is, and leaves a custom reduce of other arguments its own', () => {
    assert.equal(env.check('[1].reduce(s, k, 0, dyn("x"))'), 'dyn')
    assert.equal(run('[1].reduce(s, k, 0, dyn("x"))'), 'x')
    const custom = new Environment().registerFunction('list<int>.reduce(int): int', (l, n) => n + 3n).registerFunction('fin.reduce(int): int', (n) => n + 4n)
    assert.equal(custom.run('[1].reduce(2)'), 5n)
    assert.equal(custom.run('fin.reduce(2)'), 6n)
    assert.equal(custom.run('[1, 2].reduce(a, x, 0, a + x)'), 3n)
  })

  it('is estimated as bounded where its accumulator keeps its size, and unbounded where it grows', () => {
    const sizes = { trades: 8, pnl: 8 }
    assert.deepEqual(env.estimateCost('trades.reduce(a, t, "", a + t.id)', { sizes }).unbounded, ['the accumulator a of reduce at 1:8'])
    const streak = 'trades.reduce(s, t, [0, 0], t.pnl < 0.0 ? [s[0] + 1, math.greatest(s[1], s[0] + 1)] : [0, s[1]])[1]'
    const { max } = env.estimateCost(streak, { sizes })
    const budget = new Budget()
    env.run(streak, { trades }, { budget })
    assert.ok(Number.isFinite(max) && max >= budget.spent)
    // a result read whole may have grown however the step built it
    const nested = new Environment().registerVariable('xs', 'list<int>')
    assert.deepEqual(nested.estimateCost('cel.bind(r, xs.reduce(s, x, dyn([1]), [s, s]), r == r)', { sizes: { xs: 30 } }).unbounded, ['the accumulator s of reduce at 1:16'])
    assert.deepEqual(nested.estimateCost('xs.reduce(s, x, [0, 0], [s[0] + x, s[1] + 1]) == [1, 2]', { sizes: { xs: 30 } }).unbounded, ['the accumulator s of reduce at 1:4'])
    assert.ok(Number.isFinite(nested.estimateCost('xs.reduce(s, x, [0, 0], [s[0] + x, s[1] + 1])[1] > 2', { sizes: { xs: 30 } }).max))
  })
})
