import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../src/index.js'

const account = { equity: 10.5, id: 'a' }

describe('an object of the activation is read by its own properties only', () => {
  it('refuses inherited ones', () => {
    assert.throws(() => run('account.toString', { account }), /no such field: 'toString'/)
    assert.throws(() => run('account.hasOwnProperty', { account }), /no such field/)
    assert.throws(() => run('account["toString"]', { account }), /no such key/)
    assert.equal(run('"toString" in account', { account }), false)
    assert.equal(run('has(account.toString)', { account }), false)
    assert.equal(run('account?.toString.hasValue()', { account }), false)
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
    assert.equal(run('account["equity"]', { account }), 10.5)
    assert.equal(run('"equity" in account', { account }), true)
    assert.equal(run('size(account)', { account }), 2n)
    assert.deepEqual(run('account.map(k, k)', { account }), ['equity', 'id'])
    assert.equal(run('type(account)', { account }), 'map')
  })

  it('equal to a map of the same entries', () => {
    assert.equal(run('account == {"equity": 10.5, "id": "a"}', { account }), true)
    assert.equal(run('{"id": "a", "equity": 10.5} == account', { account }), true)
    assert.equal(run('account == {"equity": 10.5}', { account }), false)
  })
})

describe('a Map is looked up by its own has and get', () => {
  class Defaulting extends Map {
    has() { return true }
    get(k) { return super.get(k) ?? 0 }
  }

  it('so a subclass may give every key a value', () => {
    const captured = new Defaulting([['qty', 50]])
    assert.equal(run('captured.qty', { captured }), 50)
    assert.equal(run('captured.nope', { captured }), 0)
    assert.equal(run('captured["nope"]', { captured }), 0)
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
