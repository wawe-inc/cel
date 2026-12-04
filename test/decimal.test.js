// The decimal extension: decimals as decimal.js has them, at 34 significant digits

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertCel, assertCelError } from './helpers.js'
import { Environment, EvaluationError, run } from '../src/index.js'

describe('decimal: arithmetic', () => {
  it('is exact where a double is not', () => {
    assertCel('decimal("0.1") + decimal("0.2") == decimal("0.3")', true)
    assertCel('decimal("3") * decimal("0.1")', '0.3')
    assertCel('decimal("1.10") - decimal("0.1")', '1')
  })
  it('takes an int or a uint exactly', () => {
    assertCel('decimal("1.5") * 2', '3')
    assertCel('2 * decimal("1.5")', '3')
    assertCel('decimal("1.5") + 1u', '2.5')
    assertCel('decimal("7") / 2', '3.5')
  })
  it('takes a double as decimal.js takes a number, by its shortest string', () => {
    assertCel('decimal("0.1") + 0.2', '0.3')
    assertCel('decimal("1.5") * 2.0', '3')
    assertCel('decimal("10100.1") * 1.05', '10605.105')
    assertCel('1.05 * decimal("10100.1")', '10605.105')
    assertCel('decimal("7.5") % 2.0', '1.5')
    assertCel('decimal("1") / 3.0', '0.3333333333333333333333333333333333')
    assertCelError('decimal("1") + double("Infinity")')
    assertCelError('decimal("1") * double("NaN")')
  })
  it('rounds a result to 34 significant digits, half up', () => {
    assertCel('decimal("1") / 3', '0.3333333333333333333333333333333333')
    assertCel('decimal("2") / 3', '0.6666666666666666666666666666666667')
    assertCel('decimal("10") / 4', '2.5')
    assertCel('decimal("12345678901234567890123456789012345") + 0', '1.234567890123456789012345678901235e+34')
    assertCel('decimal("12345678901234567890123456789012344") + 0', '1.234567890123456789012345678901234e+34')
  })
  it('keeps the digits of a value it reads, 100 at most', () => {
    assertCel('decimal("12345678901234567890123456789012345")', '1.2345678901234567890123456789012345e+34')
    assertCel('-decimal("0.12345678901234567890123456789012345678")', '-0.12345678901234567890123456789012345678')
    assertCelError(`decimal("1.${'1'.repeat(100)}")`)
    assertCel(`decimal("1${'0'.repeat(200)}") == decimal("1e200")`, true)
  })
  it('takes a remainder with the dividend\'s sign', () => {
    assertCel('decimal("7.5") % 2', '1.5')
    assertCel('decimal("-7.5") % 2', '-1.5')
    assertCel('decimal("3") % 2 == 1', true)
  })
  it('negates', () => assertCel('-decimal("1.5")', '-1.5'))
  it('refuses a division or a remainder by zero', () => {
    assertCelError('decimal("1") / 0')
    assertCelError('decimal("1") % decimal("0")')
  })
  it('refuses a remainder whose quotient needs more than 34 digits, and takes one just under', () => {
    assertCelError('decimal("1e40") % 3')
    assertCelError('decimal("1e34") % 1')
    assertCel('decimal("-4340696e9") % decimal("5628e-22") == decimal("-1.808e-19")', true)
    assertCel('decimal("9999999999999999999999999999999999") % 1', '0')
  })
  it('refuses an exponent past 6144, and makes one below -6176 zero, as decimal.js\'s limits set so', () => {
    assertCelError('decimal("1e6144") * 10')
    assertCelError('decimal("1e7000")')
    assertCel('decimal("1e-6176") / 10', '0')
    assertCel('decimal("1e-7000")', '0')
    assertCel('decimal("9.999999999999999999999999999999999e6144")', '9.999999999999999999999999999999999e+6144')
  })
  it('leaves an operand too small to matter out of an addition, at once', () => {
    assertCel('decimal("1e6000") + decimal("1e-6000") == decimal("1e6000")', true)
    assertCel('decimal("1") + decimal("1e-40")', '1')
    assertCel('decimal("1") - decimal("1e-40")', '1')
  })
})

describe('decimal: comparison', () => {
  it('compares with decimals, ints, uints and doubles', () => {
    assertCel('decimal("1.0") == decimal("1")', true)
    assertCel('decimal("2") == 2', true)
    assertCel('decimal("2") == 2u', true)
    assertCel('decimal("0.5") == 0.5', true)
    assertCel('decimal("1.5") < 2', true)
    assertCel('decimal("1.5") >= 1.5', true)
    assertCel('3 > decimal("2.99")', true)
    assertCel('decimal("0.1") != decimal("0.10")', false)
  })
  it('is found in a list of numbers', () => {
    assertCel('decimal("2") in [1, 2, 3]', true)
    assertCel('2 in [decimal("2.0")]', true)
  })
  it('compares with a double as with the decimal of its shortest string', () => {
    assertCel('decimal("0.1") == 0.1', true)
    assertCel('decimal("0.1000000000000000055511151231257827") == 0.1', false)
    assertCel('decimal("0.3") == 0.1 + 0.2', false)
    assertCel('decimal("0.30000000000000004") == 0.1 + 0.2', true)
  })
  it('lies between the infinities, and orders against NaN as a double does', () => {
    assertCel('decimal("1e400") == double("Infinity")', false)
    assertCel('decimal("1e400") < double("Infinity")', true)
    assertCel('decimal("-1e400") > double("-Infinity")', true)
    assertCel('decimal("1") < double("NaN")', false)
  })
})

describe('decimal: conversions', () => {
  it('reads a string, with a point or an exponent', () => {
    assertCel('decimal("-12.50")', '-12.5')
    assertCel('decimal("1e3")', '1000')
    assertCel('decimal("+.5")', '0.5')
    assertCel('decimal("0.000")', '0')
  })
  it('refuses what is no decimal', () => {
    assertCelError('decimal("abc")')
    assertCelError('decimal("1.2.3")')
    assertCelError('decimal("")')
    assertCelError('decimal(".")')
    assertCelError('decimal(true)')
  })
  it('takes an int, a uint and a double as its shortest decimal', () => {
    assertCel('decimal(42)', '42')
    assertCel('decimal(42u)', '42')
    assertCel('decimal(0.1)', '0.1')
    assertCelError('decimal(double("Infinity"))')
  })
  it('tells a decimal string', () => {
    assertCel('isDecimal("1.5")', true)
    assertCel('isDecimal("1e7000")', false)
    assertCel('isDecimal("one")', false)
    assertCel('isDecimal("0x10") || isDecimal("1_000") || isDecimal("Infinity") || isDecimal("NaN")', false)
  })
  it('gives a double, an int, a uint and a string', () => {
    assertCel('double(decimal("0.1"))', 0.1)
    assertCel('int(decimal("-2.7"))', -2n)
    assertCel('uint(decimal("2.7"))', 2n)
    assertCelError('uint(decimal("-1"))')
    assertCelError('int(decimal("1e19"))')
    assertCel('string(decimal("1.50"))', '1.5')
  })
  it('writes as decimal.js does: in full below 1e21, with an exponent from it, and in full down to 1e-30', () => {
    assertCel('decimal("1e20")', '100000000000000000000')
    assertCel('decimal("1e21")', '1e+21')
    assertCel('decimal("1e-30")', '0.000000000000000000000000000001')
    assertCel('decimal("1.5e-31")', '1.5e-31')
    assertCel('decimal("0.00000001")', '0.00000001')
    assertCel('decimal(string(decimal("9.9e6144"))) == decimal("9.9e6144")', true)
  })
  it('has the type decimal', () => {
    assertCel('type(decimal("1")) == decimal', true)
    assertCel('type(decimal("1"))', 'decimal')
  })
})

describe('decimal: math', () => {
  it('rounds to a whole number, exactly', () => {
    assertCel('math.round(decimal("2.5"))', '3')
    assertCel('math.round(decimal("-2.5"))', '-3')
    assertCel('math.round(decimal("2.49"))', '2')
    assertCel('math.floor(decimal("-2.5"))', '-3')
    assertCel('math.ceil(decimal("2.1"))', '3')
    assertCel('math.trunc(decimal("-2.9"))', '-2')
    assertCel('math.floor(decimal("1e-100"))', '0')
    assertCel('math.ceil(decimal("1e-100"))', '1')
    assertCel(`math.floor(decimal("1${'1'.repeat(40)}.5"))`, '1.1111111111111111111111111111111111111111e+40')
  })
  it('takes abs, sign, sqrt, greatest and least', () => {
    assertCel('math.abs(decimal("-1.5"))', '1.5')
    assertCel('math.sign(decimal("-1.5"))', '-1')
    assertCel('math.sqrt(decimal("2.25"))', 1.5)
    assertCel('math.greatest(decimal("1.5"), decimal("2.5"), decimal("0.5"))', '2.5')
    assertCel('math.least([decimal("1.5"), decimal("0.25")])', '0.25')
  })
  it('sums a list of them, rounding each sum as + does', () => {
    assertCel('math.sum([decimal("1.10"), decimal("2.20")])', '3.3')
    assertCel('math.sum([decimal("0.1"), 2, 0.2])', '2.3')
  })
  it('gives the host the zero an empty sum makes as its string: as the result, within it, and to a custom function', () => {
    const env = new Environment().registerVariable('xs', 'list<decimal>').registerFunction('shown(decimal): string', (d) => typeof d)
    assert.equal(env.run('math.sum(xs)', { xs: [] }), '0')
    assert.deepEqual(env.run('[math.sum(xs)]', { xs: [] }), ['0'])
    assert.deepEqual(env.run('{"total": math.sum(xs)}', { xs: [] }), new Map([['total', '0']]))
    assert.equal(env.run('shown(math.sum(xs))', { xs: [] }), 'string')
  })
  it('sorts, and sorts by', () => {
    assertCel('[decimal("2"), decimal("0.5"), decimal("1.25")].sort()', ['0.5', '1.25', '2'])
    assertCel('[decimal("2"), decimal("0.5")].sortBy(d, -d)', ['2', '0.5'])
  })
  it('is distinct by value, against other numbers as well', () => {
    assertCel('[decimal("1"), decimal("1.0"), decimal("2")].distinct()', ['1', '2'])
    assertCel('[1, decimal("1"), 2.0, decimal("2")].distinct()', [1n, 2])
    assertCel('[decimal("1"), 1, 1.0].distinct()', ['1'])
  })
})

describe('decimal: format', () => {
  it('writes %s, %d and %f exactly, half up', () => {
    assertCel('"%s".format([decimal("1.50")])', '1.5')
    assertCel('"%d".format([decimal("12")])', '12')
    assertCel('"%d".format([decimal("1e100")])', '1' + '0'.repeat(100))
    assertCel('"%.2f".format([decimal("2.345")])', '2.35')
    assertCel('"%.2f".format([decimal("-2.345")])', '-2.35')
    assertCel('"%.2f".format([decimal("-0.001")])', '-0.00')
    assertCel('"%.3f".format([decimal("-1.5")])', '-1.500')
  })
  it('refuses %d of a fraction', () => assertCelError('"%d".format([decimal("1.5")])'))
})

describe('decimal: safety', () => {
  it('has no field to select', () => {
    assertCelError('decimal("1").coef')
    assert.throws(() => new Environment().registerVariable('d', 'decimal').check('d.coef'), /cannot select field/)
  })
  it('is no map key', () => {
    assertCelError('{decimal("1"): 1}')
    assert.throws(() => new Environment().registerVariable('m', 'map<decimal, int>'), /a map's key is int, uint, bool, string or an enum/)
    assert.throws(() => new Environment().registerFunction('prices(): map<decimal, string>', () => new Map()), /a map's key is int, uint, bool, string or an enum/)
    assert.throws(() => new Environment().registerFunction('at(list<map<timestamp, int>>): int', () => 0n), /a map's key is int, uint, bool, string or an enum/)
  })
  it('charges the string it reads', () => {
    const env = new Environment({ limits: { maxCost: 1000 } }).registerVariable('s', 'string')
    assert.throws(() => env.run('decimal(s)', { s: '1'.repeat(5000) }), /cost limit/)
  })
  it('reads a string in time of its length, whatever zeros it holds', () => {
    const env = new Environment({ limits: { maxCost: 10_000_000 } }).registerVariable('s', 'string')
    const t = performance.now()
    assert.throws(() => env.run('decimal(s)', { s: '1' + '0'.repeat(1_000_000) + '1' }), /more than 100 significant digits/)
    assert.equal(env.run('decimal(s) == decimal("1e-1000000")', { s: '0.' + '0'.repeat(999_999) + '1' }), true)
    assert.throws(() => env.run('decimal(s)', { s: '1' + '0'.repeat(1_000_000) }), /decimal overflow/)
    assert.ok(performance.now() - t < 1000)
  })
  it('works in time of no more than its digits, whatever its exponent', () => {
    const env = new Environment({ limits: { maxCost: 1_000_000 } })
    const t = performance.now()
    assert.equal(env.run('lists.range(10000).map(i, decimal("1e3000") / decimal("3e-3000") + decimal("1e-6000") - decimal("7e-6100") * 3).size()'), 10000n)
    assert.ok(performance.now() - t < 2000)
  })
  it('reaches a custom function and the host as its string', () => {
    const env = new Environment().registerFunction('show(decimal): string', d => `[${typeof d}:${d}]`)
    assert.equal(env.run('show(decimal("1.50") * 2)'), '[string:3]')
    assert.deepEqual(env.run('[decimal("1"), decimal("2")]'), ['1', '2'])
    assert.deepEqual({ ...run('optional.of(decimal("0.5"))') }, { __celOptional: true, value: '0.5' })
  })
  it('converts what the host gets once a part, however many places share it', () => {
    const env = new Environment({ limits: { maxCost: 1000 } }).registerFunction('sink(dyn): int', () => 0n)
    const shared = '[decimal("1")]' + '.map(x, [x, x])'.repeat(24)
    let t = performance.now()
    const out = env.run(shared)
    assert.ok(performance.now() - t < 1000)
    assert.equal(out[0][0][0][0][0], out[0][0][0][0][1])
    t = performance.now()
    assert.equal(env.run(`sink(${shared})`), 0n)
    assert.ok(performance.now() - t < 1000)
  })
  it('makes a value nested past the call stack an EvaluationError where it converts one for a custom function', () => {
    const env = new Environment().registerFunction('sink(dyn): int', () => 0n)
    let deep = []
    for (let i = 0; i < 200000; i++) deep = [deep]
    assert.throws(() => env.run('cel.bind(d, decimal("1"), sink(x))', { x: deep }), EvaluationError)
  })
  it('behind dyn, is refused where the checker typed the arithmetic of another number', () => {
    const env = new Environment().registerVariable('x', 'dyn')
    assert.equal(env.check('dyn(decimal("1.5")) + 1'), 'int')
    assert.throws(() => env.run('dyn(decimal("1.5")) + 1'), /no such overload/)
    assert.throws(() => env.run('x * 2.0', { x: 1n }), /no such overload/)
    assert.equal(env.run('x + 1', { x: 1n }), 2n)
    assert.equal(env.run('dyn(5u) + 1u'), 6n)
    assert.equal(env.run('dyn(decimal("1.5")) + decimal("1")'), '2.5')
    assert.equal(run('dyn(decimal("1.5")) + 1'), '2.5')
  })
  it('is an error value where it fails, absorbed as errors are', () => {
    assertCel('decimal("x") == decimal("1") || true', true)
    assert.throws(() => run('decimal("1") / 0'), EvaluationError)
  })
})
