import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertCel, assertCelError, cel } from '../helpers.js'
import { compile } from '../../src/index.js'
import { decode, OP } from '../../src/bytecode.js'

describe('arithmetic', () => {
  it('1 + 1', () => assertCel('1 + 1', 2n))
  it('2 * 3', () => assertCel('2 * 3', 6n))
  it('10 - 3', () => assertCel('10 - 3', 7n))
  it('8 / 2', () => assertCel('8 / 2', 4n))
  it('7 % 3', () => assertCel('7 % 3', 1n))
  it('2 + 3 * 4', () => assertCel('2 + 3 * 4', 14n))
  it('(2 + 3) * 4', () => assertCel('(2 + 3) * 4', 20n))
  it('-5', () => assertCel('-5', -5n))
  it('-5 + 3', () => assertCel('-5 + 3', -2n))
  it('1.5 + 2.5', () => assertCel('1.5 + 2.5', 4.0))
  it('2.0 * 3.0', () => assertCel('2.0 * 3.0', 6.0))
  it('10.0 / 4.0', () => assertCel('10.0 / 4.0', 2.5))
  it('1 + 1 + 1', () => assertCel('1 + 1 + 1', 3n))
  it('1 + 1 - 1', () => assertCel('1 + 1 - 1', 1n))
  it('0.333 + 0.333', () => assertCel('0.333 + 0.333', 0.666))
  it('10 - 3 + 2', () => assertCel('10 - 3 + 2', 9n))
  it('-(1 + 2)', () => assertCel('-(1 + 2)', -3n))
  it('string concat', () => assertCel('"hello" + " " + "world"', 'hello world'))
  it('string concat two', () => assertCel('"a" + "b"', 'ab'))
  it('int + float is type error', () => assertCelError('1 + 1.0'))
  it('division by zero throws', () => assertCelError('1 / 0'))
})

// Decode compiled bytecode and return the list of opcodes emitted.
function opcodesOf(src, vars) {
  const bytes = compile(src, { cache: false })
  const { opcodes } = decode(bytes)
  return Array.from(opcodes)
}

describe('constant folding', () => {
  it('folds operators of literals to one constant, however deep', () => {
    for (const src of ['1.5 + 2.5 * 3.0', '(1.5 + 2.5) * (3.0 + 4.0)', '9223372036854775806 + (1 + 0)', '-(2 * 3) + 1', '!(1 == 1)']) {
      assert.deepEqual(opcodesOf(src), [OP.PUSH_CONST, OP.RETURN], src)
    }
    assert.strictEqual(cel('1.5 + 2.5 * 3.0'), 9.0)
    assert.strictEqual(cel('(1.5 + 2.5) * (3.0 + 4.0)'), 28.0)
    assert.strictEqual(cel('9223372036854775806 + (1 + 0)'), 9223372036854775807n)
    assert.strictEqual(cel('(1.5 + 2.5 * 3.0) + x', { x: 1.0 }), 10.0)
  })

  it('leaves an operation that fails to the evaluation', () => {
    for (const src of ['9223372036854775807 + 1', '-9223372036854775808 % -1', '(-9223372036854775807 - 1) % -1', '-(-9223372036854775807 - 1)', '1 / (2 - 2)']) {
      assert.throws(() => cel(src), /overflow|division by zero/, src)
    }
  })

  it('compiles an operand that is no literal as it is', () => {
    assert.ok(opcodesOf('x + 1.0').includes(OP.ADD))
    assert.ok(opcodesOf('x * (60 * 60 * 24)').includes(OP.MUL))
  })
})
