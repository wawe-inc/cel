import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Environment, EnvironmentError, EvaluationError } from '../src/index.js'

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
    // one costs about 1,600: two would pass the limit together
    const tight = limited(3_000)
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
