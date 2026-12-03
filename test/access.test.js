import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../src/index.js'

const customer = { credit: 10.5, id: 'a' }

describe('an object of the activation is read by its own properties only', () => {
  it('refuses inherited ones', () => {
    assert.throws(() => run('customer.toString', { customer }), /no such field: 'toString'/)
    assert.throws(() => run('customer.hasOwnProperty', { customer }), /no such field/)
    assert.throws(() => run('customer["toString"]', { customer }), /no such key/)
    assert.equal(run('"toString" in customer', { customer }), false)
    assert.equal(run('has(customer.toString)', { customer }), false)
    assert.equal(run('customer?.toString.hasValue()', { customer }), false)
  })

  it('refuses the length of a list as a field', () => {
    assert.throws(() => run('orders.length', { orders: [1n] }), /cannot select field 'length' from list/)
  })

  it('does not expose the inside of a timestamp', () => {
    assert.throws(() => run('timestamp("2026-01-01T00:00:00Z").ms'), /cannot select/)
  })

  it('reads an own field that is undefined as absent', () => {
    assert.equal(run('has(a.x)', { a: { x: undefined } }), false)
  })
})

describe('an object of the activation is a map', () => {
  it('by index, in, size and iteration', () => {
    assert.equal(run('customer["credit"]', { customer }), 10.5)
    assert.equal(run('"credit" in customer', { customer }), true)
    assert.equal(run('size(customer)', { customer }), 2n)
    assert.deepEqual(run('customer.map(k, k)', { customer }), ['credit', 'id'])
    assert.equal(run('type(customer)', { customer }), 'map')
  })

  it('equal to a map of the same entries', () => {
    assert.equal(run('customer == {"credit": 10.5, "id": "a"}', { customer }), true)
    assert.equal(run('{"id": "a", "credit": 10.5} == customer', { customer }), true)
    assert.equal(run('customer == {"credit": 10.5}', { customer }), false)
  })
})

describe('a Map is looked up by its own has and get', () => {
  class Defaulting extends Map {
    has() { return true }
    get(k) { return super.get(k) ?? 0 }
  }

  it('so a subclass may give every key a value', () => {
    const counters = new Defaulting([['qty', 50]])
    assert.equal(run('counters.qty', { counters }), 50)
    assert.equal(run('counters.nope', { counters }), 0)
    assert.equal(run('counters["nope"]', { counters }), 0)
  })

  it('a key of another numeric type equal to one of its keys finds it', () => {
    assert.equal(run('{1: "a"}[1.0]'), 'a')
    assert.equal(run('{1: "a"}[1u]'), 'a')
    assert.throws(() => run('{1: "a"}[1.5]'), /no such key/)
  })
})

describe('unbound variables', () => {
  it('are an error', () => {
    assert.throws(() => run('x + 1'), /no such variable: 'x'/)
  })

  it('which a logical operator absorbs, as CEL\'s errors are', () => {
    assert.equal(run('x || true'), true)
    assert.equal(run('x && false'), false)
  })

  it('null is bound', () => {
    assert.equal(run('x == null', { x: null }), true)
  })
})

describe('errors on either side of !=', () => {
  it('are the result', () => {
    assert.throws(() => run('1 / 0 != 0'), /division by zero/)
    assert.throws(() => run('0 != 1 / 0'), /division by zero/)
  })
})

describe('optional value() and or()', () => {
  it('unwrap and fall back', () => {
    assert.equal(run('optional.of(1).value()'), 1n)
    assert.throws(() => run('optional.none().value()'), /no value/)
    assert.equal(run('optional.none().or(optional.of(2)).value()'), 2n)
    assert.equal(run('optional.of(1).or(optional.of(2)).value()'), 1n)
  })
})
