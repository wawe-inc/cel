import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertCel, assertCelError } from './helpers.js'
import { Environment } from '../src/index.js'

describe('int64 overflow detection', () => {
  describe('addition overflow', () => {
    it('INT64_MAX + 1 overflows', () => assertCelError('9223372036854775807 + 1'))
    it('INT64_MAX + INT64_MAX overflows', () => assertCelError('9223372036854775807 + 9223372036854775807'))
    it('just under max is fine', () => assertCel('9223372036854775806 + 1', 9223372036854775807n))
    it('INT64_MAX + (1 + 0) overflows, the inner sum folded', () =>
      assertCelError('9223372036854775807 + (1 + 0)'))
  })

  describe('subtraction overflow', () => {
    it('INT64_MIN - 1 overflows', () => assertCelError('-9223372036854775808 - 1'))
    it('just above min is fine', () => assertCel('-9223372036854775807 - 1', -9223372036854775808n))
  })

  describe('multiplication overflow', () => {
    it('INT64_MAX * 2 overflows', () => assertCelError('9223372036854775807 * 2'))
    it('large * large overflows', () => assertCelError('4611686018427387904 * 4'))
  })

  describe('modulo overflow', () => {
    it('INT64_MIN % -1 overflows, as a literal too', () => {
      assertCelError('-9223372036854775808 % -1')
      assertCelError('x % -1', { x: -9223372036854775808n })
    })
  })

  describe('negation overflow', () => {
    // -INT64_MIN = 2^63 which exceeds INT64_MAX
    it('-(INT64_MIN) overflows', () => assertCelError('x * -1', { x: -9223372036854775808n }))
  })

  describe('a uint through dyn()', () => {
    it('stays a uint, held to its range', () => {
      assertCel('type(dyn(1u)) == uint', true)
      assertCelError('dyn(1u) - dyn(2u)')
      assertCel('dyn(18446744073709551615u) / dyn(1u)', 18446744073709551615n)
      assertCel('dyn(18446744073709551615u) % dyn(2u)', 1n)
      assertCelError('dyn(5u) % dyn(0u)')
    })

    it('stays a uint when it is a variable declared uint, and one out of range is refused', () => {
      const env = new Environment().registerVariable('u', 'uint')
      assert.equal(env.run('type(dyn(u)) == uint', { u: 1n }), true)
      assert.throws(() => env.run('dyn(u) - dyn(2u)', { u: 1n }), /unsigned integer overflow/)
      assert.equal(env.run('dyn(u)', { u: 18446744073709551615n }), 18446744073709551615n)
      assert.throws(() => env.run('dyn(u)', { u: -1n }), /negative/)
    })
  })

  describe('overflow absorbed by short-circuit', () => {
    it('false && overflow → false', () => assertCel('false && (9223372036854775807 + 1 == 0)', false))
    it('true || overflow → true', () => assertCel('true || (9223372036854775807 + 1 == 0)', true))
  })

  describe('normal int64 values', () => {
    it('max int64', () => assertCel('9223372036854775807', 9223372036854775807n))
    it('min int64', () => assertCel('-9223372036854775808', -9223372036854775808n))
    it('zero', () => assertCel('0', 0n))
    it('large multiplication within range', () => assertCel('1000000000 * 1000000000', 1000000000000000000n))
  })
})
