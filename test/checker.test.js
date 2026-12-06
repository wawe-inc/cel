import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Environment, CheckError, CompileError, EnvironmentError, compile, run, libraryNames } from '../src/index.js'

function shop() {
  return new Environment()
    .registerType('Customer', { id: 'string', credit: 'double', spent: 'double', tier: 'int' })
    .registerType('Order', { id: 'string', type: 'string', status: 'string', qty: 'double', placedAt: 'double', lines: 'list<Order>' })
    .registerType('Stock', { sku: 'string', bin: 'string', qty: 'double' })
    .registerType('Stats', { ratio: 'double', visits: 'int', returns: 'list<Return>' })
    .registerType('Return', { orderId: 'string', refund: 'double' })
    .registerVariable('clock', 'double')
    .registerVariable('start', 'double')
    .registerVariable('counters', 'map<string, double>')
    .registerVariable('customer', 'Customer')
    .registerVariable('orders', 'list<Order>')
    .registerVariable('stocks', 'list<Stock>')
    .registerVariable('stats', 'Stats')
}

function refuses(env, src, pattern) {
  assert.throws(() => env.check(src), (e) => e instanceof CheckError && pattern.test(e.message), src)
}

describe('type checker — result types', () => {
  const env = shop()
  const cases = [
    ['customer.credit > 1.0', 'bool'],
    ['customer.credit * 2.0', 'double'],
    ['customer.tier * 2', 'int'],
    ['size(orders)', 'int'],
    ['orders.size()', 'int'],
    ['clock - start', 'double'],
    ['customer', 'Customer'],
    ['orders[0]', 'Order'],
    ['orders[0].lines', 'list<Order>'],
    ['orders.map(o, o.qty)', 'list<double>'],
    ['orders.map(o, o.qty > 1.0, o.id)', 'list<string>'],
    ['orders.filter(o, o.status == "NEW")', 'list<Order>'],
    ['orders.exists_one(o, o.qty > 1.0)', 'bool'],
    ['stats.returns.map(t, t.refund).exists(r, r > 0.0)', 'bool'],
    ['counters.qty', 'double'],
    ['counters["qty"]', 'double'],
    ['"qty" in counters', 'bool'],
    ['cel.bind(e, customer.credit, e * e)', 'double'],
    ['size(stocks) == 0 ? 0.0 : stocks[0].qty', 'double'],
    ['type(customer.credit)', 'type'],
    ['type(customer.credit) == double', 'bool'],
    ['has(customer.credit)', 'bool'],
    ['math.abs(customer.credit)', 'double'],
    ['math.greatest(1, 2)', 'int'],
    ['math.greatest(1.0, customer.credit)', 'double'],
    ['math.greatest(1, customer.credit)', 'dyn'],
    ['math.least([1.0, 2.0])', 'double'],
    ['string(customer.credit)', 'string'],
    ['int(customer.credit) * 2', 'int'],
    ['double(stats.visits) * 1.5', 'double'],
    ['optional.of(customer.credit)', 'optional<double>'],
    ['optional.of(1).value() + 1', 'int'],
    ['customer?.credit', 'optional<double>'],
    ['customer?.credit.orValue(0.0)', 'double'],
    ['orders[?0]', 'optional<Order>'],
    ['counters[?"qty"].hasValue()', 'bool'],
    ['[1, 2.0]', 'list<dyn>'],
    ['[1, 2]', 'list<int>'],
    ['[]', 'list<dyn>'],
    ['{"a": 1.0}', 'map<string, double>'],
    ['[customer, null]', 'list<Customer>'],
    ['customer.id.startsWith("a")', 'bool'],
    ['customer.id.split(",")', 'list<string>'],
    ['["a", "b"].join(",")', 'string'],
    ['timestamp("2026-01-01T00:00:00Z") + duration("1h")', 'timestamp'],
    ['duration("1h").getMinutes()', 'int'],
    ['dyn(customer) == 1', 'bool'],
  ]
  for (const [src, type] of cases) {
    it(`${src} is ${type}`, () => assert.equal(env.check(src), type))
  }
})

describe('type checker — refusals', () => {
  const env = shop()

  it('a field an object type has not', () => {
    refuses(env, 'customer.equty > 1.0', /no field 'equty' on Customer/)
  })

  it('a field behind short-circuiting the sample would never reach', () => {
    refuses(env, 'false && customer.nope > 1.0', /no field 'nope'/)
    refuses(env, 'orders.exists(o, o.status == "CANCELED" && o.nope > 1.0)', /no field 'nope' on Order/)
    refuses(env, 'true || customer.credit * 2 > 1.0', /no such overload: double \* int/)
  })

  it('arithmetic over int and double', () => {
    refuses(env, 'customer.credit * 2', /no such overload: double \* int/)
    refuses(env, '1 + 1.0', /no such overload: int \+ double/)
  })

  it('branches of different types', () => {
    refuses(env, 'stocks[0].bin == "LONG" ? 1.0 : "x"', /branches must be of one type/)
  })

  it('a condition that is no bool', () => {
    refuses(env, 'customer.credit ? 1 : 2', /condition must be bool/)
    refuses(env, 'orders.exists(o, o)', /condition of 'exists' must be bool, got Order/)
  })

  it('a comparison with null of a value that is never null', () => {
    refuses(env, 'stats.ratio == null', /double == null_type/)
  })

  it('prototype properties', () => {
    refuses(env, 'customer.toString', /no field 'toString'/)
    refuses(env, 'orders.length', /cannot select field 'length' from list<Order>/)
    refuses(env, 'customer.constructor', /not allowed/)
  })

  it('a method of the wrong receiver', () => {
    refuses(env, 'customer.credit.contains("1")', /no matching overload for 'double.contains\(string\)'/)
    refuses(env, '[1, 2].join(",")', /no matching overload for 'list<int>.join\(string\)'/)
  })

  it('an unknown function or method', () => {
    refuses(env, 'nope(1)', /unknown function 'nope'/)
    refuses(env, 'customer.id.nope()', /unknown method 'nope'/)
  })

  it('iteration over what is no list or map', () => {
    refuses(env, 'customer.credit.all(x, true)', /cannot iterate over double/)
    refuses(env, 'customer.all(x, true)', /cannot iterate over Customer/)
  })

  it('macro shapes', () => {
    refuses(env, 'orders.all(1, true)', /must be the name of a loop variable/)
    refuses(env, 'orders.all(o)', /takes 2 or 3 arguments, got 1/)
    refuses(env, 'orders.filter(o, i, true)', /takes 2 arguments, got 3/)
    refuses(env, 'orders.all(o, o, true)', /must differ/)
    refuses(env, 'orders.map(o, true, o.id, 1)', /takes 2 or 3 arguments, got 4/)
    refuses(env, 'has(customer)', /must be a field selection/)
    refuses(env, 'has(customer.nope)', /no field 'nope'/)
  })

  it('a map literal keyed by what may not key a map', () => {
    refuses(env, '{1.5: "a"}', /a map key must be int, uint, bool or string/)
  })

  it('an undeclared variable is still the compiler\'s refusal', () => {
    assert.throws(() => env.check('foo == 1'), (e) => e instanceof CompileError && /foo/.test(e.message))
  })

  it('a refusal carries where it is', () => {
    try {
      env.check('customer.credit > 0.0 && customer.credt > 1.0')
      assert.fail('expected a CheckError')
    } catch (e) {
      assert.ok(e instanceof CheckError)
      assert.equal(e.line, 1)
      assert.equal(e.col, 34)
      assert.match(e.message, /at 1:34$/)
    }
  })
})

describe('type checker — evaluation agrees', () => {
  const env = shop()
  const activation = {
    clock: 1751378460,
    start: 1751378400,
    counters: new Map([['qty', 50]]),
    customer: { id: 'a', credit: 10100, spent: 5000, tier: 2n },
    orders: [
      { id: 'o1', type: 'GIFT', status: 'NEW', qty: 25, placedAt: 1751378450, lines: [] },
      { id: 'o2', type: 'STANDARD', status: 'SHIPPED', qty: 50, placedAt: 1751378390, lines: [] },
    ],
    stocks: [{ sku: 'SKU-1', bin: 'A1', qty: 25 }],
    stats: { ratio: 0.5, visits: 3n, returns: [{ orderId: 'o2', refund: 10 }] },
  }

  it('reads declared objects as given', () => {
    assert.equal(env.run('stocks[0].qty <= counters.qty / 2.0', activation), true)
    assert.equal(env.run('orders.filter(o, o.placedAt >= start).map(o, o.id)', activation)[0], 'o1')
    assert.equal(env.run('orders.exists(o, o.placedAt >= start && o.type == "GIFT" && o.status == "NEW")', activation), true)
    assert.equal(env.run('clock - start', activation), 60)
  })

  it('a field missing at runtime is an evaluation error, not a check error', () => {
    assert.throws(() => env.run('stocks[1].qty > 1.0', activation), /index out of bounds/)
  })
})

describe('type checker — permissive environment', () => {
  it('types undeclared variables as dyn', () => {
    const env = new Environment()
    assert.equal(env.check('x + 1'), 'int')
    assert.equal(env.check('x < 1'), 'bool')
    assert.equal(env.check('x + y'), 'dyn')
    assert.equal(env.check('x.y.z'), 'dyn')
  })

  it('still refuses what literals alone make wrong', () => {
    const env = new Environment()
    assert.throws(() => env.check('1 + "a"'), CheckError)
    assert.throws(() => env.check('"a" || true'), CheckError)
  })

  it('lets a variable of the activation take a type\'s name', () => {
    const env = new Environment()
    assert.deepEqual(env.run('list[1]', { list: [1n, 2n] }), 2n)
    assert.equal(env.run('type(1) == int'), true)
    assert.equal(env.run('int', { int: 'mine' }), 'mine')
  })

  it('a declared variable of a type\'s name wins over the type', () => {
    const env = new Environment().registerVariable('int', 'double')
    assert.equal(env.check('int * 2.0'), 'double')
  })
})

describe('type checker — standalone compile stays unchecked', () => {
  it('compiles what is ill-typed, for evaluation to refuse', () => {
    assert.ok(compile('1 + "a"') instanceof Uint8Array)
    assert.throws(() => run('1 + "a"'), /no such overload/)
    assert.equal(run("['one'] == [2, 3]"), false)
  })
})

describe('registerType', () => {
  it('rejects a name a built-in type has', () => {
    assert.throws(() => new Environment().registerType('int', {}), EnvironmentError)
    assert.throws(() => new Environment().registerType('list', {}), EnvironmentError)
  })

  it('rejects a single capital letter, which names a type parameter', () => {
    assert.throws(() => new Environment().registerType('A', {}), EnvironmentError)
  })

  it('rejects a type registered twice', () => {
    const env = new Environment().registerType('Order', {})
    assert.throws(() => env.registerType('Order', {}), EnvironmentError)
  })

  it('rejects a field type that does not parse', () => {
    assert.throws(() => new Environment().registerType('Order', { qty: 'list<' }), EnvironmentError)
    assert.throws(() => new Environment().registerType('Order', { qty: 'map<string>' }), EnvironmentError)
  })

  it('takes fields of types registered later', () => {
    const env = new Environment()
      .registerType('Order', { lines: 'list<Line>' })
      .registerType('Line', { price: 'double' })
      .registerVariable('o', 'Order')
    assert.equal(env.check('o.lines[0].price'), 'double')
  })

  it('refuses at compile time a type that is never registered', () => {
    const env = new Environment().registerType('Order', { line: 'Line' }).registerVariable('o', 'Order')
    assert.throws(() => env.check('o'), (e) => e instanceof EnvironmentError && /unknown type 'Line'/.test(e.message))
  })

  it('takes a type that refers to itself', () => {
    const env = new Environment().registerType('Node', { value: 'int', next: 'optional<Node>' }).registerVariable('n', 'Node')
    assert.equal(env.check('n.next.value'), 'optional<int>')
  })
})

describe('analyze', () => {
  const env = new Environment()
    .registerEnum('Status', ['NEW', 'SHIPPED'])
    .registerType('Order', { id: 'string', qty: 'int', status: 'Status', lines: 'list<Line>' })
    .registerType('Line', { price: 'decimal' })
    .registerVariable('orders', 'list<Order>').registerVariable('prices', 'map<string, decimal>').registerVariable('clock', 'int')
    .registerConstant('cap', 'int', 10n)
  const paths = (src) => { const a = env.analyze(src); return [a.paths, a.elements] }

  it('follows a loop variable, a binding and a map into the paths they read', () => {
    assert.deepEqual(paths('orders.exists(o, o.qty > cap && o.status == Status.NEW)'), [['orders[].qty', 'orders[].status'], ['orders']])
    assert.deepEqual(paths('math.sum(orders.map(o, o.lines.map(l, l.price)).flatten()) > prices.base'), [['orders[].lines[].price', 'prices.base'], ['orders', 'orders[].lines']])
    assert.deepEqual(paths('cel.bind(first, orders[0], first.qty + clock)'), [['clock', 'orders[0].qty'], []])
    assert.deepEqual(paths('prices.all(k, v, v > 0)'), [['prices[]'], ['prices']])
  })

  it('reads which elements size() and in read, any key a computed one reads, and a value passed on whole', () => {
    assert.deepEqual(paths('size(orders) > 0'), [[], ['orders']])
    assert.deepEqual(paths('size(orders[0].id) > 2 && orders[1].id.size() > 2'), [['orders[0].id', 'orders[1].id'], []])
    assert.deepEqual(paths('prices[orders[0].id] > 0'), [['orders[0].id', 'prices[]'], []])
    assert.deepEqual(paths('"x" in prices'), [['prices[]'], ['prices']])
    assert.deepEqual(paths('orders.sortBy(o, o.qty)[0].id == "a"'), [['orders', 'orders[].qty'], ['orders']])
  })

  it('names the variables, the functions called, and the string literals a path is compared with or looked up by', () => {
    const a = env.analyze('orders.exists(o, o.status in ["NEW", "SHIPPED"]) && prices["base"] > 0 && size(orders) > cap')
    assert.deepEqual(a.variables, ['orders', 'prices'])
    assert.deepEqual(a.functions, ['size'])
    assert.deepEqual(a.literals.map(l => [l.value, l.path]), [['NEW', 'orders[].status'], ['SHIPPED', 'orders[].status'], ['base', 'prices']])
    assert.ok(a.literals.every(l => l.line === 1 && l.col > 0))
  })

  it('throws what check() throws', () => {
    assert.throws(() => env.analyze('orders[0].qtty'), CheckError)
  })
})

describe('validate', () => {
  const env = new Environment()
    .registerEnum('Status', ['NEW', 'SHIPPED'])
    .registerType('Order', { qty: 'int', status: 'Status', price: 'decimal' })
    .registerVariable('orders', 'list<Order>')

  it('gives every issue with where it is, rather than throwing the first', () => {
    const { type, issues } = env.validate('orders.exists(o, o.qtty > 1 && o.status == "SHIPED") && ordrs.size() > 0 && sizee(orders) > 1')
    assert.equal(type, null)
    assert.deepEqual(issues.map(i => [i.code, i.subject, i.line, i.col]), [
      ['unknown_field', 'qtty', 1, 19], ['enum_value', 'SHIPED', 1, 44], ['unknown_variable', 'ordrs', 1, 57], ['unknown_function', 'sizee', 1, 77],
    ])
    assert.equal(issues[0].message, "no field 'qtty' on Order (did you mean 'qty'?)")
  })

  it('gives a syntax error, or one the checker cannot go past, as its last issue', () => {
    assert.deepEqual(env.validate('1 +').issues, [{ code: 'syntax', message: "unexpected token 'EOF'", line: 1, col: 4 }])
    assert.deepEqual(env.validate('orders.all(o)').issues.map(i => i.code), ['invalid'])
    assert.deepEqual(env.validate('orders.exist(o, o.x)').issues.map(i => [i.code, i.subject]), [['unknown_function', 'exist']])
  })

  it('holds the result to an expected type, or one of several, dyn fitting any', () => {
    assert.deepEqual(env.validate('orders.size()', { type: 'bool' }), { type: 'int', issues: [{ code: 'type_mismatch', message: 'the expression is of int, where bool is expected', line: 1, col: 1 }] })
    assert.deepEqual(env.validate('orders[0].price * 2', { type: ['int', 'uint', 'double', 'decimal'] }), { type: 'decimal', issues: [] })
    assert.deepEqual(env.validate('dyn(1)', { type: 'bool' }), { type: 'dyn', issues: [] })
    assert.equal(env.check('orders.size()'), 'int')
  })
})

describe('literals checked as they are written', () => {
  const env = new Environment().registerVariable('s', 'string').registerVariable('t', 'timestamp')

  it('refuses a pattern, a timestamp, a duration or a decimal that would fail wherever it is reached', () => {
    for (const [src, code, col] of [
      ['s.matches("(")', 'invalid_pattern', 11], ['matches(s, "a(")', 'invalid_pattern', 12], ['false && s.matches("[")', 'invalid_pattern', 20],
      ['timestamp("bad") > t', 'invalid_literal', 11], ['duration("1x") > duration("1s")', 'invalid_literal', 10], ['decimal("1.2.3") > 1', 'invalid_literal', 9],
    ]) {
      assert.throws(() => env.check(src), (e) => e instanceof CheckError && e.code === code && e.col === col, src)
    }
    assert.deepEqual(env.validate('s.matches("(") || timestamp("x") > t').issues.map(i => i.code), ['invalid_pattern', 'invalid_literal'])
  })

  it('takes a literal that reads, a pattern computed, and the global matches() of cel-spec', () => {
    assert.equal(env.check('s.matches("^a+$") && timestamp("2025-07-01T00:00:00Z") < t + duration("1h") && decimal("1.5") > 1'), 'bool')
    assert.equal(env.check('s.matches(s + "(")'), 'bool')
    assert.equal(env.run('matches(s, "^a.c$")', { s: 'abc' }), true)
    assert.equal(run('false && "a".matches("[")'), false)
  })
})

describe('extend', () => {
  const parent = new Environment({ limits: { maxCost: 10_000 } })
    .registerType('Order', { id: 'string', qty: 'double' })
    .registerVariable('orders', 'list<Order>')
    .registerFunction('twice(double): double', (x) => x * 2)

  it('holds the parent\'s declarations, functions and limits, and adds its own without touching the parent', () => {
    const child = parent.extend().registerEnum('Id', ['a', 'b']).registerVariable('pick', 'Id').registerFunction('twice(int): int', (x) => x * 2n)
    assert.equal(child.run('orders.exists(o, o.id == pick && twice(o.qty) > 1.0) && twice(2) == 4', { orders: [{ id: 'a', qty: 1 }], pick: 'a' }), true)
    assert.throws(() => child.check('pick == "c"'), /'c' is no value of Id/)
    assert.throws(() => child.run('orders.all(a, orders.all(b, true))', { orders: Array(200).fill({ id: 'a', qty: 1 }), pick: 'a' }), /cost limit/)
    assert.throws(() => parent.check('pick'), CompileError)
    assert.throws(() => parent.check('twice(2)'), CheckError)
    assert.equal(parent.check('twice(2.0)'), 'double')
  })
})

describe('libraryNames', () => {
  it('lists every name the library option takes, sorted, to pin an allow-list to', () => {
    assert.ok(libraryNames.includes('matches') && libraryNames.includes('math.sum') && libraryNames.includes('cel.bind'))
    assert.deepEqual([...libraryNames].sort(), libraryNames)
    assert.ok(Object.isFrozen(libraryNames))
    for (const name of libraryNames) new Environment({ library: { include: [name] } })
  })
})

describe('toJSON and fromJSON', () => {
  const env = new Environment({ limits: { maxCost: 10_000 }, library: { exclude: ['matches'] } })
    .registerEnum('Status', ['NEW', 'SHIPPED'])
    .registerType('Order', { id: 'string', status: 'Status', lines: 'list<Line>' })
    .registerType('Line', { price: 'decimal' })
    .registerVariable('orders', 'list<Order>').registerVariable('limits', 'map<string,  int>')
    .registerConstant('maxItems', 'uint', 10n).registerConstant('tag', 'bytes', new Uint8Array([1, 2]))
    .registerFunction('clamp(double, double, double): double', (v, lo, hi) => Math.min(Math.max(v, lo), hi))
    .registerFunction('legacy', 1, (v) => v)
    .registerMethod('Order.weight(): double', () => 2.5)
    .registerOperator('Line + Line', (a, b) => ({ price: String(Number(a.price) + Number(b.price)) }))

  it('writes the declarations as plain JSON, each type as check() writes it', () => {
    const json = env.toJSON()
    assert.deepEqual(json, {
      options: { limits: { maxCost: 10_000 }, library: { exclude: ['matches'] } },
      types: { Order: { id: 'string', status: 'Status', lines: 'list<Line>' }, Line: { price: 'decimal' } },
      enums: { Status: ['NEW', 'SHIPPED'] },
      variables: { orders: 'list<Order>', limits: 'map<string, int>' },
      constants: { maxItems: { type: 'uint', value: '10' }, tag: { type: 'bytes', value: 'AQI=' } },
      functions: ['clamp(double, double, double): double', 'legacy(dyn): dyn'],
      methods: ['Order.weight(): double'],
      operators: ['Line + Line: Line'],
    })
    assert.deepEqual(JSON.parse(JSON.stringify(env)), json)
  })

  it('makes an environment that checks and compiles alike, given implementations by signature', () => {
    const copy = Environment.fromJSON(JSON.parse(JSON.stringify(env)), { 'clamp(double, double, double): double': (v) => v * 2 })
    assert.deepEqual(copy.toJSON(), env.toJSON())
    for (const src of ['orders.exists(o, o.status == Status.NEW) && maxItems > 1u', 'orders[0].weight() + clamp(1.0, 0.0, 2.0)', '(orders[0].lines[0] + orders[0].lines[0]).price']) {
      assert.equal(copy.check(src), env.check(src))
    }
    assert.throws(() => copy.check('orders[0].status == "SHIPED"'), /no value of Status/)
    assert.equal(copy.run('clamp(1.5, 0.0, 1.0)'), 3)
    assert.throws(() => copy.run('orders[0].weight()', { orders: [{ id: 'a', status: 'NEW', lines: [] }] }), /'Order.weight\(\): double' has no implementation/)
    assert.throws(() => copy.run('orders.all(a, orders.all(b, orders.all(c, true)))', { orders: Array(30).fill({}) }), /cost limit/)
  })

  it('refuses JSON it did not write as an EnvironmentError', () => {
    for (const json of [
      [], { constants: { c: null } }, { constants: { c: { type: 'int', value: '1.5' } } }, { constants: { c: { type: 'string', value: { evil: true } } } },
      { constants: { c: { type: 'bytes', value: '!!!' } } }, { constants: { c: { type: 'double', value: 'abc' } } }, { constants: { c: { type: 'toString', value: 1 } } },
      { functions: 'abc' }, { functions: [123] }, { variables: [] }, { options: 'x' },
    ]) {
      assert.throws(() => Environment.fromJSON(json), EnvironmentError, JSON.stringify(json))
    }
  })

  it('checks an operator registered before an enum it takes against the library as that enum is', () => {
    const early = new Environment().registerOperator('Status + Status', () => 'x').registerEnum('Status', ['A', 'B']).registerVariable('s', 'Status')
    assert.throws(() => early.check('s + s'), /the standard library has Status \+ Status/)
  })
})

describe('registerConstant', () => {
  it('takes a value of its type only, an int or a uint as a BigInt or a safe integer within its range', () => {
    assert.equal(new Environment().registerConstant('c', 'int', 3).run('c'), 3n)
    for (const [type, value] of [['int', 2n ** 70n], ['uint', -1n], ['double', 3n], ['string', 5], ['bool', 'x'], ['bytes', 'ab'], ['null', 0], ['toString', 1]]) {
      assert.throws(() => new Environment().registerConstant('c', type, value), EnvironmentError, `${type} ${value}`)
    }
  })
})

describe('registerEnum', () => {
  const env = new Environment()
    .registerEnum('Status', ['NEW', 'SHIPPED', 'DELIVERED'])
    .registerType('Order', { id: 'string', status: 'Status', history: 'list<Status>' })
    .registerVariable('o', 'Order').registerVariable('s', 'string')
    .registerFunction('label(Status): string', (status) => status.toLowerCase())
  const activation = { o: { id: 'a', status: 'SHIPPED', history: ['NEW', 'SHIPPED'] }, s: 'NEW' }

  it('is a string of its values, written by its name', () => {
    assert.equal(env.check('o.status'), 'Status')
    assert.equal(env.check('o.history'), 'list<Status>')
    assert.equal(env.run('o.status == "SHIPPED"', activation), true)
    assert.equal(env.run('o.status.startsWith("SH") && type(o.status) == string', activation), true)
    assert.equal(env.run('o.status == s', activation), false)
    assert.equal(env.run('label(o.status)', activation), 'shipped')
  })

  it('refuses a string literal of none of its values, compared with it, found in it or passed for it', () => {
    for (const src of ['o.status == "SHIPED"', '"SHIPED" != o.status', 'o.status in ["NEW", "SHIPED"]', '"LOST" in o.history', 'label("LOST")', '[o].exists(x, x.status == "NEWW")', 'o.history == ["NEW", "LOST"]', '{"LOST": 1} == {o.status: 1}']) {
      assert.throws(() => env.check(src), (e) => e instanceof CheckError && /is no value of Status \(NEW, SHIPPED, DELIVERED\)/.test(e.message), src)
    }
  })

  it('names its values as constants, as a protobuf enum does', () => {
    assert.equal(env.run('o.status == Status.SHIPPED', activation), true)
    assert.equal(env.check('Status.NEW'), 'Status')
    assert.throws(() => env.check('Status.LOST'), /'LOST' is no value of Status/)
    assert.equal(new Environment().registerEnum('Status', ['NEW']).registerVariable('Status', 'map<string, int>').run('Status.NEW', { Status: { NEW: 7n } }), 7n)
  })

  it('keys a map, whose string literal keys must be its values', () => {
    const keyed = new Environment().registerVariable('stock', 'map<Status, int>').registerEnum('Status', ['NEW', 'SHIPPED']).registerVariable('s', 'string')
    assert.equal(keyed.run('stock["NEW"] + stock[s]', { stock: { NEW: 2n, SHIPPED: 1n }, s: 'SHIPPED' }), 3n)
    for (const src of ['stock["LOST"]', 'stock[?"LOST"]', '"LOST" in stock']) assert.throws(() => keyed.check(src), /'LOST' is no value of Status/, src)
    assert.throws(() => new Environment().registerType('Order', {}).registerVariable('m', 'map<Order, int>').check('m'), /a map's key is int, uint, bool, string or an enum, got Order/)
  })

  it('is a plain string beside another string, in a literal or a branch', () => {
    assert.equal(env.check('[o.status, "x"]'), 'list<string>')
    assert.equal(env.check('true ? o.status : s'), 'string')
    assert.equal(env.check('[o.status, Status.NEW]'), 'list<Status>')
  })

  it('refuses a name taken, no values, a value twice or one not a string', () => {
    assert.throws(() => new Environment().registerType('Status', {}).registerEnum('Status', ['A']), /already registered/)
    assert.throws(() => new Environment().registerEnum('Status', ['A']).registerType('Status', {}), /already registered/)
    assert.throws(() => new Environment().registerEnum('int', ['A']), /built-in type/)
    for (const values of [[], ['A', 'A'], ['A', 1], [''], 'A']) assert.throws(() => new Environment().registerEnum('E', values), EnvironmentError)
  })
})

describe('registerOperator', () => {
  const env = new Environment()
    .registerType('Vec', { x: 'double', y: 'double' })
    .registerType('Money', { amount: 'decimal', currency: 'string' })
    .registerVariable('a', 'Vec').registerVariable('b', 'Vec').registerVariable('m', 'Money').registerVariable('d', 'dyn')
    .registerOperator('Vec + Vec', (p, q) => ({ x: p.x + q.x, y: p.y + q.y }))
    .registerOperator('Vec * double', (p, k) => ({ x: p.x * k, y: p.y * k }))
    .registerOperator('Vec < Vec', (p, q) => p.x < q.x)
    .registerOperator('-Vec', (p) => ({ x: -p.x, y: -p.y }))
    .registerOperator('Money * int: Money', (p, n) => ({ amount: String(Number(p.amount) * Number(n)), currency: p.currency }))
    .registerOperator('string * int', (s, n) => s.repeat(Number(n)))
  const activation = { a: { x: 1, y: 2 }, b: { x: 3, y: 4 }, m: { amount: '1.50', currency: 'EUR' } }

  it('types and calls an overload for the operands it takes', () => {
    assert.equal(env.check('a + b'), 'Vec')
    assert.deepEqual(env.run('a + b', activation), { x: 4, y: 6 })
    assert.equal(env.run('(a * 2.0).y', activation), 4)
    assert.equal(env.check('a < b'), 'bool')
    assert.equal(env.run('a < b', activation), true)
    assert.equal(env.run('(-a).x', activation), -1)
    assert.equal(env.run('"ab" * 3'), 'ababab')
    assert.deepEqual(env.run('[a, b].map(v, v * 2.0).map(v, v.x)', activation), [2, 6])
  })

  it('reads its result as the type it gives', () => {
    assert.equal(env.check('(m * 3).amount'), 'decimal')
    assert.equal(env.run('(m * 3).amount + decimal("0.5")', activation), '5')
  })

  it('leaves the built-in operators as they were, and an operand of dyn to them', () => {
    assert.equal(env.run('1 + 2'), 3n)
    assert.equal(env.run('[1] + [2]').length, 2)
    assert.throws(() => env.check('a + 1'), /no such overload: Vec \+ int/)
    assert.throws(() => env.check('d + a'), CheckError)
  })

  it('refuses one the standard library has, a comparison of no bool, an unknown operator and one registered twice', () => {
    for (const signature of ['int + int', 'list<Vec> + list<Vec>', 'dyn + dyn', '!bool', 'Vec < Vec: int', 'Vec ^ Vec', 'Vec == Vec', 'Vec + Vec']) {
      assert.throws(() => env.registerOperator(signature, () => 0), EnvironmentError, signature)
    }
    assert.throws(() => env.registerOperator('Vec + Vec', () => 0), /operator 'Vec \+ Vec' is already registered/)
    assert.throws(() => new Environment().registerOperator('Nope + Nope', () => 0).check('1'), /unknown type 'Nope'/)
  })
})

describe('registerVariable', () => {
  it('rejects a type that does not parse', () => {
    assert.throws(() => new Environment().registerVariable('x', 'list<int'), EnvironmentError)
  })

  it('takes a dotted name, which the longest selection it begins wins, and a loop variable hides', () => {
    const env = new Environment()
      .registerVariable('a.b.c', 'string').registerVariable('a.b', 'map<string, string>').registerVariable('a', 'map<string, int>')
    const activation = { 'a.b.c': 'yeah', 'a.b': new Map([['c', 'oops'], ['d', 'dee']]), a: new Map([['x', 1n]]) }
    assert.equal(env.check('a.b.c'), 'string')
    assert.equal(env.run('a.b.c', activation), 'yeah')
    assert.equal(env.run('a.b.d', activation), 'dee')
    assert.equal(env.run('a.x', activation), 1n)
    assert.equal(env.run('has(a.b.d)', activation), true)
    assert.deepEqual(env.run('[{"b": {"c": "loop"}}].map(a, a.b.c)', activation), ['loop'])
    assert.equal(env.run('cel.bind(a, {"b": {"c": "bound"}}, a.b.c)', activation), 'bound')
    for (const name of ['a..b', '.a', 'a.', 'a.b-c']) assert.throws(() => new Environment().registerVariable(name, 'int'), EnvironmentError)
  })

  it('reads list, map and optional alone as holding dyn', () => {
    const env = new Environment().registerVariable('l', 'list').registerVariable('m', 'map')
    assert.equal(env.check('l'), 'list<dyn>')
    assert.equal(env.check('m'), 'map<dyn, dyn>')
    assert.equal(env.check('m.anything'), 'dyn')
  })
})

describe('registerFunction with a signature', () => {
  it('types the call and its result', () => {
    const env = new Environment()
      .registerFunction('clamp(double, double, double): double', (v, lo, hi) => Math.min(Math.max(v, lo), hi))
      .registerVariable('x', 'double')
    assert.equal(env.check('clamp(x, 0.0, 1.0)'), 'double')
    assert.equal(env.run('clamp(x, 0.0, 1.0)', { x: 3.5 }), 1)
    assert.throws(() => env.check('clamp(x, 0, 1)'), /no matching overload for 'clamp\(double, int, int\)'/)
  })

  it('registers a method by its receiver', () => {
    const env = new Environment()
      .registerType('Order', { qty: 'double' })
      .registerFunction('Order.total(double): double', (o, price) => o.qty * price)
      .registerFunction('string.shout(): string', (s) => s.toUpperCase() + '!')
      .registerVariable('o', 'Order')
    assert.equal(env.check('o.total(2.0)'), 'double')
    assert.equal(env.run('o.total(2.0)', { o: { qty: 3 } }), 6)
    assert.equal(env.run('"hi".shout()'), 'HI!')
    assert.throws(() => env.check('1.0.shout()'), CheckError)
  })

  it('takes a qualified name', () => {
    const env = new Environment()
      .registerFunction('fin.round2(double): double', (v) => Math.round(v * 100) / 100)
    assert.equal(env.run('fin.round2(1.23456)'), 1.23)
  })

  it('picks the overload the arguments take', () => {
    const env = new Environment()
      .registerFunction('describe(int): string', (v) => `int ${v}`)
      .registerFunction('describe(string): string', (v) => `string ${v}`)
    assert.equal(env.run('describe(1)'), 'int 1')
    assert.equal(env.run('describe("a")'), 'string a')
  })

  it('refuses a call of dyn several overloads take', () => {
    const env = new Environment()
      .registerFunction('describe(int): string', (v) => `int ${v}`)
      .registerFunction('describe(string): string', (v) => `string ${v}`)
    assert.throws(() => env.check('describe(dyn(1))'), /ambiguous call/)
  })

  it('rejects an overload with the parameters of one registered', () => {
    const env = new Environment().registerFunction('f(int): int', (v) => v)
    assert.throws(() => env.registerFunction('f(int): string', (v) => v), EnvironmentError)
    assert.throws(() => env.registerFunction('f', 1, (v) => v), EnvironmentError)
  })

  it('rejects a signature that does not parse', () => {
    assert.throws(() => new Environment().registerFunction('f(int', (v) => v), EnvironmentError)
    assert.throws(() => new Environment().registerFunction('f(int)', (v) => v), EnvironmentError)
    assert.throws(() => new Environment().registerFunction('f(int): ', (v) => v), EnvironmentError)
  })

  it('takes type parameters', () => {
    const env = new Environment()
      .registerFunction('firstOr(list<A>, A): A', (l, d) => (l.length ? l[0] : d))
    assert.equal(env.check('firstOr([1, 2], 0)'), 'int')
    assert.equal(env.check('firstOr(["a"], "b")'), 'string')
    assert.throws(() => env.check('firstOr([1], "b")'), CheckError)
  })

  it('extends a built-in of its name, which stays for the arguments it takes', () => {
    const env = new Environment().registerFunction('size(double): int', (v) => BigInt(Math.trunc(v)))
    assert.equal(env.run('size(3.7)'), 3n)
    assert.equal(env.run('size("abc")'), 3n)
  })
})

describe('library subset', () => {
  it('include leaves out every other function, method and macro', () => {
    const env = new Environment({ library: { include: ['size', 'exists'] } })
    assert.equal(env.run('size([1]) == 1 && [1].exists(x, x == 1)'), true)
    assert.throws(() => env.check('[1].all(x, true)'), /'all' is not available/)
    assert.throws(() => env.check('"a".contains("a")'), /'contains' is not available/)
    assert.throws(() => env.check('math.abs(1)'), /'math.abs' is not available/)
    assert.throws(() => env.check('cel.bind(x, 1, x)'), /'cel.bind' is not available/)
    assert.throws(() => env.check('has({"a": 1}.a)'), /'has' is not available/)
  })

  it('exclude leaves out only what it names', () => {
    const env = new Environment({ library: { exclude: ['matches', 'dyn'] } })
    assert.throws(() => env.check('"a".matches("a+")'), /'matches' is not available/)
    assert.throws(() => env.check('dyn(1)'), /'dyn' is not available/)
    assert.equal(env.run('"a".contains("a")'), true)
  })

  it('leaves operators in', () => {
    const env = new Environment({ library: { include: [] } })
    assert.equal(env.run('1 + 2 == 3 && "a" in ["a"]'), true)
  })

  it('leaves custom functions in', () => {
    const env = new Environment({ library: { include: [] } }).registerFunction('one(): int', () => 1n)
    assert.equal(env.run('one()'), 1n)
  })

  it('does not reach an excluded built-in through a custom overload of its name', () => {
    const env = new Environment({ library: { exclude: ['size'] } }).registerFunction('size(double): int', () => 0n)
    assert.equal(env.run('size(1.0)'), 0n)
    assert.throws(() => env.check('size("abc")'), CheckError)
  })

  it('rejects names the library has not, and include with exclude', () => {
    assert.throws(() => new Environment({ library: { include: ['nope'] } }), EnvironmentError)
    assert.throws(() => new Environment({ library: { include: [], exclude: [] } }), EnvironmentError)
    assert.throws(() => new Environment({ library: {} }), EnvironmentError)
  })
})

describe('qualified names', () => {
  it('math and strings resolve in strict mode', () => {
    const env = new Environment().registerVariable('x', 'double')
    assert.equal(env.run('math.abs(x) + math.floor(1.5)', { x: -2 }), 3)
    assert.equal(env.run('strings.quote("a")', { x: 0 }), '"a"')
    assert.equal(env.run('optional.of(x).value()', { x: 2 }), 2)
    assert.equal(env.run('optional.none().orValue(x)', { x: 2 }), 2)
  })

  it('a variable of a namespace\'s name shadows it', () => {
    const env = new Environment().registerVariable('math', 'map<string, double>')
    assert.equal(env.run('math.pi', { math: { pi: 3.14 } }), 3.14)
  })
})

describe('type checker — homogeneousAggregateLiterals', () => {
  const env = new Environment({ homogeneousAggregateLiterals: true })
    .registerType('Stock', { qty: 'double', sku: 'string' })
    .registerVariable('stock', 'Stock')
  it('refuses a literal of more than one type', () => {
    assert.throws(() => env.check('[stock.sku, stock.qty]'), /elements of a list literal must be of one type, got string and double/)
    assert.throws(() => env.check('[1, 2.0]'), /got int and double/)
    assert.throws(() => env.check('{"a": 1, "b": "x"}'), /values of a map literal/)
    assert.throws(() => env.check('{1: "a", "b": "c"}'), /keys of a map literal/)
  })
  it('lets dyn and an empty literal fit any', () => {
    assert.equal(env.check('[[1], []]'), 'list<dyn>')
    assert.equal(env.check('[dyn(1), "a"]'), 'list<dyn>')
    assert.equal(env.check('[stock, null]'), 'list<Stock>')
  })
  it('holds each part to the type of those before it, whatever their order', () => {
    assert.equal(env.check('[dyn(1), 1, "a"]'), 'list<dyn>')
    assert.equal(env.check('[1, dyn(1), "a"]'), 'list<dyn>')
    assert.throws(() => env.check('[1, 2, "a"]'), /got int and string/)
  })
  it('is off by default, as in cel-go', () => {
    assert.equal(new Environment().check('[1, "a"]'), 'list<dyn>')
  })
  it('takes a boolean only', () => {
    assert.throws(() => new Environment({ homogeneousAggregateLiterals: 'yes' }), /must be a boolean/)
  })
})

describe('type checker — the decimal extension\'s overloads', () => {
  it('apply where an operand is or holds a decimal, so dyn arithmetic picks an overload as before', () => {
    const env = new Environment()
      .registerVariable('x', 'dyn')
      .registerVariable('d', 'decimal')
      .registerFunction('f(int): string', n => `int:${n}`)
      .registerFunction('f(string): string', s => `string:${s}`)
    assert.equal(env.check('x + 1'), 'int')
    assert.equal(env.run('f(x + 1)', { x: 1n }), 'int:2')
    assert.equal(env.check('d + 1'), 'decimal')
    assert.equal(env.check('x + d'), 'decimal')
    assert.equal(env.check('1 in [d]'), 'bool')
  })
})
