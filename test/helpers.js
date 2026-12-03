// Test helpers for CEL-VM test suites

import assert from 'node:assert/strict'
import { run, Environment, CheckError } from '../src/index.js'
import { parseType } from '../src/types.js'

/**
 * Evaluate a CEL expression with optional variable bindings.
 * Returns the result value.
 */
export function cel(expr, vars) {
  return run(expr, vars)
}

/**
 * Assert that a CEL expression evaluates to the expected value.
 * Handles BigInt comparison automatically.
 *
 * The type checker is held to what the expression evaluated to: where it accepts the expression,
 * the value must be of the type it gave. It may refuse one that evaluates, as CEL's checker does.
 */
export function assertCel(expr, expected, vars) {
  const result = cel(expr, vars)
  assert.deepStrictEqual(result, expected,
    `CEL: ${expr}\n  expected: ${JSON.stringify(expected, bigIntReplacer)}\n  got:      ${JSON.stringify(result, bigIntReplacer)}`)
  assertTypeHolds(expr, result)
}

/**
 * Assert that evaluating a CEL expression throws an error.
 */
export function assertCelError(expr, vars) {
  assert.throws(() => cel(expr, vars), `Expected error for: ${expr}`)
}

const permissive = new Environment()

function assertTypeHolds(expr, value) {
  let type
  try {
    type = permissive.check(expr)
  } catch (e) {
    if (e instanceof CheckError) return
    throw e
  }
  assert.ok(conforms(parseType(type), value),
    `checker said ${type} for ${expr}, which evaluated to ${JSON.stringify(value, bigIntReplacer)}`)
}

function conforms(t, v) {
  switch (t.kind) {
    case 'dyn':       return true
    case 'null_type': return v === null
    case 'bool':      return typeof v === 'boolean'
    case 'int':
    case 'uint':      return typeof v === 'bigint'
    case 'double':    return typeof v === 'number'
    case 'string':    return typeof v === 'string'
    case 'bytes':     return v instanceof Uint8Array
    case 'type':      return typeof v === 'string'
    case 'timestamp': return v !== null && typeof v === 'object' && v.__celTimestamp === true
    case 'duration':  return v !== null && typeof v === 'object' && v.__celDuration === true
    // a decimal reaches the host as its string
    case 'decimal':   return typeof v === 'string'
    case 'optional':  return v !== null && typeof v === 'object' && v.__celOptional === true &&
      (v.value === undefined || conforms(t.of, v.value))
    case 'list':      return Array.isArray(v) && v.every(e => conforms(t.elem, e))
    case 'map':       return v instanceof Map && [...v].every(([k, e]) => conforms(t.key, k) && conforms(t.value, e))
    default:          return false
  }
}

function bigIntReplacer(_, v) {
  return typeof v === 'bigint' ? `${v}n` : v
}
