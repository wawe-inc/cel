import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Budget, Environment, EnvironmentError, EvaluationError } from '../src/index.js'

const orders = Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, qty: i * 1.0 }))

function limited(maxCost) {
  return new Environment({ limits: { maxCost } })
    .registerVariable('orders', 'list<dyn>')
    .registerVariable('s', 'string')
}

function exceeds(env, src, activation = { orders, s: 'x' }) {
  assert.throws(() => env.run(src, activation), (e) => e instanceof EvaluationError && /cost limit exceeded/.test(e.message), src)
}

describe('maxCost', () => {
  const env = limited(1_000_000)

  it('stops nested loops before they run away', () => {
    let nested = 'true'
    for (let i = 0; i < 12; i++) nested = `[1, 2, 3, 4, 5, 6, 7, 8].all(v${i}, ${nested})`
    exceeds(env, nested)
    exceeds(env, 'orders.all(a, orders.all(b, orders.all(c, true)))')
  })

  it('stops a string doubled through bindings', () => {
    let src = 'size(v24) > 0'
    for (let i = 24; i >= 1; i--) src = `cel.bind(v${i}, ${i === 1 ? '"xxxxxxxxxxxxxxxx"' : `v${i - 1} + v${i - 1}`}, ${src})`
    exceeds(env, src)
  })

  it('stops a value doubled through maps', () => {
    let src = '[s]'
    for (let i = 0; i < 20; i++) src = `${src}.map(v, v + v)`
    exceeds(env, `size(${src}[0])`)
  })

  it('counts a value read whole', () => {
    const tight = limited(1_000)
    exceeds(tight, 'orders.all(o, o in orders)')
    exceeds(tight, 's.contains("y")', { orders, s: 'x'.repeat(5_000) })
  })

  it('leaves ordinary expressions alone', () => {
    assert.equal(env.run('orders.exists(o, o.qty > 50.0)', { orders, s: '' }), true)
    assert.equal(env.run('orders.filter(o, o.qty > 50.0).map(o, o.id).size()', { orders, s: '' }), 49n)
    assert.equal(env.run('orders.all(a, orders.exists(b, b.id == a.id))', { orders, s: '' }), true)
  })

  it('charges a pass the instructions of its loop\'s body', () => {
    const big = `{${Array.from({ length: 300 }, (_, i) => `${i}: 0`).join(', ')}}`
    let src = `orders.all(i, size(${big}) == 300)`
    for (let i = 0; i < 3; i++) src = `orders.all(o${i}, ${src})`
    exceeds(limited(1_000_000), src)
    assert.equal(limited(1_000_000).run(`size(${big})`, { orders, s: '' }), 300n)
  })

  it('counts each evaluation on its own', () => {
    // one costs 600: two would pass the limit together
    const tight = limited(1_000)
    for (let i = 0; i < 5; i++) assert.equal(tight.run('orders.exists(o, o.qty > 98.0)', { orders, s: '' }), true)
  })

  it('applies to program()', () => {
    const call = limited(1_000).program('orders.all(a, orders.all(b, true))')
    assert.throws(() => call({ orders, s: '' }), /cost limit exceeded/)
  })

  it('is unlimited when left out', () => {
    const env = new Environment().registerVariable('orders', 'list<dyn>')
    assert.equal(env.run('orders.all(a, orders.all(b, true))', { orders }), true)
  })

  it('must be a number above 0', () => {
    assert.throws(() => new Environment({ limits: { maxCost: 0 } }), EnvironmentError)
    assert.throws(() => new Environment({ limits: { maxCost: '10' } }), EnvironmentError)
  })
})

describe('Budget', () => {
  const env = limited(10_000).registerFunction('boom(): int', () => { throw new Error('boom') })
  const activation = { orders, s: '' }
  const costOf = (src) => { const b = new Budget(); env.run(src, activation, { budget: b }); return b.spent }
  const scan = costOf('orders.exists(o, o.qty > 98.0)')

  it('tells what an evaluation cost: a loop its passes, code that does not loop nothing', () => {
    assert.ok(scan >= 500 && scan < 1000)
    assert.equal(costOf('orders.exists(o, o.qty > 98.0)'), scan)
    assert.equal(costOf('1 + 2 == 3'), 0)
  })

  it('bounds what several evaluations spend together, and charges the one that runs out its rest', () => {
    const budget = new Budget(4 * scan + 100)
    let runs = 0
    assert.throws(() => {
      for (;;) { env.run('orders.exists(o, o.qty > 98.0)', activation, { budget }); runs++ }
    }, /cost limit exceeded \(max 100\)/)
    assert.equal(runs, 4)
    assert.equal(budget.spent, 4 * scan + 100)
    assert.equal(budget.remaining, 0)
  })

  it('is charged by a program, evaluate and run alike, and within the environment\'s own limit', () => {
    const all = costOf('orders.all(o, o.qty >= 0.0)')
    const budget = new Budget(1_000_000)
    env.program('orders.all(o, o.qty >= 0.0)')(activation, { budget })
    env.evaluate(env.compile('orders.all(o, o.qty >= 0.0)'), activation, { budget })
    assert.equal(budget.spent, 2 * all)
    assert.throws(() => env.run('orders.all(a, orders.all(b, true))', activation, { budget }), /max 10000/)
    assert.equal(budget.spent, 2 * all + 10_000)
  })

  it('is charged what an evaluation spent before a custom function threw, or one ended in an error', () => {
    const half = costOf('orders.exists(o, o.qty > 50.0)')
    const budget = new Budget()
    assert.throws(() => env.run('orders.exists(o, o.qty > 50.0) && boom() == 1', activation, { budget }), /boom/)
    assert.equal(budget.spent, half)
    const failed = new Budget()
    assert.throws(() => env.run('orders.exists(o, o.qty > 50.0) && 1 / 0 == 1', activation, { budget: failed }), /division by zero/)
    assert.equal(failed.spent, half)
  })

  it('is charged what an evaluation spent where a host threw no Error, or a value nested past the stack failed it', () => {
    const half = costOf('orders.exists(o, o.qty > 50.0)')
    const thrower = limited(10_000).registerFunction('raw(): int', () => { throw 'raw' })
    const budget = new Budget()
    assert.throws(() => thrower.run('orders.exists(o, o.qty > 50.0) && raw() == 1', activation, { budget }), (e) => e === 'raw')
    assert.equal(budget.spent, half)
    let deep = []
    for (let i = 0; i < 200_000; i++) deep = [deep]
    const nested = limited(1_000_000).registerVariable('deep', 'dyn')
    const failed = new Budget()
    assert.throws(() => nested.run('orders.exists(o, o.qty > 50.0) && deep == deep', { ...activation, deep }, { budget: failed }), /nested too deeply/)
    assert.ok(failed.spent > half, `${failed.spent}`)
  })

  it('is refused to an evaluation that runs within one it is charged by', () => {
    const budget = new Budget()
    const nesting = limited(1_000_000).registerFunction('nested(): int', () => env.run('1', {}, { budget }))
    assert.throws(() => nesting.run('nested() == 1', {}, { budget }), (e) => e instanceof EnvironmentError && /in use/.test(e.message))
    assert.equal(env.run('1 + 1', {}, { budget }), 2n)
  })

  it('leaves out of one evaluation\'s cost what another it runs spends', () => {
    const inner = new Budget()
    const outer = new Budget()
    const nesting = limited(1_000_000).registerFunction('nested(): int', () => { env.run('orders.all(o, true)', activation, { budget: inner }); return 1n })
    nesting.run('nested() + nested() == 2', {}, { budget: outer })
    assert.equal(inner.spent, 2 * costOf('orders.all(o, true)'))
    assert.equal(outer.spent, 0)
    const runaway = limited(1_000_000).registerFunction('runaway(): int', () => env.run('orders.all(a, orders.all(b, true))', activation))
    const charged = new Budget()
    assert.throws(() => runaway.run('orders.exists(o, o.qty > 50.0) && runaway() == 1', activation, { budget: charged }), /max 10000/)
    assert.equal(charged.spent, costOf('orders.exists(o, o.qty > 50.0)'))
  })

  it('meters an environment in debug mode as well', () => {
    const debug = limited(10_000).enableDebug()
    const budget = new Budget()
    debug.run('orders.exists(o, o.qty > 98.0)', activation, { budget })
    assert.equal(budget.spent, scan)
    assert.throws(() => debug.run('orders.all(a, orders.all(b, true))', activation, { budget }), (e) => e.line === 1)
    assert.equal(budget.spent, scan + 10_000)
  })

  it('is a number of 0 or more, and must be a Budget', () => {
    assert.throws(() => new Budget(-1), EnvironmentError)
    assert.throws(() => new Budget(NaN), EnvironmentError)
    assert.throws(() => env.run('1', {}, { budget: { limit: 5 } }), /must be a Budget/)
    assert.equal(env.run('1 + 1', {}, { budget: new Budget(0) }), 2n)
  })
})

describe('estimateCost', () => {
  const env = new Environment()
    .registerType('Order', { id: 'string', qty: 'int', lines: 'list<Line>', tags: 'list<string>' })
    .registerType('Line', { price: 'decimal', sku: 'string' })
    .registerVariable('orders', 'list<Order>').registerVariable('prices', 'map<string, decimal>').registerVariable('names', 'list<string>')
  const many = Array.from({ length: 100 }, (_, i) => ({
    id: `o${i}`, qty: BigInt(i), lines: Array.from({ length: 20 }, (_, j) => ({ price: String(j * 1.25), sku: `sku-${j}` })), tags: ['a', 'b'],
  }))
  const activation = { orders: many, prices: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, `${i}.5`])), names: Array.from({ length: 30 }, (_, i) => `name${i}`) }
  const sizes = { orders: 100, 'orders[].lines': 20, 'orders[].tags': 2, prices: 50, names: 30 }

  it('is no less than what an evaluation over data of those sizes spends, and exact for a plain loop', () => {
    for (const src of [
      'orders.exists(o, o.qty > 1000)', 'orders.all(o, o.lines.all(l, l.price >= 0))', 'math.sum(orders.map(o, o.qty)) > 0',
      'orders.filter(o, o.qty > 50).size() > 0', 'prices.all(k, v, v > 0)', 'orders.all(a, orders.all(b, a.qty >= 0))',
      'size(orders) > 0 && "x" in names', 'orders.exists(o, o.tags.exists(t, t == "z"))', 'cel.bind(f, orders[0], f.lines.all(l, l.price >= 0))',
      'orders.sortBy(o, -o.qty)[0].qty > 0', 'lists.range(1000).all(i, i >= 0)', 'orders.all(o, o.lines.map(l, l.sku).size() > 0)',
      'prices.exists(k, prices[k] > 0)', 'names.map(n, n + "!").join(",").size() > 0', 'sets.contains(names, ["name1"])',
    ]) {
      const budget = new Budget()
      env.run(src, activation, { budget })
      const { max } = env.estimateCost(src, { sizes })
      assert.ok(max >= budget.spent, `${src}: estimate ${max} under ${budget.spent}`)
    }
    const budget = new Budget()
    env.run('orders.exists(o, o.qty > 1000)', activation, { budget })
    assert.equal(env.estimateCost('orders.exists(o, o.qty > 1000)', { sizes }).max, budget.spent)
  })

  it('is unbounded where a loop runs over a list of no given size, which it names', () => {
    assert.deepEqual(env.estimateCost('orders.all(o, o.lines.all(l, true))', { sizes: { orders: 100 } }), { max: Infinity, unbounded: ['orders[].lines'] })
    assert.deepEqual(env.estimateCost('1 + 2 == 3'), { max: 0, unbounded: [] })
  })

  it('counts a time zone\'s formatter, and a list of the host\'s timestamps read as strings', () => {
    const zoned = new Environment().registerVariable('ats', 'list<timestamp>').registerVariable('zone', 'string')
    const ats = Array(10).fill('2025-07-01T00:00:00Z')
    for (const src of ['ats.all(t, t.getHours("Europe/Paris") >= 0)', 'ats.all(t, t.getHours(zone) >= 0)', 'ats.all(t, t.getHours("+05:30") >= 0)', 'size(ats) > 0']) {
      const budget = new Budget()
      zoned.run(src, { ats, zone: 'America/Lima' }, { budget })
      const { max } = zoned.estimateCost(src, { sizes: { ats: 10, 'ats[]': 20, zone: 12 } })
      assert.ok(max >= budget.spent, `${src}: estimate ${max} under ${budget.spent}`)
    }
  })

  it('counts a value declared dyn as large as its size, and unbounded without one', () => {
    const loose = new Environment().registerVariable('x', 'dyn').registerVariable('y', 'map<string, dyn>')
    const long = 'a'.repeat(1000)
    for (const [src, activation, sizes] of [['x + x', { x: long }, { x: 1000 }], ['y.a + y.a', { y: { a: long } }, { y: 1, 'y.a': 1000 }], ['size(x)', { x: long }, { x: 1000 }]]) {
      const budget = new Budget()
      loose.run(src, activation, { budget })
      assert.ok(loose.estimateCost(src, { sizes }).max >= budget.spent, src)
    }
    assert.deepEqual(loose.estimateCost('x + x'), { max: Infinity, unbounded: ['x'] })
    assert.deepEqual(loose.estimateCost('size(x)'), { max: Infinity, unbounded: ['x'] })
  })

  it('counts a value of an enum as its longest value', () => {
    const shop = new Environment().registerEnum('Status', ['NEW', 'PARTIALLY_FILLED'])
      .registerType('Order', { id: 'string', status: 'Status' }).registerVariable('orders', 'list<Order>')
    const orders = Array.from({ length: 100 }, () => ({ id: 'x', status: 'PARTIALLY_FILLED' }))
    for (const src of ['orders.exists(o, o.status == "NEW")', 'orders.map(o, o.status).join(",").size() > 0']) {
      const budget = new Budget()
      shop.run(src, { orders }, { budget })
      assert.ok(shop.estimateCost(src, { sizes: { orders: 100 } }).max >= budget.spent, src)
    }
    const sizes = { orders: 100 }
    assert.ok(shop.estimateCost('orders.exists(o, o.status == "NEW")', { sizes }).max < shop.estimateCost('orders.exists(o, o.id == "NEW")', { sizes }).max)
  })

  it('is an issue of validate(), with sizes or a limit, where it may pass the limit', () => {
    const shop = new Environment({ limits: { maxCost: 5000 } }).registerType('Line', { price: 'double' })
      .registerType('Order', { lines: 'list<Line>' }).registerVariable('orders', 'list<Order>')
    const src = 'orders.all(o, o.lines.all(l, l.price > 0.0))'
    assert.deepEqual(shop.validate(src).issues, [])
    assert.deepEqual(shop.validate(src, { sizes: { orders: 10, 'orders[].lines': 5 } }).issues, [])
    assert.deepEqual(shop.validate(src, { sizes: { orders: 100, 'orders[].lines': 20 } }).issues,
      [{ code: 'too_costly', message: 'it may cost 14115, past the limit of 5000', line: 1, col: 8 }])
    assert.deepEqual(shop.validate(src, { sizes: { orders: 100 } }).issues,
      [{ code: 'too_costly', message: 'its cost has no bound: no size is given for orders[].lines', line: 1, col: 23, subject: 'orders[].lines' }])
    assert.deepEqual(shop.validate(src, { sizes: { orders: 100, 'orders[].lines': 20 }, maxCost: 1e9 }).issues, [])
    assert.deepEqual(shop.validate('orders.all(o, o.qtty > 0)', { sizes: { orders: 100 } }).issues.map(i => i.code), ['unknown_field'])
    assert.throws(() => shop.validate(src, { maxCost: 0 }), EnvironmentError)
    assert.throws(() => shop.validate('orders.qtty', { sizes: { orders: -1 } }), EnvironmentError)
  })

  it('places too_costly at the smallest part that alone passes the limit, and names the list its loop has no size for', () => {
    const env = new Environment({ limits: { maxCost: 1000 } }).registerVariable('xs', 'list<int>').registerVariable('ys', 'list<int>')
    const at = (src, sizes) => env.validate(src, { sizes }).issues.map(i => [i.line, i.col, i.subject])
    assert.deepEqual(at('[1, 2].all(x, x > 0) && lists.range(100000).size() > 0', {}), [[1, 31, undefined]])
    assert.deepEqual(at('xs.all(x, x > 0) && xs.exists(y, y > 1)', { xs: 150 }), [[1, 18, undefined]])
    assert.deepEqual(at('ys.all(y, y > 0) && xs.all(x, x > 0)', {}), [[1, 4, 'ys']])
    assert.equal(env.validate('xs.all(x, x > 0)', { sizes: { xs: 1e6 } }).type, 'bool')
  })

  it('is no less than what an evaluation spends where a value is built, joined, formatted or passed on', () => {
    const env = new Environment().registerVariable('xs', 'list<int>').registerVariable('s', 'string').registerVariable('ss', 'list<string>')
      .registerVariable('m', 'map<string, list<int>>').registerVariable('d', 'dyn').registerVariable('n', 'map<string, int>')
    const long = (n) => 'q'.repeat(n)
    const cases = [
      // reduce's accumulator read whole through an optional
      ['xs.reduce(a, x, optional.of(s), optional.of(a.value() + a.value())).value().size()', { xs: 20, s: 4 }, { xs: Array(20).fill(1n), s: 'abcd' }],
      ['ss.join(s)', { ss: 100, s: 1000 }, { ss: Array(100).fill('x'), s: long(1000) }],
      // a loop over a map's keys reads no value
      ['m.all(k, k.startsWith("k"))', { m: 100, 'm[]': 1 }, { m: new Map(Array.from({ length: 100 }, (_, i) => [long(30) + i, [1n]])) }],
      ['ss.map(z, z + z + z + z).map(y, y.upperAscii())', { ss: 10 }, { ss: Array(10).fill(long(32)) }],
      ['"%s".format([ss])', { ss: 20 }, { ss: Array(20).fill(long(32)) }],
      ['d.reverse()', { d: 6 }, { d: Array(6).fill(long(32)) }],
      ['ss.map(z, z + ss.join("ab")).sort().sort()[0].size()', { ss: 6 }, { ss: Array(6).fill(long(32)) }],
      ['n[ss.map(z, z + ss.join("ab"))[0]] > 0', { ss: 6, n: 6 }, { ss: Array(6).fill(long(32)), n: { a: 1n } }],
      ['[ss.join(s), ss[0]].map(z, z + "ab").reduce(a, z, 0, a + size(z))', { ss: 6, s: 32 }, { ss: Array(6).fill(long(32)), s: long(32) }],
      ['n[d[0]] > 0', { d: 6, n: 6 }, { d: [long(32)], n: { a: 1n } }],
    ]
    for (const [src, sizes, activation] of cases) {
      const budget = new Budget()
      try { env.run(src, activation, { budget }) } catch (e) { if (!(e instanceof EvaluationError)) throw e }
      assert.ok(env.estimateCost(src, { sizes }).max >= budget.spent, `${src}: estimated under the ${budget.spent} spent`)
    }
  })

  it('takes sizes of 0 or more, and throws what check() throws', () => {
    assert.throws(() => env.estimateCost('size(orders) > 0', { sizes: { orders: -1 } }), EnvironmentError)
    assert.throws(() => env.estimateCost('orders[0].qtty'), /no field/)
  })
})
