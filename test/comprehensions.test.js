import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { run, Environment } from '../src/index.js'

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
