// CEL-VM dispatch loop
//
// Plain function (not a class) for V8 JIT friendliness.
// Flat while/switch with integer-indexed variable lookups — no dynamic
// property access in the hot path.
//
// Comprehension variables live in a locals array sized by the program: LOAD_LOCAL and
// STORE_LOCAL read and write a slot, so nested loops keep their variables apart.

import { compilePattern, regexMatch, regexReplace, regexExtract, regexExtractAll, RegexError } from './regex.js'
import { locate, codeOf, EVALUATION_CODES } from './errors.js'
import { OP, BUILTIN } from './bytecode.js'
import * as D from './decimal.js'
import { Decimal, DecimalError } from './decimal.js'
import { parseType, TypeParseError } from './types.js'

// The dispatch loops switch on integer literals, each named in a comment that a test holds to OP: JavaScriptCore makes
// a jump table only of literal labels, and otherwise compares the opcode with label after label, so that every case
// added slowed every instruction; V8 makes one of literals or constants. callBuiltin keeps `case BUILTIN.X`: with a
// jump table there, the built-ins far down it ran faster, but `contains`, its first, a third slower under Bun.

// ---------------------------------------------------------------------------
// EvaluationError
// ---------------------------------------------------------------------------

// An evaluation error has no frames: the VM's own would tell a host nothing of its expression, and capturing them was
// most of what a failing evaluation cost (2 µs of 2.4 under Node). Where Error.stackTraceLimit cannot be set (frozen
// intrinsics) the stack is the engine's.
const FRAMELESS = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')?.writable === true

// an error made as an evaluation error is, without frames where it can be
const PROBE = (() => {
  const limit = Error.stackTraceLimit
  if (FRAMELESS) Error.stackTraceLimit = 0
  const e = new Error('m')
  if (FRAMELESS) Error.stackTraceLimit = limit
  e.name = 'N'
  return e
})()
// V8 writes the stack of an error without frames as its name and message when it is first read; JavaScriptCore writes
// none, so there the error is given one, which costs as much again under V8
const NAMED_STACK = FRAMELESS && PROBE.stack === 'N: m'
// JavaScriptCore gives an error whose frames it captured a `line` of its own, where in the VM's source it was made,
// which enableDebug()'s line stands for: set to undefined there, as a property more of an error's own costs
const NATIVE_LINE = 'line' in PROBE

// the stack an error without frames has, not enumerable, as the engine's own is not
function frameless(e) {
  Object.defineProperty(e, 'stack', { value: `EvaluationError: ${e.message}`, writable: true, configurable: true, enumerable: false })
}

export class EvaluationError extends Error {
  constructor(msg, instrIndex = -1) {
    // the limit is put back however super() ends, as the stack running out there would leave it 0 for the process; a
    // host that froze Error after this module loaded makes setting it throw, and the stack the engine's
    const limit = Error.stackTraceLimit
    let set = false
    if (FRAMELESS) try { Error.stackTraceLimit = 0; set = true } catch {}
    try {
      super(msg)
    } finally {
      if (set) Error.stackTraceLimit = limit
    }
    if (set && !NAMED_STACK) frameless(this)
    this.name = 'EvaluationError'
    this.code = codeOf(msg, EVALUATION_CODES, 'invalid_argument')
    this.instrIndex = instrIndex
    if ((NATIVE_LINE || !set) && 'line' in this) this.line = undefined
  }
}

// ---------------------------------------------------------------------------
// Type checking helpers (used in hot path — kept as simple functions)
// ---------------------------------------------------------------------------

function isInt(v)    { return typeof v === 'bigint' }
function isNum(v)    { return typeof v === 'number' }
function isStr(v)    { return typeof v === 'string' }
function isBool(v)   { return typeof v === 'boolean' }
function isList(v)   { return Array.isArray(v) }
function isMap(v)    { return v instanceof Map }
function isBytes(v)  { return v instanceof Uint8Array }
// A timestamp or a duration is { ms, ns }: whole milliseconds, floored, and the nanoseconds past them, 0 to
// 999,999, which a host may leave out. One of the activation is taken only within the range the VM makes them in,
// so one forged from data (JSON can spell the marker) cannot take a date function out of range.
function isTimestamp(v) {
  return v !== null && typeof v === 'object' && v.__celTimestamp === true &&
    Number.isInteger(v.ms) && v.ms >= MIN_TS_MS && v.ms <= MAX_TS_MS && validNs(v.ns)
}
function isDuration(v) {
  return v !== null && typeof v === 'object' && v.__celDuration === true &&
    Number.isInteger(v.ms) && v.ms >= MIN_DUR_MS && v.ms <= MAX_DUR_MS && validNs(v.ns) &&
    (v.ms > MIN_DUR_MS || nsOf(v) > 0)
}
function validNs(ns) {
  return ns === undefined || (Number.isInteger(ns) && ns >= 0 && ns < 1000000)
}
function nsOf(v) {
  return v.ns === undefined ? 0 : v.ns
}
// An optional and an error are of classes of the VM's own, which no data can make: an object of the activation with
// the same properties is a map. The host is given an optional as { __celOptional: true, value }.
class Optional {
  constructor(value) { this.__celOptional = true; this.value = value }
}
class ErrorValue {
  constructor(message, instrIndex) { this.message = message; this._instrIndex = instrIndex }
}
function isOpt(v)    { return v instanceof Optional }
function isError(v)  { return v instanceof ErrorValue }

// The instruction running, which an error takes as where it arose: the dispatch loops set it as each begins, through
// a constant of their own, which JavaScriptCore writes a tenth of a loop's pass faster than a variable of the module.
// A check after every instruction instead read a property of whatever object was on top, and took 40% of a pass.
const errAt = { pc: -1 }

function celError(msg) { return new ErrorValue(msg, errAt.pc) }

const QUOTE_ESCAPES = {
  '\\': '\\\\', '"': '\\"', '\x07': '\\a', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v',
}

// Any other object of the activation is a struct: a map keyed by its own properties. Inherited ones are not
// there, so nothing of a prototype can be read.
function isStruct(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map) &&
    !(v instanceof Uint8Array) && !(v instanceof Decimal) && v.__celTimestamp !== true && v.__celDuration !== true &&
    !(v instanceof Optional) && !(v instanceof ErrorValue) && !(v instanceof Iter)
}

// What a value counts for in the cost of an evaluation: the length of a string, a list or bytes, the size of a map.
function sizeOf(v) {
  if (typeof v === 'string') return v.length
  // a decimal, compared or added, is the operand most often here
  if (v instanceof Decimal) return 0
  if (Array.isArray(v) || v instanceof Uint8Array) return v.length
  if (v instanceof Map) return v.size
  if (isStruct(v)) return Object.keys(v).length
  return 0
}

function costExceeded(maxCost, pc) {
  const e = new EvaluationError(`cost limit exceeded (max ${maxCost})`, pc)
  e.cost = maxCost
  return e
}

// What a custom function last threw, and what the evaluation had spent where it threw it, which evaluateMetered()
// gives its meter; the error is the host's, so it reaches the caller as it is
let hostThrown = Symbol('none')
let hostErrorCost = 0

// What an error the VM priced had spent where it arose (-1 where that is unknown), which evaluateMetered() gives its
// meter: one from within a builtin, as far as it had got
let pricedError = null
let pricedCost = -1

// The cost a builtin or a deep comparison may still spend, set by the dispatch loop before it calls one: work
// that grows with what it reads (equality of nested lists, a joined or replaced string) is charged as it goes,
// so it stops at the limit instead of after it. Only a custom function re-enters the VM inside these, and
// callCustom puts back what was spent before it ran, so one global serves.
let budget = Infinity
let spent = 0
let budgetMax = Infinity

function charge(n) {
  if ((spent += n) > budget) throw costExceeded(budgetMax, -1)
}

// A value as an error message may name it: a scalar as itself, anything else by its type, which no object of
// the activation can make throw (one without a prototype has no toString)
function show(v) {
  const t = typeof v
  if (t === 'string') return v.length > 64 ? v.slice(0, 64) + '…' : v
  if (t === 'bigint' || t === 'number' || t === 'boolean' || v === null) return String(v)
  return celTypeName(v)
}

const MISSING = Symbol('missing')

// An element of a list literal written `?x`: an instance of a class no data can construct, so only such an
// element is unwrapped (or dropped, for none), and an optional the list merely holds stays one.
class OptElem {
  constructor(value) { this.value = value }
}

// The list filter and map build, appended to in place: only ACCUM_LIST makes one, so no list of the activation
// is ever appended to; and the map transformMap builds, which only ACCUM_MAP makes
class Accum {
  constructor() { this.items = [] }
}

class AccumMap {
  constructor() { this.items = new Map() }
}

// The iterator of a comprehension; ITER_NEXT takes only one of these, so no value of the activation is advanced
class Iter {
  // keys null: a list's, counted; listed: how many keys or values were listed whole, which ITER_INIT charges
  constructor(keys, values, listed) { this.keys = keys; this.values = values; this.idx = 0; this.listed = listed }
}

// Searches for a pattern longer than this go by KMP, in time linear in what they read: native searches may take
// time of the text's length times the pattern's.
const LONG_PATTERN = 32

function kmpSearch(s, p, from, last) {
  const next = new Int32Array(p.length)
  for (let i = 1, k = 0; i < p.length; i++) {
    while (k > 0 && p.charCodeAt(i) !== p.charCodeAt(k)) k = next[k - 1]
    if (p.charCodeAt(i) === p.charCodeAt(k)) k++
    next[i] = k
  }
  let found = -1
  for (let i = from, k = 0; i < s.length; i++) {
    while (k > 0 && s.charCodeAt(i) !== p.charCodeAt(k)) k = next[k - 1]
    if (s.charCodeAt(i) === p.charCodeAt(k)) k++
    if (k === p.length) {
      found = i - p.length + 1
      if (!last) return found
      k = next[k - 1]
    }
  }
  return found
}

function findFirst(s, p, from = 0) {
  return p.length <= LONG_PATTERN ? s.indexOf(p, from) : kmpSearch(s, p, from, false)
}

function findLast(s, p) {
  return p.length <= LONG_PATTERN ? s.lastIndexOf(p) : kmpSearch(s, p, 0, true)
}

function splitBy(s, sep) {
  if (sep.length <= LONG_PATTERN) return s.split(sep)
  const parts = []
  let from = 0
  for (let i = findFirst(s, sep); i !== -1; i = findFirst(s, sep, from)) {
    parts.push(s.slice(from, i))
    from = i + sep.length
  }
  parts.push(s.slice(from))
  return parts
}
const NONE = Object.freeze(new Optional(undefined))

function structGet(o, key) {
  if (typeof key !== 'string' || !Object.hasOwn(o, key)) return MISSING
  const v = o[key]
  return v === undefined ? MISSING : v
}

function structKeys(o) {
  return Object.keys(o).filter(k => o[k] !== undefined)
}

// a key of another numeric type equal to one of the map's is found, as CEL's equality has them equal: an int or
// a uint key is a BigInt, a double one a number, so each has one other spelling to try
function mapGet(m, key) {
  // an entry the host left undefined is none, as a field is (see structGet)
  const v = m.has(key) ? m.get(key) : undefined
  if (v !== undefined) return v
  if (typeof key === 'number') {
    if (Number.isInteger(key)) {
      const k = BigInt(key)
      const w = m.has(k) ? m.get(k) : undefined
      if (w !== undefined) return w
    }
  } else if (typeof key === 'bigint') {
    const k = Number(key)
    const w = BigInt(k) === key && m.has(k) ? m.get(k) : undefined
    if (w !== undefined) return w
  }
  return MISSING
}

// ---------------------------------------------------------------------------
// Celtype helpers
// ---------------------------------------------------------------------------

function celTypeName(v) {
  if (v === null)            return 'null_type'
  if (isBool(v))             return 'bool'
  if (isInt(v))              return 'int'
  if (isNum(v))              return 'double'
  if (isStr(v))              return 'string'
  if (isBytes(v))            return 'bytes'
  if (isList(v))             return 'list'
  if (isMap(v))              return 'map'
  if (isStruct(v))           return 'map'
  if (isTimestamp(v))         return 'google.protobuf.Timestamp'
  if (isDuration(v))          return 'google.protobuf.Duration'
  if (isOpt(v))              return 'optional_type'
  if (v instanceof Decimal)  return 'decimal'
  return 'unknown'
}

// ---------------------------------------------------------------------------
// Int64/Uint64 range constants
// ---------------------------------------------------------------------------

const INT64_MIN  = -(2n ** 63n)
const INT64_MAX  = 2n ** 63n - 1n
const UINT64_MAX = 2n ** 64n - 1n

function checkIntOverflow(v) {
  if (v < INT64_MIN || v > INT64_MAX) return celError('integer overflow')
  return v
}

function checkUintOverflow(v) {
  if (v < 0n || v > UINT64_MAX) return celError(`unsigned integer overflow: ${v}`)
  return v
}

// ---------------------------------------------------------------------------
// Timestamp/Duration range constants
// ---------------------------------------------------------------------------
const MIN_TS_MS = -62135596800000   // 0001-01-01T00:00:00Z
const MAX_TS_MS = 253402300799999   // 9999-12-31T23:59:59.999Z
// a duration within ±315,576,000,000.999999999s, as protobuf's Duration and cel-spec have it: the greatest is these
// milliseconds and 999,999 ns past them, the least these and 1 ns past them
const MAX_DUR_MS = 315576000000999
const MIN_DUR_MS = -315576000001000

// ---------------------------------------------------------------------------
// Arithmetic helpers
// ---------------------------------------------------------------------------

function celAdd(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) return checkIntOverflow(a + b)
  if (isNum(a) && isNum(b)) return a + b
  if (isStr(a) && isStr(b)) return a + b
  if (isList(a) && isList(b)) return [...a, ...b]
  if (isBytes(a) && isBytes(b)) {
    const result = new Uint8Array(a.length + b.length)
    result.set(a)
    result.set(b, a.length)
    return result
  }
  if (a instanceof Decimal || b instanceof Decimal) return decimalArith('+', a, b)
  if (isTimestamp(a) && isDuration(b)) return timeSum(a, b, 1, true)
  if (isDuration(a) && isTimestamp(b)) return timeSum(b, a, 1, true)
  if (isDuration(a) && isDuration(b)) return timeSum(a, b, 1, false)
  return celError(`no such overload: ${celTypeName(a)} + ${celTypeName(b)}`)
}

function celSub(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) return checkIntOverflow(a - b)
  if (isNum(a) && isNum(b)) return a - b
  if (a instanceof Decimal || b instanceof Decimal) return decimalArith('-', a, b)
  if (isTimestamp(a) && isDuration(b)) return timeSum(a, b, -1, true)
  if (isTimestamp(a) && isTimestamp(b)) {
    // any two timestamps are within a duration of one another
    const [ms, ns] = carry(a.ms - b.ms, nsOf(a) - nsOf(b))
    return { __celDuration: true, ms, ns }
  }
  if (isDuration(a) && isDuration(b)) return timeSum(a, b, -1, false)
  return celError(`no such overload: ${celTypeName(a)} - ${celTypeName(b)}`)
}

function carry(ms, ns) {
  if (ns >= 1000000) return [ms + 1, ns - 1000000]
  if (ns < 0) return [ms - 1, ns + 1000000]
  return [ms, ns]
}

// t ± d, a timestamp or a duration as t is
function timeSum(t, d, sign, timestamp) {
  const [ms, ns] = carry(t.ms + sign * d.ms, nsOf(t) + sign * nsOf(d))
  if (timestamp) {
    if (ms < MIN_TS_MS || ms > MAX_TS_MS) return celError('timestamp overflow')
    return { __celTimestamp: true, ms, ns }
  }
  if (ms < MIN_DUR_MS || ms > MAX_DUR_MS || (ms === MIN_DUR_MS && ns === 0)) return celError('duration overflow')
  return { __celDuration: true, ms, ns }
}

function celMul(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) return checkIntOverflow(a * b)
  if (isNum(a) && isNum(b)) return a * b
  if (a instanceof Decimal || b instanceof Decimal) return decimalArith('*', a, b)
  return celError(`no such overload: ${celTypeName(a)} * ${celTypeName(b)}`)
}

function celDiv(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) {
    if (b === 0n) return celError('division by zero')
    return checkIntOverflow(a / b)
  }
  if (isNum(a) && isNum(b)) return a / b
  if (a instanceof Decimal || b instanceof Decimal) return decimalArith('/', a, b)
  return celError(`no such overload: ${celTypeName(a)} / ${celTypeName(b)}`)
}

function celMod(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) {
    if (b === 0n) return celError('modulo by zero')
    // the one quotient past int64, which cel-go reports for % as for /
    if (a === INT64_MIN && b === -1n) return celError('integer overflow')
    return a % b
  }
  if (a instanceof Decimal || b instanceof Decimal) return decimalArith('%', a, b)
  return celError(`no such overload: ${celTypeName(a)} % ${celTypeName(b)}`)
}

// The decimal extension's arithmetic, where an operand is a decimal: with a decimal or an int it is exact, with a
// double it is the double's
function decimalArith(op, a, b) {
  try {
    const x = a instanceof Decimal ? a : isInt(a) ? D.fromBigInt(a) : isNum(a) ? decimalOfDouble(a) : null
    const y = b instanceof Decimal ? b : isInt(b) ? D.fromBigInt(b) : isNum(b) ? decimalOfDouble(b) : null
    if (x === null || y === null) return celError(`no such overload: ${celTypeName(a)} ${op} ${celTypeName(b)}`)
    switch (op) {
      case '+': return D.add(x, y)
      case '-': return D.sub(x, y)
      case '*': return D.mul(x, y)
      case '/': return D.div(x, y)
      default:  return D.mod(x, y)
    }
  } catch (e) {
    if (e instanceof DecimalError) return celError(e.message)
    throw e
  }
}

// How a decimal compares with a number: -1, 0 or 1, NaN against a NaN, null against anything else
function decimalCompare(a, b) {
  if (isNum(a) || isNum(b)) {
    if (!isNumber(a) || !isNumber(b)) return null
    if (Number.isNaN(a) || Number.isNaN(b)) return NaN
    // a decimal is finite: it lies between the infinities
    if (a === Infinity || b === -Infinity) return 1
    if (a === -Infinity || b === Infinity) return -1
  }
  const x = a instanceof Decimal ? a : isInt(a) ? D.fromBigInt(a) : isNum(a) ? decimalOfDouble(a) : null
  const y = b instanceof Decimal ? b : isInt(b) ? D.fromBigInt(b) : isNum(b) ? decimalOfDouble(b) : null
  return x === null || y === null ? null : D.compare(x, y)
}

// A double as a decimal: of one the expression writes, worked out once for the program it is in and kept as long as
// the program is, as a decimal is never changed; of one it computes, on each call
function decimalOfDouble(x) {
  const program = evaluating
  if (program === null) return D.fromDouble(x)
  let literals = program.doubles
  if (literals === null) {
    literals = program.doubles = new Map()
    for (const c of program.consts) if (typeof c === 'number') literals.set(c, null)
  }
  let d = literals.get(x)
  if (d === undefined) return D.fromDouble(x)
  if (d === null) literals.set(x, d = D.fromDouble(x))
  return d
}

// Arithmetic the checker found to be of uints: both operands are, whether or not evaluation has them marked
function celUintArith(op, a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  // a decimal behind dyn takes the decimal extension's arithmetic
  if (a instanceof Decimal || b instanceof Decimal) {
    return decimalArith({ [OP.ADD_UINT]: '+', [OP.SUB_UINT]: '-', [OP.MUL_UINT]: '*', [OP.DIV_UINT]: '/' }[op] ?? '%', a, b)
  }
  if (!isInt(a) || !isInt(b) || a < 0n || b < 0n) return celError(`no such overload: ${show(a)} and ${show(b)} as uint`)
  switch (op) {
    case 52 /* ADD_UINT */: return checkUintOverflow(a + b)
    case 53 /* SUB_UINT */: return checkUintOverflow(a - b)
    case 54 /* MUL_UINT */: return checkUintOverflow(a * b)
    case 55 /* DIV_UINT */: return b === 0n ? celError('division by zero') : a / b
    default:          return b === 0n ? celError('modulo by zero') : a % b
  }
}

function celNeg(a) {
  if (isError(a)) return a
  if (isInt(a)) return checkIntOverflow(-a)
  if (isNum(a)) return -a
  if (a instanceof Decimal) return D.neg(a)
  if (isDuration(a)) {
    const ns = nsOf(a)
    return ns === 0 ? { __celDuration: true, ms: -a.ms, ns: 0 } : { __celDuration: true, ms: -a.ms - 1, ns: 1000000 - ns }
  }
  return celError(`no such overload: -${celTypeName(a)}`)
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

function celEq(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  if (isOpt(a) || isOpt(b)) {
    if (!isOpt(a) || !isOpt(b)) return false
    if (a.value === undefined || b.value === undefined) return a.value === b.value
    return celEq(a.value, b.value)
  }
  if (isInt(a) && isInt(b)) return a === b
  if (isNum(a) && isNum(b)) return a === b
  // equal decimals are of one coefficient and exponent; a decimal and a number compare by value, and nothing else
  // equals a decimal
  if (a instanceof Decimal) return b instanceof Decimal ? D.equals(a, b) : decimalCompare(a, b) === 0
  if (b instanceof Decimal) return decimalCompare(a, b) === 0
  if (isStr(a) && isStr(b)) {
    // equal lengths are compared character by character
    if (a.length === b.length) charge(a.length)
    return a === b
  }
  if (isBool(a) && isBool(b)) return a === b
  if (isBytes(a) && isBytes(b)) {
    if (a.length !== b.length) return false
    charge(a.length)
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  if (isList(a) && isList(b)) {
    if (a.length !== b.length) return false
    charge(a.length)
    for (let i = 0; i < a.length; i++) if (celEq(a[i], b[i]) !== true) return false
    return true
  }
  if ((isMap(a) || isStruct(a)) && (isMap(b) || isStruct(b))) {
    // listing an object's keys reads it whole, so both are charged before either is listed
    charge(sizeOf(a) + sizeOf(b))
    const keys = isMap(a) ? [...a.keys()] : structKeys(a)
    if (keys.length !== (isMap(b) ? b.size : structKeys(b).length)) return false
    for (const k of keys) {
      const w = isMap(b) ? mapGet(b, k) : structGet(b, k)
      if (w === MISSING || celEq(isMap(a) ? a.get(k) : a[k], w) !== true) return false
    }
    return true
  }
  if ((isTimestamp(a) && isTimestamp(b)) || (isDuration(a) && isDuration(b))) return a.ms === b.ms && nsOf(a) === nsOf(b)
  // Cross-type numeric: int == double
  // as cel-spec has them: the int is read as a double, rounding past 2^53
  if (isInt(a) && isNum(b)) return Number(a) === b
  if (isNum(a) && isInt(b)) return a === Number(b)
  return false
}

// Strings order by code point, as cel-spec has them. UTF-16 puts U+E000 to U+FFFF after the surrogates of
// U+10000 and up, so the first unit that differs decides, but a surrogate outranks those. The walk stops there:
// it reads no further than the shorter string, which the comparison is charged for.
function compareStrings(a, b) {
  if (a === b) return 0
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++
  if (i === n) return a.length - b.length
  const x = a.charCodeAt(i); const y = b.charCodeAt(i)
  if (x >= 0xD800 && y >= 0xD800 && (x <= 0xDFFF) !== (y <= 0xDFFF)) return x <= 0xDFFF ? 1 : -1
  return x - y
}

function celLt(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) return a < b
  if (isNum(a) && isNum(b)) return a < b
  if (a instanceof Decimal || b instanceof Decimal) {
    const c = a instanceof Decimal && b instanceof Decimal ? D.compare(a, b) : decimalCompare(a, b)
    if (c !== null) return c < 0
  }
  if (isStr(a) && isStr(b)) return compareStrings(a, b) < 0
  if (isBool(a) && isBool(b)) return (a ? 1 : 0) < (b ? 1 : 0)
  if ((isTimestamp(a) && isTimestamp(b)) || (isDuration(a) && isDuration(b))) {
    return a.ms < b.ms || (a.ms === b.ms && nsOf(a) < nsOf(b))
  }
  if (isBytes(a) && isBytes(b)) {
    const len = Math.min(a.length, b.length)
    for (let i = 0; i < len; i++) {
      if (a[i] < b[i]) return true
      if (a[i] > b[i]) return false
    }
    return a.length < b.length
  }
  if (isInt(a) && isNum(b)) return Number(a) < b
  if (isNum(a) && isInt(b)) return a < Number(b)
  return celError(`no such overload: ${celTypeName(a)} < ${celTypeName(b)}`)
}

function celLe(a, b) {
  if (isError(a)) return a
  if (isError(b)) return b
  if (isInt(a) && isInt(b)) return a <= b
  if (isNum(a) && isNum(b)) return a <= b
  if (a instanceof Decimal || b instanceof Decimal) {
    const c = a instanceof Decimal && b instanceof Decimal ? D.compare(a, b) : decimalCompare(a, b)
    if (c !== null) return c <= 0
  }
  if (isStr(a) && isStr(b)) return compareStrings(a, b) <= 0
  if (isBool(a) && isBool(b)) return (a ? 1 : 0) <= (b ? 1 : 0)
  if ((isTimestamp(a) && isTimestamp(b)) || (isDuration(a) && isDuration(b))) {
    return a.ms < b.ms || (a.ms === b.ms && nsOf(a) <= nsOf(b))
  }
  if (isBytes(a) && isBytes(b)) {
    const len = Math.min(a.length, b.length)
    for (let i = 0; i < len; i++) {
      if (a[i] < b[i]) return true
      if (a[i] > b[i]) return false
    }
    return a.length <= b.length
  }
  if (isInt(a) && isNum(b)) return Number(a) <= b
  if (isNum(a) && isInt(b)) return a <= Number(b)
  return celError(`no such overload: ${celTypeName(a)} <= ${celTypeName(b)}`)
}

// ---------------------------------------------------------------------------
// `in` operator
// ---------------------------------------------------------------------------

function celIn(val, container) {
  if (isError(val)) return val
  if (isError(container)) return container
  if (isList(container)) return container.some(x => celEq(x, val) === true)
  if (isMap(container)) return mapGet(container, val) !== MISSING
  if (isStruct(container)) return structGet(container, val) !== MISSING
  return celError(`'in' requires list or map, got ${celTypeName(container)}`)
}

// ---------------------------------------------------------------------------
// Unicode code-point helpers (cel-spec defines string ops in code points)
// ---------------------------------------------------------------------------

function codePointLen(s) {
  let count = 0
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)
    i += cp > 0xFFFF ? 2 : 1
    count++
  }
  return count
}

function codePointSubstring(s, start, end) {
  const pts = [...s]
  return pts.slice(start, end).join('')
}

// The UTF-16 offset of a code point offset into s, from 0 to its length; null outside it
function codePointOffset(s, offset) {
  if (offset < 0n) return null
  let i = 0
  for (let n = 0n; n < offset; n++) {
    if (i >= s.length) return null
    i += s.codePointAt(i) > 0xFFFF ? 2 : 1
  }
  return i
}

function utf16OffsetToCodePoint(s, utf16Offset) {
  if (utf16Offset < 0) return -1n
  let cpIdx = 0
  for (let i = 0; i < utf16Offset; ) {
    const cp = s.codePointAt(i)
    i += cp > 0xFFFF ? 2 : 1
    cpIdx++
  }
  return BigInt(cpIdx)
}

// A double as Go's strconv.ParseFloat reads it: decimal, with an exponent, underscores between digits, Inf, NaN;
// null where it reads none, or where a finite text is out of range
function parseDouble(s) {
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s[0] === '-' ? -Infinity : Infinity
  if (/^nan$/i.test(s)) return NaN
  // an underscore only between digits, or after a hex prefix
  const hex = /^([+-]?)0[xX]((?:_?[0-9a-fA-F])*)(?:\.([0-9a-fA-F](?:_?[0-9a-fA-F])*)?)?[pP]([+-]?\d(?:_?\d)*)$/.exec(s)
  if (hex !== null) {
    const int = hex[2].replace(/_/g, ''); const frac = (hex[3] ?? '').replace(/_/g, '')
    if (int + frac === '') return null
    const n = Number(BigInt('0x' + int + frac)) * 2 ** (Number(hex[4].replace(/_/g, '')) - 4 * frac.length)
    return Number.isFinite(n) ? (hex[1] === '-' ? -n : n) : null
  }
  if (!/^[+-]?(\d(_?\d)*(\.(\d(_?\d)*)?)?|\.\d(_?\d)*)([eE][+-]?\d(_?\d)*)?$/.test(s)) return null
  const n = Number(s.replace(/_/g, ''))
  return Number.isFinite(n) ? n : null
}

// An RFC 3339 timestamp, whose offset it must name, to the nanosecond: a longer fraction is cut; null where it is
// none or names no instant. Read at its fixed places and its date by arithmetic, as a regular expression, the strings
// it gives and a Date cost a timestamp read from the host 300 ns
function parseTimestamp(s) {
  const n = s.length
  if (n < 20 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45 || s.charCodeAt(10) !== 84 || s.charCodeAt(13) !== 58 || s.charCodeAt(16) !== 58) return null
  const year = digitsAt(s, 0, 4); const month = digitsAt(s, 5, 2); const day = digitsAt(s, 8, 2)
  const hour = digitsAt(s, 11, 2); const minute = digitsAt(s, 14, 2); const second = digitsAt(s, 17, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null
  // the fraction's first three digits are milliseconds, the next six nanoseconds, any past them dropped
  let i = 19; let ms = 0; let ns = 0
  if (s.charCodeAt(i) === 46) {
    const start = ++i
    for (; i < n; i++) {
      const c = s.charCodeAt(i) - 48
      if (c < 0 || c > 9) break
      if (i - start < 3) ms = ms * 10 + c
      else if (i - start < 9) ns = ns * 10 + c
    }
    const k = i - start
    if (k === 0) return null
    if (k < 3) ms *= k === 1 ? 100 : 10
    if (k < 9) ns *= 10 ** (k <= 3 ? 6 : 9 - k)
  }
  let offset = 0
  const sign = s.charCodeAt(i)
  if (sign === 43 || sign === 45) {
    const oh = i + 6 === n && s.charCodeAt(i + 3) === 58 ? digitsAt(s, i + 1, 2) : -1
    const om = oh < 0 ? -1 : digitsAt(s, i + 4, 2)
    if (oh < 0 || oh > 23 || om < 0 || om > 59) return null
    offset = (sign === 45 ? -1 : 1) * (oh * 60 + om)
  } else if (sign !== 90 || i + 1 !== n) {
    return null
  }
  const t = daysFromCivil(year, month, day) * 86400000 + ((hour * 60 + minute - offset) * 60 + second) * 1000 + ms
  return t < MIN_TS_MS || t > MAX_TS_MS ? null : { __celTimestamp: true, ms: t, ns }
}

// the number `width` ASCII digits at `at` write, -1 where one is not a digit
function digitsAt(s, at, width) {
  let v = 0
  for (let i = at; i < at + width; i++) {
    const c = s.charCodeAt(i) - 48
    if (c < 0 || c > 9) return -1
    v = v * 10 + c
  }
  return v
}

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function daysInMonth(year, month) {
  return month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : MONTH_DAYS[month - 1]
}

// days from 1970-01-01 to a date of the proleptic Gregorian calendar, as Howard Hinnant's days_from_civil counts them
function daysFromCivil(year, month, day) {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468
}

// A double as Go's strconv.FormatFloat(f, 'g', -1, 64) writes it, as cel-go's string() does
function formatDouble(x) {
  if (Number.isNaN(x)) return 'NaN'
  if (x === Infinity) return '+Inf'
  if (x === -Infinity) return '-Inf'
  if (x === 0) return Object.is(x, -0) ? '-0' : '0'
  const [mantissa, exp] = x.toExponential().split('e')
  const e = Number(exp)
  // with the shortest precision, Go writes an exponent outside 1e-4 to 1e6
  if (e < -4 || e >= 6) {
    return `${mantissa}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`
  }
  return String(x)
}

// A duration as cel-go writes it: seconds, with the fraction there is
// A timestamp as Go's RFC3339Nano writes it in UTC: the fraction without its trailing zeros
function formatTimestamp(t) {
  const iso = new Date(t.ms).toISOString()
  const fraction = (iso.slice(20, 23) + String(nsOf(t)).padStart(6, '0')).replace(/0+$/, '')
  return iso.slice(0, 19) + (fraction === '' ? '' : '.' + fraction) + 'Z'
}

// |x| as m * 2^e, exactly
function decomposeDouble(x) {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const hi = view.getUint32(0)
  const exponent = (hi >>> 20) & 0x7ff
  const m = (BigInt(hi & 0xfffff) << 32n) | BigInt(view.getUint32(4))
  return exponent === 0 ? [m, -1074] : [m | (1n << 52n), exponent - 1075]
}

// |x| * 10^shift rounded to an integer, ties to even, as Go rounds the exact value of a double
function scaledRound(x, shift) {
  const [m, e] = decomposeDouble(x)
  let num = m; let den = 1n
  if (e >= 0) num <<= BigInt(e); else den <<= BigInt(-e)
  if (shift >= 0) num *= 10n ** BigInt(shift); else den *= 10n ** BigInt(-shift)
  const q = num / den; const r2 = (num % den) * 2n
  return r2 > den || (r2 === den && (q & 1n) === 1n) ? q + 1n : q
}

const nonFinite = x => Number.isNaN(x) ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity'

// Go's %.{precision}f
function formatFixed(x, precision) {
  if (!Number.isFinite(x)) return nonFinite(x)
  const digits = scaledRound(x, precision).toString().padStart(precision + 1, '0')
  const sign = x < 0 || Object.is(x, -0) ? '-' : ''
  const point = digits.length - precision
  return sign + digits.slice(0, point) + (precision > 0 ? '.' + digits.slice(point) : '')
}

// Go's %.{precision}e
function formatScientific(x, precision) {
  if (!Number.isFinite(x)) return nonFinite(x)
  const sign = x < 0 || Object.is(x, -0) ? '-' : ''
  let exp = 0
  let digits = '0'.repeat(precision + 1)
  if (x !== 0) {
    exp = Math.floor(Math.log10(Math.abs(x)))
    // the estimate of the exponent may be one off, and rounding up may carry into another digit
    for (;;) {
      digits = scaledRound(x, precision - exp).toString()
      if (digits.length > precision + 1) exp++
      else if (digits.length < precision + 1) exp--
      else break
    }
  }
  const mantissa = digits[0] + (precision > 0 ? '.' + digits.slice(1) : '')
  return `${sign}${mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`
}

// Go's strconv.FormatFloat(x, 'f', -1, 64): the shortest digits that read back as x, without an exponent
function formatPlain(x) {
  if (!Number.isFinite(x)) return nonFinite(x)
  if (x === 0) return Object.is(x, -0) ? '-0' : '0'
  const [, sign, int, frac = '', exp = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))
  const digits = int + frac
  const point = int.length + Number(exp)
  let out
  if (point <= 0) out = '0.' + '0'.repeat(-point) + digits
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length)
  else out = digits.slice(0, point) + '.' + digits.slice(point)
  return sign + out.replace(/^0+(?=\d)/, '')
}

const HEX = '0123456789abcdef'

// bytes as UTF-8, a leading U+FEFF kept as the character it is
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Standard base64, as cel-go's encoders extension: decoding takes it with its padding or without
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_INDEX = new Int8Array(128).fill(-1)
for (let i = 0; i < 64; i++) BASE64_INDEX[BASE64.charCodeAt(i)] = i

// and its URL-safe alphabet, base64url, which encodeUrl writes padded and decodeUrl reads either way, as Go's does
const BASE64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const BASE64_URL_INDEX = new Int8Array(128).fill(-1)
for (let i = 0; i < 64; i++) BASE64_URL_INDEX[BASE64_URL.charCodeAt(i)] = i

function base64Encode(bytes, alphabet = BASE64) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] +
      (i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? alphabet[n & 63] : '=')
  }
  return out
}

function base64Decode(text, index = BASE64_INDEX) {
  // Go skips line breaks; padding is all or nothing, and the bits past the last byte are not checked
  const s = text.replace(/[\r\n]/g, '')
  let end = s.length
  if (end % 4 === 0 && s.endsWith('=')) end -= s.endsWith('==') ? 2 : 1
  if (end % 4 === 1) return null
  const out = new Uint8Array(Math.floor(end * 3 / 4))
  let bits = 0; let acc = 0; let o = 0
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i)
    const d = c < 128 ? index[c] : -1
    if (d < 0) return null
    acc = ((acc << 6) | d) & 0xFFFFFF; bits += 6
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255 }
  }
  return out
}

// Unicode's White_Space, as Go's TrimSpace and so CEL's trim() take it: JS's trim() also takes U+FEFF, and not U+0085
function isWhiteSpace(c) {
  return (c >= 0x09 && c <= 0x0d) || c === 0x20 || c === 0x85 || c === 0xa0 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000
}

// %s of any value but an object or an optional, a list's elements and a map's entries in turn: each value is
// charged as it is reached, and a string or bytes by its size, so the result is paid for before it is built
function formatString(v) {
  const piece = formatPiece(v)
  if (!isError(piece)) charge(piece.length)
  return piece
}

function formatPiece(v) {
  charge(1)
  if (isStr(v)) return v
  if (isInt(v) || isBool(v)) return String(v)
  if (isNum(v)) return formatPlain(v)
  if (v === null) return 'null'
  if (isBytes(v)) { charge(v.length); return UTF8.decode(v) }
  if (isTimestamp(v)) return formatTimestamp(v)
  if (isDuration(v)) return formatDuration(v)
  if (v instanceof Decimal) return D.toString(v)
  if (isList(v)) {
    const parts = []
    for (const e of v) {
      const s = formatPiece(e)
      if (isError(s)) return s
      charge(s.length + 2)
      parts.push(s)
    }
    return '[' + parts.join(', ') + ']'
  }
  if (isMap(v) || isStruct(v)) {
    const entries = []
    for (const k of isMap(v) ? v.keys() : structKeys(v)) {
      const ks = formatPiece(k)
      if (isError(ks)) return ks
      const ws = formatPiece(isMap(v) ? v.get(k) : structGet(v, k))
      if (isError(ws)) return ws
      charge(ks.length + ws.length + 4)
      entries.push([ks, ws])
    }
    entries.sort((a, b) => compareStrings(a[0], b[0]))
    return '{' + entries.map(([k, w]) => `${k}: ${w}`).join(', ') + '}'
  }
  return celError(`format: %s cannot take ${celTypeName(v)}`)
}

function formatClause(clause, precision, v) {
  switch (clause) {
    case 's': return formatString(v)
    case 'd':
      if (isInt(v)) return String(v)
      if (isNum(v)) return formatPlain(v)
      if (v instanceof Decimal && v.exp >= 0) return D.toFixed(v, 0)
      break
    case 'f':
      if (isInt(v)) return formatFixed(Number(v), precision)
      if (isNum(v)) return formatFixed(v, precision)
      if (v instanceof Decimal) return D.toFixed(v, precision)
      break
    case 'e':
      if (isInt(v)) return formatScientific(Number(v), precision)
      if (isNum(v)) return formatScientific(v, precision)
      break
    case 'b':
      if (isBool(v)) return v ? '1' : '0'
      if (isInt(v)) return v.toString(2)
      break
    case 'o':
      if (isInt(v)) return v.toString(8)
      break
    case 'x':
    case 'X': {
      let hex = null
      if (isInt(v)) hex = v.toString(16)
      else if (isStr(v) || isBytes(v)) {
        const bytes = isStr(v) ? new TextEncoder().encode(v) : v
        charge(bytes.length)
        hex = ''
        for (const b of bytes) hex += HEX[b >> 4] + HEX[b & 15]
      }
      if (hex !== null) return clause === 'X' ? hex.toUpperCase() : hex
      break
    }
    default:
      return celError(`format: unrecognized formatting clause "${clause}"`)
  }
  return celError(`format: %${clause} cannot take ${celTypeName(v)}`)
}

// A duration in seconds, with the fraction there is: '90s', '1.5s', '-0.000000001s'
function formatDuration(d) {
  const total = durationNs(d)
  const abs = total < 0n ? -total : total
  const fraction = String(abs % 1000000000n).padStart(9, '0').replace(/0+$/, '')
  return `${total < 0n ? '-' : ''}${abs / 1000000000n}${fraction === '' ? '' : '.' + fraction}s`
}

function durationNs(d) {
  return BigInt(d.ms) * 1000000n + BigInt(nsOf(d))
}

// { ms, ns } of a whole number of nanoseconds, ms floored
function fromNs(total) {
  let ms = total / 1000000n
  let ns = total % 1000000n
  if (ns < 0n) { ms -= 1n; ns += 1000000n }
  return [Number(ms), Number(ns)]
}

// ---------------------------------------------------------------------------
// replace()
// ---------------------------------------------------------------------------

// Up to `limit` matches of `old` in `s`, left to right, each replaced; an empty `old` matches at the start, after
// each code point and so at the end, as Go's strings.Replace has it. The result's size is charged before it is built.
function celReplace(s, old, rep, limit) {
  const at = []
  if (old === '') {
    for (let i = 0; at.length < limit; ) {
      at.push(i)
      if (i >= s.length) break
      i += s.codePointAt(i) > 0xFFFF ? 2 : 1
    }
  } else {
    for (let i = findFirst(s, old); i !== -1 && at.length < limit; i = findFirst(s, old, i + old.length)) at.push(i)
  }
  if (at.length === 0) return s
  charge(Math.max(0, s.length + at.length * (rep.length - old.length)))
  let out = ''
  let from = 0
  for (const i of at) {
    out += s.slice(from, i) + rep
    from = i + old.length
  }
  return out + s.slice(from)
}

// ---------------------------------------------------------------------------
// size()
// ---------------------------------------------------------------------------

function celSize(v) {
  if (isError(v)) return v
  if (isStr(v))   return BigInt(codePointLen(v))
  if (isList(v))  return BigInt(v.length)
  if (isMap(v))   return BigInt(v.size)
  if (isBytes(v)) return BigInt(v.length)
  if (isStruct(v)) return BigInt(structKeys(v).length)
  return celError(`size() not supported on ${celTypeName(v)}`)
}

// ---------------------------------------------------------------------------
// SELECT and HAS_FIELD
// ---------------------------------------------------------------------------

const DANGEROUS_FIELDS = new Set(['__proto__', 'constructor', 'prototype'])

function celSelect(obj, field) {
  if (isError(obj)) return obj
  // selecting from an optional is optional selection: none for none or a missing field, an error of a scalar
  if (isOpt(obj)) {
    if (obj.value === undefined) return obj
    const v = obj.value
    return isMap(v) || isStruct(v) ? celOptSelect(v, field) : celError(`cannot select field '${field}' from ${celTypeName(v)}`)
  }
  if (DANGEROUS_FIELDS.has(field)) return celError(`forbidden field: ${field}`)
  if (isMap(obj)) {
    const v = obj.has(field) ? obj.get(field) : undefined
    if (v !== undefined) return v
    return celError(`no such key: '${field}'`)
  }
  if (isStruct(obj)) {
    const v = structGet(obj, field)
    return v === MISSING ? celError(`no such field: '${field}'`) : v
  }
  return celError(`cannot select field '${field}' from ${celTypeName(obj)}`)
}

function celHasField(obj, field) {
  if (isError(obj)) return obj
  if (DANGEROUS_FIELDS.has(field)) return false
  if (isOpt(obj)) return obj.value !== undefined && celHasField(obj.value, field)
  if (isMap(obj)) return obj.has(field) && obj.get(field) !== undefined
  if (isStruct(obj)) return structGet(obj, field) !== MISSING
  return false
}

// What an index reads whole: a string, or one an optional holds, for its code points, and a string key
function indexCost(obj, idx) {
  const target = isOpt(obj) ? obj.value : obj
  return typeof target === 'string' || typeof idx === 'string' ? sizeOf(target) + sizeOf(idx) : 0
}

function listIndex(idx) {
  const i = typeof idx === 'bigint' ? Number(idx) : idx
  return typeof i === 'number' && Number.isInteger(i) ? i : null
}

function celIndex(obj, idx) {
  if (isError(obj)) return obj
  if (isError(idx)) return idx
  if (isOpt(obj)) {
    if (obj.value === undefined) return obj
    const v = obj.value
    return isMap(v) || isStruct(v) || isList(v) ? celOptIndex(v, idx) : celError(`cannot index ${celTypeName(v)}`)
  }
  if (isList(obj)) {
    const i = listIndex(idx)
    if (i === null) return celError(`invalid index type: ${celTypeName(idx)}`)
    if (i < 0 || i >= obj.length) return celError(`index out of bounds: ${i}`)
    return obj[i] !== undefined ? obj[i] : celError('no value: an element left undefined, or a local read before it is written')
  }
  if (isMap(obj) || isStruct(obj)) {
    const v = isMap(obj) ? mapGet(obj, idx) : structGet(obj, idx)
    return v === MISSING ? celError(`no such key: '${show(idx)}'`) : v
  }
  return celError(`cannot index ${celTypeName(obj)}`)
}

function celOptSelect(obj, field) {
  if (isError(obj)) return obj
  if (isOpt(obj) && obj.value === undefined) return obj
  const target = isOpt(obj) ? obj.value : obj
  if (DANGEROUS_FIELDS.has(field)) return NONE
  let v = MISSING
  if (isMap(target)) {
    const got = target.has(field) ? target.get(field) : undefined
    if (got !== undefined) v = got
  }
  else if (isStruct(target)) v = structGet(target, field)
  return v === MISSING ? NONE : new Optional(v)
}

function celOptIndex(obj, key) {
  if (isError(obj)) return obj
  if (isError(key)) return key
  if (isOpt(obj) && obj.value === undefined) return obj
  const target = isOpt(obj) ? obj.value : obj
  let v = MISSING
  if (isMap(target)) v = mapGet(target, key)
  else if (isStruct(target)) v = structGet(target, key)
  else if (isList(target)) {
    const i = listIndex(key)
    if (i !== null && i >= 0 && i < target.length && target[i] !== undefined) v = target[i]
  } else return celError(`cannot index ${celTypeName(target)}`)
  return v === MISSING ? NONE : new Optional(v)
}

// ---------------------------------------------------------------------------
// Custom function dispatch (IDs >= 128, separate from callBuiltin for JIT)
// ---------------------------------------------------------------------------

function callCustom(id, argc, stack, sp, functionTable, decimalsBefore, cost) {
  // Propagate error values from any argument
  for (let i = 0; i < argc; i++) {
    if (isError(stack[sp - i])) return stack[sp - i]
  }

  const fn = functionTable ? functionTable[id - 128] : undefined
  if (typeof fn !== 'function') return celError(`unknown custom function id: ${id}`)

  // a decimal goes as its string, converted where the arguments lie on the stack, which the call pops, and charged
  // within the budget the dispatch loop set; converting is the VM's, so what it throws is not the function's
  if (decimalsMade !== decimalsBefore) {
    const seen = new Map()
    for (let i = sp - argc + 1; i <= sp; i++) stack[i] = toHost(stack[i], seen)
  }
  const converting = spent
  // the host charges nothing, and what it evaluates within has a budget of its own
  budget = Infinity

  let result
  try {
    // Fast paths for common arities (avoid Array allocation + spread)
    switch (argc) {
      case 1: result = fn(stack[sp]); break
      case 2: result = fn(stack[sp - 1], stack[sp]); break
      case 3: result = fn(stack[sp - 2], stack[sp - 1], stack[sp]); break
      default: {
        const args = new Array(argc)
        for (let i = 0; i < argc; i++) args[i] = stack[sp - (argc - 1 - i)]
        result = fn(...args)
      }
    }
  } catch (e) {
    hostThrown = e
    hostErrorCost = cost + converting
    throw e
  } finally {
    spent = converting
  }
  // undefined is no value of CEL's, as an element or a field of the host left undefined is none
  return result === undefined ? celError('no value: a custom function gave undefined') : result
}

// A list literal of an error is that error, and its `?x` elements unwrap (none drops out)
function buildList(list) {
  let hasOpt = false
  for (let i = 0; i < list.length; i++) {
    const el = list[i]
    if (el !== null && typeof el === 'object') {
      if (el instanceof ErrorValue) return el
      if (el instanceof OptElem) hasOpt = true
    }
  }
  if (!hasOpt) return list
  const filtered = []
  for (const el of list) {
    if (el instanceof OptElem) {
      if (el.value !== undefined) filtered.push(el.value)
    } else {
      filtered.push(el)
    }
  }
  return filtered
}

// ---------------------------------------------------------------------------
// Builtin function dispatch
// ---------------------------------------------------------------------------

/**
 * What timestamp(), duration() or decimal() of the string `s` fails with, or null: a literal one would fail in
 * every evaluation, so the checker reports it where it is written, as cel-go's literal validators do.
 */
export function literalError(name, s) {
  const id = name === 'timestamp' ? BUILTIN.TIMESTAMP : name === 'duration' ? BUILTIN.DURATION : BUILTIN.TO_DECIMAL
  // read outside any program, whose literals it would keep
  const outer = evaluating
  evaluating = null
  try {
    const v = callBuiltin(id, 1, [s], 0)
    return isError(v) ? v.message : null
  } finally {
    evaluating = outer
  }
}

// The program evaluating, whose patterns matches() keeps
let evaluating = null

// A pattern's program: one the expression writes is compiled once for the program it is in, as cel-go compiles a
// constant pattern as it plans the program, and kept as long as the program is; one it computes, on each call
function patternOf(program, pattern, captures = false) {
  let literals = program.patterns
  if (literals === null) {
    literals = program.patterns = new Map()
    for (const c of program.consts) if (typeof c === 'string') literals.set(c, null)
  }
  if (!literals.has(pattern)) return compilePattern(pattern, captures)
  let progs = literals.get(pattern)
  if (progs === null) literals.set(pattern, progs = [null, null])
  const k = captures ? 1 : 0
  return progs[k] ??= compilePattern(pattern, captures)
}

// timestamp() (kind 0) or duration() (1) of a string: of one the expression writes, read once for the program it is in,
// as cel-go folds a call of constants as it plans the program, and kept as long as the program is, each call given a
// copy of its own; of one it computes, read on each call
function timeOf(program, s, kind) {
  if (program === null) return kind === 0 ? parseTimestamp(s) ?? celError(`timestamp() cannot parse: '${show(s)}'`) : parseDuration(s)
  let literals = program.times
  if (literals === null) {
    literals = program.times = new Map()
    for (const c of program.consts) if (typeof c === 'string') literals.set(c, null)
  }
  let read = literals.get(s)
  if (read === undefined || read === null || read[kind] === null) {
    const v = kind === 0 ? parseTimestamp(s) ?? celError(`timestamp() cannot parse: '${show(s)}'`) : parseDuration(s)
    if (read === undefined || isError(v)) return v
    if (read === null) literals.set(s, read = [null, null])
    read[kind] = v
  }
  const { ms, ns } = read[kind]
  return kind === 0 ? { __celTimestamp: true, ms, ns } : { __celDuration: true, ms, ns }
}

// cel-go's regex extension, its patterns compiled with their groups
function regexCall(id, argc, stack, sp) {
  const base = sp - argc + 1
  const s = stack[base]; const pat = stack[base + 1]
  if (!isStr(s) || !isStr(pat)) return celError('regex functions require strings')
  try {
    if (id === BUILTIN.REGEX_REPLACE) {
      const repl = stack[base + 2]
      const count = argc === 4 ? stack[base + 3] : -1n
      if (!isStr(repl) || !isInt(count)) return celError('regex.replace() requires strings and an int count')
      // a count of 0 replaces nothing, the pattern not even read, as cel-go has it
      if (count === 0n) return s
      return regexReplace(patternOf(evaluating, pat, true), s, repl, count < 0n ? -1 : Number(count), charge)
    }
    if (id === BUILTIN.REGEX_EXTRACT) {
      const v = regexExtract(patternOf(evaluating, pat, true), pat, s, charge)
      return v === null ? NONE : new Optional(v)
    }
    return regexExtractAll(patternOf(evaluating, pat, true), pat, s, charge)
  } catch (e) {
    if (e instanceof RegexError) return celError(e.message)
    throw e
  }
}

// RE2, as cel-spec has it, in time linear in the string, each step charged what it runs: a helper of its own, as
// its case grown within callBuiltin slowed every other builtin by a fifth
function stringMatches(recv, pat) {
  if (!isStr(recv) || !isStr(pat)) return celError('matches() requires strings')
  try {
    return regexMatch(patternOf(evaluating, pat), recv, charge)
  } catch (e) {
    if (e instanceof RegexError) return celError(e.message)
    throw e
  }
}

function callBuiltin(id, argc, stack, sp) {
  // Propagate error values from any argument
  for (let i = 0; i < argc; i++) {
    if (isError(stack[sp - i])) return stack[sp - i]
  }

  switch (id) {
    // --- String methods (receiver is args[argc-1] at deepest) ---
    // Convention: receiver is first pushed, then args.
    // Stack at call: [receiver, arg1, arg2, ...] where argc includes receiver.

    case BUILTIN.STRING_CONTAINS: {
      // argc=2: stack[sp-1]=receiver, stack[sp]=substr
      const sub = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv) || !isStr(sub)) return celError('contains() requires strings')
      return findFirst(recv, sub) !== -1
    }
    case BUILTIN.STRING_STARTS_WITH: {
      const sub = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv) || !isStr(sub)) return celError('startsWith() requires strings')
      return recv.startsWith(sub)
    }
    case BUILTIN.STRING_ENDS_WITH: {
      const sub = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv) || !isStr(sub)) return celError('endsWith() requires strings')
      return recv.endsWith(sub)
    }
    case BUILTIN.STRING_MATCHES: return stringMatches(stack[sp - 1], stack[sp])
    case BUILTIN.REGEX_REPLACE: case BUILTIN.REGEX_EXTRACT: case BUILTIN.REGEX_EXTRACT_ALL: return regexCall(id, argc, stack, sp)
    case BUILTIN.STRING_SUBSTRING: {
      if (argc === 2) {
        const start = stack[sp]; const recv = stack[sp - 1]
        if (!isStr(recv)) return celError('substring() requires string receiver')
        if (!isInt(start)) return celError('substring() requires int indexes')
        const s = Number(start)
        const cpLen = codePointLen(recv)
        if (s < 0 || s > cpLen) return celError('substring: index out of range')
        return codePointSubstring(recv, s)
      } else {
        const end = stack[sp]; const start = stack[sp - 1]; const recv = stack[sp - 2]
        if (!isStr(recv)) return celError('substring() requires string receiver')
        if (!isInt(start) || !isInt(end)) return celError('substring() requires int indexes')
        const s = Number(start); const e = Number(end)
        const cpLen = codePointLen(recv)
        if (s < 0 || s > cpLen || e < s || e > cpLen) return celError('substring: index out of range')
        return codePointSubstring(recv, s, e)
      }
    }
    case BUILTIN.STRING_INDEX_OF: {
      if (argc === 3) {
        const offset = stack[sp]; const sub = stack[sp - 1]; const recv = stack[sp - 2]
        if (!isStr(recv) || !isStr(sub)) return celError('indexOf() requires strings')
        if (!isInt(offset)) return celError('indexOf() requires an int offset')
        // an offset outside 0 to the size is an error, as cel-spec's tests have it (cel-go now finds nothing)
        const from = codePointOffset(recv, offset)
        if (from === null) return celError(`index out of range: ${offset}`)
        return utf16OffsetToCodePoint(recv, findFirst(recv, sub, from))
      }
      const sub = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv) || !isStr(sub)) return celError('indexOf() requires strings')
      return utf16OffsetToCodePoint(recv, findFirst(recv, sub))
    }
    case BUILTIN.STRING_SPLIT: {
      const recv = stack[sp - argc + 1]; const sep = stack[sp - argc + 2]
      if (!isStr(recv) || !isStr(sep)) return celError('split() requires strings')
      const limit = argc === 3 ? stack[sp] : -1n
      if (!isInt(limit)) return celError('split() requires an int limit')
      if (limit === 0n) return []
      const parts = sep === '' ? [...recv] : splitBy(recv, sep)
      // at most n parts: the last holds the rest, separators and all
      if (limit < 0n || BigInt(parts.length) <= limit) return parts
      const n = Number(limit)
      return [...parts.slice(0, n - 1), parts.slice(n - 1).join(sep)]
    }
    case BUILTIN.STRING_LOWER_ASCII: {
      const recv = stack[sp]
      if (!isStr(recv)) return celError('lowerAscii() requires string')
      return recv.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32))
    }
    case BUILTIN.STRING_UPPER_ASCII: {
      const recv = stack[sp]
      if (!isStr(recv)) return celError('upperAscii() requires string')
      return recv.replace(/[a-z]/g, c => String.fromCharCode(c.charCodeAt(0) - 32))
    }
    case BUILTIN.STRING_TRIM: {
      const recv = stack[sp]
      if (!isStr(recv)) return celError('trim() requires string')
      let start = 0; let end = recv.length
      while (start < end && isWhiteSpace(recv.charCodeAt(start))) start++
      while (end > start && isWhiteSpace(recv.charCodeAt(end - 1))) end--
      return recv.slice(start, end)
    }
    case BUILTIN.STRING_REPLACE: {
      const limit = argc === 4 ? stack[sp] : -1n
      const base = argc === 4 ? sp - 3 : sp - 2
      const recv = stack[base]; const oldStr = stack[base + 1]; const newStr = stack[base + 2]
      if (!isStr(recv) || !isStr(oldStr) || !isStr(newStr)) return celError('replace() requires strings')
      if (!isInt(limit)) return celError('replace() requires an int limit')
      return celReplace(recv, oldStr, newStr, limit < 0n ? Infinity : Number(limit))
    }
    case BUILTIN.STRING_JOIN: {
      const list = stack[argc === 2 ? sp - 1 : sp]
      const sep = argc === 2 ? stack[sp] : ''
      if (!isList(list)) return celError('join() requires list receiver')
      if (!isStr(sep)) return celError('join() requires a string separator')
      let size = list.length > 0 ? sep.length * (list.length - 1) : 0
      for (const e of list) {
        if (!isStr(e)) return celError(`join() requires a list of strings, got ${celTypeName(e)}`)
        size += e.length
      }
      charge(size)
      return list.join(sep)
    }

    case BUILTIN.STRING_CHAR_AT: {
      const idx = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv)) return celError('charAt() requires string receiver')
      if (!isInt(idx)) return celError(`charAt() requires an int index, got ${celTypeName(idx)}`)
      const i = Number(idx)
      const codepoints = [...recv]
      if (i < 0 || i > codepoints.length) return celError(`charAt: index ${i} out of range for string of length ${codepoints.length}`)
      if (i === codepoints.length) return ''
      return codepoints[i]
    }
    case BUILTIN.STRING_LAST_INDEX_OF: {
      const recv = stack[sp - argc + 1]; const sub = stack[sp - argc + 2]
      if (!isStr(recv) || !isStr(sub)) return celError('lastIndexOf() requires strings')
      if (argc === 3) {
        // the last match starting at or before the code point offset
        const offset = stack[sp]
        if (!isInt(offset)) return celError('lastIndexOf() requires an int offset')
        const from = codePointOffset(recv, offset)
        if (from === null) return celError(`index out of range: ${offset}`)
        return utf16OffsetToCodePoint(recv, findLast(recv.slice(0, Math.min(recv.length, from + sub.length)), sub))
      }
      return utf16OffsetToCodePoint(recv, findLast(recv, sub))
    }
    case BUILTIN.STRING_REVERSE: {
      const recv = stack[sp]
      if (isList(recv)) return [...recv].reverse()
      if (!isStr(recv)) return celError('reverse() requires a string or a list')
      return [...recv].reverse().join('')
    }
    case BUILTIN.MATH_SQRT: {
      const v = stack[sp]
      if (isInt(v)) return Math.sqrt(Number(v))
      if (v instanceof Decimal) return Math.sqrt(D.toDouble(v))
      return isNum(v) ? Math.sqrt(v) : celError('math.sqrt() requires a number')
    }
    case BUILTIN.LIST_SLICE: {
      const end = stack[sp]; const start = stack[sp - 1]; const recv = stack[sp - 2]
      if (!isList(recv) || !isInt(start) || !isInt(end)) return celError('slice() requires a list and two ints')
      if (start < 0n || end < 0n) return celError(`cannot slice(${start}, ${end}), negative indexes not supported`)
      if (start > end) return celError(`cannot slice(${start}, ${end}), start index must be less than or equal to end index`)
      if (end > BigInt(recv.length)) return celError(`cannot slice(${start}, ${end}), list is length ${recv.length}`)
      return recv.slice(Number(start), Number(end))
    }
    case BUILTIN.LIST_SORT: {
      const recv = stack[sp]
      if (!isList(recv)) return celError('sort() requires a list')
      return sortOrder(recv) ?? [...recv].sort(compareSortable)
    }
    case BUILTIN.SORT_BY_KEYS: {
      const keys = stack[sp]; const list = stack[sp - 1]
      if (!isList(list)) return celError(`sortBy() requires a list, got ${celTypeName(list)}`)
      if (!isList(keys) || list.length !== keys.length) return celError('malformed program: sortBy keys')
      const refused = sortOrder(keys)
      if (refused !== null) return refused
      const order = keys.map((_, i) => i).sort((i, j) => compareSortable(keys[i], keys[j]))
      return order.map(i => list[i])
    }
    case BUILTIN.LIST_DISTINCT: {
      const recv = stack[sp]
      return isList(recv) ? distinct(recv) : celError('distinct() requires a list')
    }
    case BUILTIN.LIST_FIRST:
    case BUILTIN.LIST_LAST: {
      const recv = stack[sp]
      if (!isList(recv)) return celError(`${id === BUILTIN.LIST_FIRST ? 'first' : 'last'}() requires a list`)
      return recv.length === 0 ? NONE : optOf(recv[id === BUILTIN.LIST_FIRST ? 0 : recv.length - 1])
    }
    // the total of a list of numbers, an empty one's the zero of the kind the checker found it to hold (int, uint,
    // double, decimal, or dyn as int); the CALL charged the list's length
    case BUILTIN.MATH_SUM: {
      const list = stack[sp - 1]
      const kind = stack[sp]
      if (!isList(list)) return celError(`math.sum() requires a list, got ${celTypeName(list)}`)
      if (list.length === 0) return kind === 2n ? 0 : kind === 3n ? toDecimal(0n) : kind === 5n ? { __celDuration: true, ms: 0, ns: 0 } : 0n
      let total = list[0]
      for (let i = 0; i < list.length; i++) {
        const v = list[i]
        if (!isNumber(v) && !isDuration(v)) return isError(v) ? v : celError(`math.sum() takes numbers or durations, got ${celTypeName(v)}`)
        if (i > 0) total = kind === 1n ? celUintArith(OP.ADD_UINT, total, v) : celAdd(total, v)
        if (isError(total)) return total
      }
      return total
    }
    case BUILTIN.LIST_FLATTEN: {
      const recv = stack[sp - argc + 1]
      const depth = argc === 2 ? stack[sp] : 1n
      if (!isList(recv) || !isInt(depth)) return celError('flatten() requires a list and an int')
      if (depth < 0n) return celError('level must be non-negative')
      return flatten(recv, depth > 1_000_000n ? 1_000_000 : Number(depth), [])
    }
    case BUILTIN.LISTS_RANGE: {
      const n = stack[sp]
      if (!isInt(n)) return celError('lists.range() requires an int')
      if (n < 0n) return celError(`lists.range: size must be non-negative, got ${n}`)
      if (n > 1_000_000n) return celError(`lists.range: size ${n} exceeds maximum allowed (1000000)`)
      // a BigInt made costs as much as two values read
      charge(2 * Number(n))
      return Array.from({ length: Number(n) }, (_, i) => BigInt(i))
    }
    case BUILTIN.SETS_CONTAINS:
    case BUILTIN.SETS_EQUIVALENT:
    case BUILTIN.SETS_INTERSECTS: {
      const b = stack[sp]; const a = stack[sp - 1]
      if (!isList(a) || !isList(b)) return celError('sets functions require lists')
      if (id === BUILTIN.SETS_CONTAINS) return containsAll(a, b)
      if (id === BUILTIN.SETS_EQUIVALENT) return containsAll(a, b) && containsAll(b, a)
      charge(a.length * b.length)
      return b.some(e => a.some(x => celEq(x, e) === true))
    }
    case BUILTIN.BASE64_ENCODE: {
      const v = stack[sp]
      if (!isBytes(v)) return celError('base64.encode() requires bytes')
      return base64Encode(v)
    }
    case BUILTIN.BASE64_DECODE: {
      const v = stack[sp]
      if (!isStr(v)) return celError('base64.decode() requires string')
      return base64Decode(v) ?? celError('base64.decode() cannot read its argument')
    }
    case BUILTIN.BASE64_ENCODE_URL: {
      const v = stack[sp]
      if (!isBytes(v)) return celError('base64.encodeUrl() requires bytes')
      return base64Encode(v, BASE64_URL)
    }
    case BUILTIN.BASE64_DECODE_URL: {
      const v = stack[sp]
      if (!isStr(v)) return celError('base64.decodeUrl() requires string')
      return base64Decode(v, BASE64_URL_INDEX) ?? celError('base64.decodeUrl() cannot read its argument')
    }
    case BUILTIN.LIST_HAS_ONLY: {
      const b = stack[sp]; const a = stack[sp - 1]
      if (!isList(a) || !isList(b)) return celError('hasOnly() requires lists')
      return containsAll(b, a)
    }
    // the values of the optionals of a list, those of none left out; the CALL charged the list and the result
    case BUILTIN.OPT_UNWRAP: {
      const list = stack[sp]
      if (!isList(list)) return celError('optional.unwrap() requires a list of optionals')
      const out = []
      for (const o of list) {
        if (!isOpt(o)) return isError(o) ? o : celError(`optional.unwrap() requires a list of optionals, got ${celTypeName(o)}`)
        if (o.value !== undefined) out.push(o.value)
      }
      return out
    }
    case BUILTIN.MAP_INSERT_ALL: return insertAll(stack[sp - 1], stack[sp])
    case BUILTIN.STRINGS_QUOTE: {
      const v = stack[sp]
      if (!isStr(v)) return celError('strings.quote() requires string')
      return '"' + v.replace(/[\\"\x00-\x1f\x7f]/g, c => QUOTE_ESCAPES[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`) + '"'
    }

    case BUILTIN.STRING_FORMAT: {
      const args = stack[sp]; const recv = stack[sp - 1]
      if (!isStr(recv)) return celError('format() requires string receiver')
      if (!isList(args)) return celError('format() requires list argument')
      let result = ''
      let argIdx = 0
      for (let i = 0; i < recv.length; i++) {
        if (recv[i] !== '%') { result += recv[i]; continue }
        if (recv[i + 1] === '%') { result += '%'; i++; continue }
        if (argIdx >= args.length) return celError(`format: index ${argIdx} out of range`)
        i++
        // %.Nf and %.Ne take a precision, of 100 at most as cel-go has it
        let precision = 6
        if (recv[i] === '.') {
          let j = i + 1
          while (j < recv.length && recv[j] >= '0' && recv[j] <= '9') j++
          if (j === i + 1 || j - i > 4) return celError('format: invalid precision')
          precision = Number(recv.slice(i + 1, j))
          if (precision > 100) return celError(`format: precision ${precision} exceeds 100`)
          i = j
        }
        if (i >= recv.length) return celError('format: unexpected end of format string')
        const piece = formatClause(recv[i], precision, args[argIdx++])
        if (isError(piece)) return piece
        if (recv[i] !== 's') charge(piece.length)
        result += piece
      }
      // an argument no clause takes is a mistake, as cel-go has it
      if (argIdx < args.length) return celError(`format: too many arguments (expected ${argIdx}, got ${args.length})`)
      return result
    }

    case BUILTIN.OPT_VALUE: {
      const v = stack[sp]
      if (!isOpt(v)) return celError(`value() requires optional, got ${celTypeName(v)}`)
      if (v.value === undefined) return celError('optional.none() has no value')
      return v.value
    }
    case BUILTIN.OPT_OR: {
      const other = stack[sp]; const v = stack[sp - 1]
      if (!isOpt(v) || !isOpt(other)) return celError('or() requires optionals')
      return v.value === undefined ? other : v
    }

    // --- Type conversions ---
    case BUILTIN.TO_INT: {
      const v = stack[sp]
      if (isInt(v)) {
        if (v > 9223372036854775807n || v < -9223372036854775808n) return celError('int overflow')
        return v
      }
      if (isNum(v)) {
        if (!isFinite(v) || v >= 9223372036854775808 || v <= -9223372036854775809) return celError('int overflow')
        return BigInt(Math.trunc(v))
      }
      if (isStr(v)) {
        // decimal digits only, as CEL reads them; a longer string is out of range without being read
        if (!/^[-+]?\d{1,25}$/.test(v)) return celError(`int() cannot parse: '${v.length > 32 ? v.slice(0, 32) + '…' : v}'`)
        return checkIntOverflow(BigInt(v))
      }
      if (isTimestamp(v)) return BigInt(Math.floor(v.ms / 1000))
      // a duration in nanoseconds, as cel-go has it
      if (isDuration(v)) return checkIntOverflow(BigInt(v.ms) * 1000000n + BigInt(nsOf(v)))
      if (v instanceof Decimal) {
        const n = D.truncToBigInt(v, 19)
        return n === null ? celError('int overflow') : checkIntOverflow(n)
      }
      return celError(`int() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TO_UINT: {
      const v = stack[sp]
      if (isInt(v)) {
        if (v < 0n) return celError('uint() cannot convert negative int')
        if (v > 18446744073709551615n) return celError('uint overflow')
        return v
      }
      if (isNum(v)) {
        // 18446744073709551615 is no double: the nearest is 2^64, which is out of range
        if (v < 0 || v >= 18446744073709551616 || !isFinite(v)) return celError('uint overflow')
        return BigInt(Math.trunc(v))
      }
      if (isStr(v)) {
        if (!/^\+?\d{1,25}$/.test(v)) return celError(`uint() cannot parse: '${v.length > 32 ? v.slice(0, 32) + '…' : v}'`)
        const n = BigInt(v)
        return n > UINT64_MAX ? celError('uint overflow') : n
      }
      if (v instanceof Decimal) {
        if (v.coef < 0n) return celError('uint() cannot convert a negative decimal')
        const n = D.truncToBigInt(v, 20)
        return n === null || n > UINT64_MAX ? celError('uint overflow') : n
      }
      return celError(`uint() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TO_DOUBLE: {
      const v = stack[sp]
      if (isNum(v)) return v
      if (isInt(v)) return Number(v)
      if (isStr(v)) {
        const n = parseDouble(v)
        return n === null ? celError(`double() cannot parse: '${show(v)}'`) : n
      }
      if (v instanceof Decimal) return D.toDouble(v)
      return celError(`double() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TO_STRING: {
      const v = stack[sp]
      if (isStr(v)) return v
      if (isInt(v)) return String(v)
      if (isNum(v)) return formatDouble(v)
      if (isBool(v)) return String(v)
      if (v === null) return 'null'
      if (isBytes(v)) {
        try { return UTF8_STRICT.decode(v) }
        catch (_) { return celError('string() invalid UTF-8 in bytes') }
      }
      if (isTimestamp(v)) return formatTimestamp(v)
      if (isDuration(v)) return formatDuration(v)
      if (v instanceof Decimal) return D.toString(v)
      return celError(`string() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TO_BOOL: {
      const v = stack[sp]
      if (isBool(v)) return v
      if (isStr(v)) {
        if (v === 'true' || v === 'TRUE' || v === 'True' || v === 't' || v === '1') return true
        if (v === 'false' || v === 'FALSE' || v === 'False' || v === 'f' || v === '0') return false
        return celError(`bool() cannot parse: '${show(v)}'`)
      }
      return celError(`bool() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TO_BYTES: {
      const v = stack[sp]
      if (isBytes(v)) return v
      if (isStr(v)) return new TextEncoder().encode(v)
      return celError(`bytes() not supported on ${celTypeName(v)}`)
    }
    case BUILTIN.TYPE_OF: {
      return celTypeName(stack[sp])
    }

    // --- Timestamp / Duration ---
    case BUILTIN.TIMESTAMP: {
      const v = stack[sp]
      if (isTimestamp(v)) return v
      if (isInt(v)) {
        const ms = Number(v) * 1000
        if (ms < MIN_TS_MS || ms > MAX_TS_MS) return celError('timestamp overflow')
        return { __celTimestamp: true, ms, ns: 0 }
      }
      if (!isStr(v)) return celError('timestamp() requires string')
      if (v.length > 64) return celError('timestamp() cannot parse a string that long')
      return timeOf(evaluating, v, 0)
    }
    case BUILTIN.DURATION: {
      const v = stack[sp]
      if (isDuration(v)) return v
      if (!isStr(v)) return celError('duration() requires string')
      // no duration in range needs more; a longer string would only feed the pattern's backtracking
      if (v.length > 64) return celError('duration() cannot parse a string that long')
      return timeOf(evaluating, v, 1)
    }
    case BUILTIN.GET_FULL_YEAR: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getFullYear() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).year) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getFullYear() requires timestamp')
      return BigInt(new Date(v.ms).getUTCFullYear())
    }
    case BUILTIN.GET_MONTH: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getMonth() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).month - 1) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getMonth() requires timestamp')
      return BigInt(new Date(v.ms).getUTCMonth())
    }
    case BUILTIN.GET_DAY: {
      // getDayOfMonth(): 0-based day-of-month (CEL spec: getDate() - 1)
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getDayOfMonth() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).day - 1) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getDayOfMonth() requires timestamp')
      return BigInt(new Date(v.ms).getUTCDate() - 1)
    }
    case BUILTIN.GET_DATE: {
      // getDate(): 1-based day-of-month
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getDate() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).day) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getDate() requires timestamp')
      return BigInt(new Date(v.ms).getUTCDate())
    }
    case BUILTIN.GET_DAY_OF_WEEK: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getDayOfWeek() requires timestamp')
        try {
          const c = getTimezoneComponents(v.ms, tz)
          return BigInt(new Date(utcDay(c.year, c.month - 1, c.day)).getUTCDay())
        } catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getDayOfWeek() requires timestamp')
      return BigInt(new Date(v.ms).getUTCDay())
    }
    case BUILTIN.GET_DAY_OF_YEAR: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getDayOfYear() requires timestamp')
        try {
          const c = getTimezoneComponents(v.ms, tz)
          const utcDate = utcDay(c.year, c.month - 1, c.day)
          const jan1 = utcDay(c.year, 0, 1)
          return BigInt(Math.floor((utcDate - jan1) / 86400000))
        } catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (!isTimestamp(v)) return celError('getDayOfYear() requires timestamp')
      const d = new Date(v.ms)
      const start = new Date(utcDay(d.getUTCFullYear(), 0, 1))
      return BigInt(Math.floor((d - start) / 86400000))
    }
    case BUILTIN.GET_MILLISECONDS: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (!isTimestamp(v)) return celError('getMilliseconds() requires timestamp')
        // milliseconds are the same in every zone, but the zone must be one
        try { getTimezoneComponents(v.ms, tz) } catch (e) {
          if (e instanceof EvaluationError) throw e
          return celError(`invalid timezone: '${show(tz)}'`)
        }
        return BigInt(new Date(v.ms).getUTCMilliseconds())
      }
      const v = stack[sp]
      // of a duration, the milliseconds component, as cel-spec has it: not the duration in milliseconds
      if (isDuration(v)) return (durationNs(v) / 1000000n) % 1000n
      if (!isTimestamp(v)) return celError('getMilliseconds() requires timestamp')
      return BigInt(new Date(v.ms).getUTCMilliseconds())
    }
    case BUILTIN.GET_HOURS: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (isDuration(v)) return celError('getHours() timezone not supported on duration')
        if (!isTimestamp(v)) return celError('getHours() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).hour) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (isDuration(v)) return durationNs(v) / 3600000000000n
      if (!isTimestamp(v)) return celError('getHours() requires timestamp or duration')
      return BigInt(new Date(v.ms).getUTCHours())
    }
    case BUILTIN.GET_MINUTES: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (isDuration(v)) return celError('getMinutes() timezone not supported on duration')
        if (!isTimestamp(v)) return celError('getMinutes() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).minute) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (isDuration(v)) return durationNs(v) / 60000000000n
      if (!isTimestamp(v)) return celError('getMinutes() requires timestamp or duration')
      return BigInt(new Date(v.ms).getUTCMinutes())
    }
    case BUILTIN.GET_SECONDS: {
      if (argc === 2) {
        const tz = stack[sp]; const v = stack[sp - 1]
        if (!isStr(tz)) return celError('timezone argument must be a string')
        if (isDuration(v)) return celError('getSeconds() timezone not supported on duration')
        if (!isTimestamp(v)) return celError('getSeconds() requires timestamp')
        try { return BigInt(getTimezoneComponents(v.ms, tz).second) }
        catch { return celError(`invalid timezone: '${tz}'`) }
      }
      const v = stack[sp]
      if (isDuration(v)) return durationNs(v) / 1000000000n
      if (!isTimestamp(v)) return celError('getSeconds() requires timestamp or duration')
      return BigInt(new Date(v.ms).getUTCSeconds())
    }

    // --- dyn() identity ---
    case BUILTIN.DYN: {
      return stack[sp]
    }

    // --- Math extensions ---
    case BUILTIN.MATH_ABS: {
      const v = stack[sp]
      if (isInt(v)) {
        if (v === -9223372036854775808n) return celError('math.abs() overflow')
        return v < 0n ? -v : v
      }
      if (isNum(v)) return Math.abs(v)
      if (v instanceof Decimal) return D.abs(v)
      return celError('math.abs() requires numeric arg')
    }

    case BUILTIN.MATH_GREATEST: {
      // numbers only, as CEL defines it: a comparison of anything else could take the length of what it compares
      for (let i = 0; i < argc; i++) {
        const v = stack[sp - i]
        if (!isNumber(v) && !(argc === 1 && isList(v) && v.every(isNumber))) {
          return celError('math.greatest() requires numbers')
        }
      }
      for (let i = 0; i < argc; i++) {
        const v = stack[sp - i]
        if (Number.isNaN(v) || (isList(v) && v.some(Number.isNaN))) return celError('NaN values cannot be ordered')
      }
      if (argc === 1) {
        const v = stack[sp]
        if (isList(v)) {
          if (v.length === 0) return celError('math.greatest() requires at least one arg')
          return v.reduce((a, b) => celLt(b, a) === true ? a : b)
        }
        return v
      }
      let best = stack[sp - (argc - 1)]
      for (let i = 1; i < argc; i++) {
        const v = stack[sp - (argc - 1) + i]
        if (celLt(best, v) === true) best = v
      }
      return best
    }
    case BUILTIN.MATH_LEAST: {
      // numbers only, as CEL defines it: a comparison of anything else could take the length of what it compares
      for (let i = 0; i < argc; i++) {
        const v = stack[sp - i]
        if (!isNumber(v) && !(argc === 1 && isList(v) && v.every(isNumber))) {
          return celError('math.least() requires numbers')
        }
      }
      for (let i = 0; i < argc; i++) {
        const v = stack[sp - i]
        if (Number.isNaN(v) || (isList(v) && v.some(Number.isNaN))) return celError('NaN values cannot be ordered')
      }
      if (argc === 1) {
        const v = stack[sp]
        if (isList(v)) {
          if (v.length === 0) return celError('math.least() requires at least one arg')
          return v.reduce((a, b) => celLt(a, b) === true ? a : b)
        }
        return v
      }
      let best = stack[sp - (argc - 1)]
      for (let i = 1; i < argc; i++) {
        const v = stack[sp - (argc - 1) + i]
        if (celLt(v, best) === true) best = v
      }
      return best
    }

    case BUILTIN.MATH_CEIL: {
      const v = stack[sp]
      if (isNum(v)) return Math.ceil(v)
      if (v instanceof Decimal) return decimalIntegral(v, 'ceil')
      return celError('math.ceil() requires double arg')
    }
    case BUILTIN.MATH_FLOOR: {
      const v = stack[sp]
      if (isNum(v)) return Math.floor(v)
      if (v instanceof Decimal) return decimalIntegral(v, 'floor')
      return celError('math.floor() requires double arg')
    }
    case BUILTIN.MATH_ROUND: {
      const v = stack[sp]
      // half away from zero, where Math.round goes half up
      if (isNum(v)) return v < 0 ? -Math.round(-v) : Math.round(v)
      if (v instanceof Decimal) return decimalIntegral(v, 'round')
      return celError('math.round() requires double arg')
    }
    case BUILTIN.MATH_TRUNC: {
      const v = stack[sp]
      if (isNum(v)) return Math.trunc(v)
      if (v instanceof Decimal) return decimalIntegral(v, 'trunc')
      return celError('math.trunc() requires double arg')
    }
    case BUILTIN.MATH_SIGN: {
      const v = stack[sp]
      if (isInt(v)) return v > 0n ? 1n : v < 0n ? -1n : 0n
      if (isNum(v)) return Math.sign(v)
      if (v instanceof Decimal) return D.sign(v)
      return celError('math.sign() requires numeric arg')
    }
    case BUILTIN.MATH_IS_NAN: {
      const v = stack[sp]
      if (isNum(v)) return Number.isNaN(v)
      return celError('math.isNaN() requires double arg')
    }
    case BUILTIN.MATH_IS_INF: {
      const v = stack[sp]
      if (isNum(v)) return !isFinite(v) && !Number.isNaN(v)
      return celError('math.isInf() requires double arg')
    }
    case BUILTIN.MATH_IS_FINITE: {
      const v = stack[sp]
      if (isNum(v)) return isFinite(v)
      return celError('math.isFinite() requires double arg')
    }
    case BUILTIN.MATH_BIT_AND: {
      const a = stack[sp - 1], b = stack[sp]
      if (isInt(a) && isInt(b)) return a & b
      return celError('math.bitAnd() requires int args')
    }
    case BUILTIN.MATH_BIT_OR: {
      const a = stack[sp - 1], b = stack[sp]
      if (isInt(a) && isInt(b)) return a | b
      return celError('math.bitOr() requires int args')
    }
    case BUILTIN.MATH_BIT_XOR: {
      const a = stack[sp - 1], b = stack[sp]
      if (isInt(a) && isInt(b)) return a ^ b
      return celError('math.bitXor() requires int args')
    }
    case BUILTIN.MATH_BIT_NOT: {
      const v = stack[sp]
      if (isInt(v)) return ~v
      return celError('math.bitNot() requires int arg')
    }
    // shifts are of 64-bit words, as cel-go's: a shift of 64 or more gives 0, a negative one is an error,
    // and a right shift is logical. A value past int64 can only be a uint, so it wraps as one.
    case BUILTIN.MATH_BIT_SHIFT_LEFT: {
      const a = stack[sp - 1], b = stack[sp]
      if (!isInt(a) || !isInt(b)) return celError('math.bitShiftLeft() requires int args')
      if (b < 0n) return celError('math.bitShiftLeft() requires a shift of 0 or more')
      if (b >= 64n) return 0n
      return a > INT64_MAX ? BigInt.asUintN(64, a << b) : BigInt.asIntN(64, a << b)
    }
    case BUILTIN.MATH_BIT_SHIFT_RIGHT: {
      const a = stack[sp - 1], b = stack[sp]
      if (!isInt(a) || !isInt(b)) return celError('math.bitShiftRight() requires int args')
      if (b < 0n) return celError('math.bitShiftRight() requires a shift of 0 or more')
      if (b >= 64n) return 0n
      return a < 0n ? BigInt.asIntN(64, BigInt.asUintN(64, a) >> b) : a >> b
    }

    case BUILTIN.TO_DECIMAL: {
      const v = stack[sp]
      if (v instanceof Decimal) return v
      if (!isStr(v) && !isInt(v) && !isNum(v)) return celError(`decimal() not supported on ${celTypeName(v)}`)
      return toDecimal(v, 'decimal() cannot parse')
    }
    // type() of what the checker knows to be a type: a type is a string at runtime, whose type() is string
    case BUILTIN.TYPE_OF_TYPE: return 'type'

    // a field of an object, declared of a type null is no value of, that the host gave as null: it is unset
    case BUILTIN.OPT_UNSET_NULL: {
      const v = stack[sp]
      return isOpt(v) && (v.value === null) ? NONE : v
    }

    // a value of dyn where the checker chose an overload of no decimal, as `dyn(x) + 1` of int: a decimal there would
    // take the extension's arithmetic and give what the checker did not type
    case BUILTIN.NOT_DECIMAL: {
      const v = stack[sp]
      return v instanceof Decimal ? celError('no such overload: a decimal where the expression was checked to take a number of another type') : v
    }

    case BUILTIN.IS_DECIMAL: {
      const v = stack[sp]
      if (!isStr(v)) return celError(`isDecimal() requires string, got ${celTypeName(v)}`)
      try { return D.parseDecimal(v) !== null } catch (e) {
        if (e instanceof DecimalError) return false
        throw e
      }
    }
    default:
      return celError(`unknown builtin id: ${id}`)
  }
}

// ---------------------------------------------------------------------------
// The decimal extension, and values of the host read as the types they were declared
// ---------------------------------------------------------------------------

function isNumber(v) {
  return isInt(v) || isNum(v) || v instanceof Decimal
}

function decimalIntegral(v, mode) {
  try { return D.integral(v, mode) } catch (e) {
    if (e instanceof DecimalError) return celError(e.message)
    throw e
  }
}

// How many times a decimal was made, which an evaluation reads as it starts and ends: only where the count moved may
// its result, or a custom function's arguments, hold one the host is to get as a string. A count, rather than a flag
// each evaluation resets, writes nothing on the way of an evaluation that makes none.
let decimalsMade = 0

function toDecimal(v, refusal) {
  decimalsMade++
  try {
    if (isInt(v)) return D.fromBigInt(v)
    if (isNum(v)) return D.fromDouble(v)
    return D.parseDecimal(v) ?? celError(`${refusal}: '${show(v)}'`)
  } catch (e) {
    if (e instanceof DecimalError) return celError(e.message)
    throw e
  }
}

// A value of the host declared a decimal: a decimal string ('5000', '-0.89'), a bigint, a number, or an object of a
// decimal library (decimal.js, Prisma's Decimal, big.js, bignumber.js), read by its own toString(). A plain object,
// whose toString is Object's, a list, a Date or bytes is none.
function adaptDecimal(v) {
  if (v instanceof Decimal || isError(v)) return v
  if (isStr(v) || isInt(v) || isNum(v)) return toDecimal(v, 'not a decimal')
  if (v !== null && typeof v === 'object' && !isList(v) && !isBytes(v) && !(v instanceof Date) &&
    typeof v.toString === 'function' && v.toString !== Object.prototype.toString) {
    let s
    try { s = v.toString() } catch { return celError('not a decimal: its toString() threw') }
    if (isStr(s)) return toDecimal(s, 'not a decimal')
  }
  return celError(`a decimal is a string of its digits or a decimal library's object, got ${celTypeName(v)}`)
}

const NANOSECONDS = /^-?\d{1,25}$/

// A value of the host declared a timestamp: a Date, an RFC 3339 string, or nanoseconds since the Unix epoch as a
// bigint or a string of digits
function adaptTimestamp(v) {
  // nanoseconds in 21 digits at most, of which numbers hold the milliseconds and the nanoseconds past them exactly
  if (typeof v === 'string' && v.length > 0 && v.length <= 21) {
    const cut = v.length - 6
    let ms = 0, ns = 0, i = 0
    for (; i < v.length; i++) {
      const c = v.charCodeAt(i) - 48
      if (c < 0 || c > 9) break
      if (i < cut) ms = ms * 10 + c
      else ns = ns * 10 + c
    }
    if (i === v.length) return ms > MAX_TS_MS ? celError('timestamp overflow') : { __celTimestamp: true, ms, ns }
  }
  if (isTimestamp(v) || isError(v)) return v
  let ms, ns = 0
  if (v instanceof Date) {
    ms = v.getTime()
  } else if (isInt(v) || (isStr(v) && NANOSECONDS.test(v))) {
    [ms, ns] = fromNs(BigInt(v))
  } else if (isStr(v)) {
    if (v.length > 64) return celError('not a timestamp: a string that long')
    return parseTimestamp(v) ?? celError(`not a timestamp: '${show(v)}'`)
  } else {
    return celError(`a timestamp is a Date, an RFC 3339 string or nanoseconds since the epoch, got ${celTypeName(v)}`)
  }
  if (!Number.isFinite(ms) || ms < MIN_TS_MS || ms > MAX_TS_MS) return celError('timestamp overflow')
  return { __celTimestamp: true, ms, ns }
}

// A value of the host declared a duration: a duration string ('1.5s', '1h30m') or nanoseconds as a bigint or a
// string of digits
function adaptDuration(v) {
  if (isDuration(v) || isError(v)) return v
  if (isInt(v) || (isStr(v) && NANOSECONDS.test(v))) {
    const total = BigInt(v)
    if (total > MAX_DUR_NS || total < -MAX_DUR_NS) return celError('duration overflow')
    const [ms, ns] = fromNs(total)
    return { __celDuration: true, ms, ns }
  }
  if (isStr(v)) return v.length > 64 ? celError('not a duration: a string that long') : parseDuration(v)
  return celError(`a duration is a duration string or nanoseconds, got ${celTypeName(v)}`)
}

// OP.ADAPT's work: a value of the host read as a decimal (0), a timestamp (1) or a duration (2)
function adaptKind(kind, v) {
  if (v === null) return celError(`no value: the host gave null where a ${kind === 1 ? 'timestamp' : kind === 0 ? 'decimal' : 'duration'} was declared, which has() tells`)
  return kind === 1 ? adaptTimestamp(v) : kind === 0 ? adaptDecimal(v) : adaptDuration(v)
}

// OP.ADAPT's work, within what is left of the cost limit: a string it reads is charged as a call's argument is, and
// a list as it is converted. Its operand is the kind, or 3 + the constant naming a type that holds them.
function adaptOp(operand, v, consts, left, max) {
  // a string declared a decimal or a timestamp, within what is left: charged its length, as charge() would
  if (operand < 2 && typeof v === 'string' && v.length <= left) {
    spent = v.length
    return operand === 0 ? toDecimal(v, 'not a decimal') : adaptTimestamp(v)
  }
  budget = left; spent = 0; budgetMax = max
  try {
    if (isStr(v)) charge(v.length)
    if (operand < 3) return adaptKind(operand, v)
    const name = consts[operand - 3]
    let type = adaptTypes.get(name)
    if (type === undefined) {
      try { type = parseType(name) } catch (e) {
        if (e instanceof TypeParseError) return celError(`malformed program: ${e.message}`)
        throw e
      }
      if (adaptTypes.size >= 64) adaptTypes.delete(adaptTypes.keys().next().value)
      adaptTypes.set(name, type)
    }
    return adaptValue(v, type)
  } finally {
    budget = Infinity
  }
}

const adaptTypes = new Map()

// The lists this evaluation has converted, by their type, each to what it became: a list read again, as a map's
// value in a loop is, is not walked again. An evaluation that used them drops them as it ends, as the host's data may
// change before the next; one run inside it shares them, as it shares the host's data.
let adaptedLists = null

// A value of the host read as the type it was declared, however deep: a list's elements as they are read whole,
// an optional's value; what is of another kind is left for the operation that takes it to refuse
function adaptValue(v, type) {
  if (v === null && type.nullable === true) return v
  switch (type.kind) {
    case 'decimal': return adaptDecimal(v)
    case 'timestamp': return adaptTimestamp(v)
    case 'duration': return adaptDuration(v)
    case 'optional':
      if (!isOpt(v) || v.value === undefined) return v
      if (isStr(v.value)) charge(v.value.length)
      return optOf(adaptValue(v.value, type.of))
    case 'list': {
      if (!isList(v)) return v
      let done = adaptedLists?.get(type)
      if (done?.has(v)) return done.get(v)
      charge(v.length)
      let out = null
      for (let i = 0; i < v.length; i++) {
        // a string it reads is charged as OP.ADAPT charges one
        if (isStr(v[i])) charge(v[i].length)
        const e = adaptValue(v[i], type.elem)
        if (isError(e)) return e
        if (e !== v[i]) (out ??= v.slice())[i] = e
      }
      if (done === undefined) (adaptedLists ??= new Map()).set(type, done = new Map())
      done.set(v, out ?? v)
      if (out !== null) done.set(out, out)
      return out ?? v
    }
    default: return v
  }
}

// A value as the host gets it: a decimal as its string, in a list, a map's values or an optional as well. Each list,
// map or optional is converted once, however many places hold it, so a value that shares its parts (a list of two of
// the same list, doubled again) costs its distinct parts, as building it did; a list or a map is charged its length.
function toHost(v, seen = new Map()) {
  if (v instanceof Decimal) return D.toString(v)
  if (v === null || typeof v !== 'object') return v
  if (seen.has(v)) return seen.get(v)
  let out = v
  if (isList(v)) {
    charge(v.length)
    seen.set(v, v)
    for (let i = 0; i < v.length; i++) {
      const e = v[i]
      const h = typeof e === 'object' && e !== null ? toHost(e, seen) : e
      if (h !== e) {
        if (out === v) { out = v.slice(); seen.set(v, out) }
        out[i] = h
      }
    }
  } else if (isMap(v)) {
    charge(v.size)
    seen.set(v, v)
    for (const [k, e] of v) {
      const h = typeof e === 'object' && e !== null ? toHost(e, seen) : e
      if (h !== e) {
        if (out === v) { out = new Map(v); seen.set(v, out) }
        out.set(k, h)
      }
    }
  } else if (isOpt(v) && v.value !== undefined) {
    const h = toHost(v.value, seen)
    if (h !== v.value) out = new Optional(h)
    seen.set(v, out)
  }
  return out
}

// ---------------------------------------------------------------------------
// Timezone helper
// ---------------------------------------------------------------------------

const _tzFmtCache = new Map()

// Milliseconds at the start of a UTC day; Date.UTC would read a year before 100 as 19xx
function utcDay(year, month, day) {
  const d = new Date(0)
  d.setUTCFullYear(year, month, day)
  return d.getTime()
}

function getTimezoneComponents(ms, tz) {
  // a fixed offset needs no formatter: the instant moved by it, read in UTC. cel-go reads one of hours and minutes
  // of any digits, signed or not ("+5:30", "05:30"), the hours to 23 and the minutes to 59
  const offset = /^([+-]?)(\d+):(\d+)$/.exec(tz)
  if (offset !== null) {
    if (Number(offset[2]) > 23 || Number(offset[3]) > 59) throw new RangeError(`invalid offset ${tz}`)
    const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1)
    const d = new Date(ms + minutes * 60000)
    return {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
    }
  }

  // an offset has its colon: Intl also reads +0530 and +05, which cel-go does not
  if (/^[+\-\d]/.test(tz)) throw new RangeError(`invalid offset ${tz}`)

  // reading a date through a formatter takes about as long as hundreds of instructions
  charge(256)
  let fmt = _tzFmtCache.get(tz)
  if (!fmt) {
    // a formatter takes tens of microseconds to build: what thousands of instructions cost
    charge(4096)
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23', era: 'short',
    })
    // spellings of zones are many (case varies): the cache keeps the latest
    if (_tzFmtCache.size >= 64) _tzFmtCache.delete(_tzFmtCache.keys().next().value)
    _tzFmtCache.set(tz, fmt)
  }

  const parts = fmt.formatToParts(new Date(ms))
  const m = {}
  for (const { type, value } of parts) m[type] = type === 'era' ? value : parseInt(value, 10)
  // a year before 1 is written as a year of the era before it: 1 BC is year 0
  if (m.era === 'BC' || m.era === 'B') m.year = 1 - m.year
  return m // { year, month, day, hour, minute, second }
}

// ---------------------------------------------------------------------------
// Duration parser helper
// ---------------------------------------------------------------------------

const DURATION_UNITS = [
  ['ms', 1000000n], ['us', 1000n], ['µs', 1000n], ['μs', 1000n], ['ns', 1n],
  ['h', 3600000000000n], ['m', 60000000000n], ['s', 1000000000n],
]
const MAX_DUR_NS = 315576000000999999999n

// A duration as Go's time.ParseDuration reads it ("300ms", "1.5h", "2h45m", "-1h"), to the nanosecond: a fraction
// past one is cut. A duration, or an error where the string is none or out of range.
function parseDuration(s) {
  let i = 0
  let negative = false
  if (s[0] === '-' || s[0] === '+') { negative = s[0] === '-'; i++ }
  if (s.slice(i) === '0') return { __celDuration: true, ms: 0, ns: 0 }
  if (i >= s.length) return celError(`duration() cannot parse: '${show(s)}'`)
  let total = 0n
  while (i < s.length) {
    const start = i
    while (i < s.length && s[i] >= '0' && s[i] <= '9') i++
    const whole = s.slice(start, i)
    let fraction = ''
    if (s[i] === '.') {
      const from = ++i
      while (i < s.length && s[i] >= '0' && s[i] <= '9') i++
      fraction = s.slice(from, i)
    }
    if (whole === '' && fraction === '') return celError(`duration() cannot parse: '${show(s)}'`)
    const unit = DURATION_UNITS.find(([name]) => s.startsWith(name, i))
    if (!unit) return celError(`duration() cannot parse: '${show(s)}'`)
    i += unit[0].length
    total += BigInt(whole || '0') * unit[1]
    if (fraction !== '') total += BigInt(fraction) * unit[1] / 10n ** BigInt(fraction.length)
  }
  if (total > MAX_DUR_NS) return celError('duration overflow')
  const [ms, ns] = fromNs(negative ? -total : total)
  return { __celDuration: true, ms, ns }
}

// ---------------------------------------------------------------------------
// Pooled stack buffers — reused across evaluations to avoid per-call alloc
// ---------------------------------------------------------------------------
// `new Array(256)` + `new Uint8Array(256)` on every call is a meaningful
// fraction of short-expression evaluation cost. Keep one set at module scope
// and check out on entry, return on exit. A custom function can synchronously
// call evaluate() again from OP.CALL (see callCustom) — that nested call
// takes a fresh allocation via the `fromPool === false` path so the outer
// call's buffers stay intact.

const STACK_INITIAL_CAPACITY = 64
const STACK_MIN_CAPACITY = 16

let pooledStack = (() => {
  const a = new Array(STACK_INITIAL_CAPACITY)
  for (let i = 0; i < STACK_INITIAL_CAPACITY; i++) a[i] = undefined
  return a
})()
let pooledUintFlags = new Uint8Array(STACK_INITIAL_CAPACITY)
let pooledInUse = false

// Pooled activation vars array. Grows monotonically to the largest varTable
// seen; re-entrant calls take a fresh alloc so the outer call's slots stay
// intact. Gated by the same `pooledInUse` flag as the stack pool — they
// check out and return together.
//
// A separate sentinel for 0-var programs was tried and regressed list-heavy
// benchmarks ~20%: its PACKED_SMI_ELEMENTS kind differs from pooledVars'
// HOLEY kind, which polymorphises the dispatch function's `vars` parameter
// shape across calls. Using pooledVars even for 0-var programs keeps the
// parameter shape stable. LOAD_VAR is never emitted for 0-var programs,
// so no read of `vars` actually fires.
const VARS_INITIAL_CAPACITY = 8

let pooledVars = (() => {
  const a = new Array(VARS_INITIAL_CAPACITY)
  for (let i = 0; i < VARS_INITIAL_CAPACITY; i++) a[i] = undefined
  return a
})()

// The highest slot the last call's program reaches — bounds the pooledUintFlags reset on the next entry.
let _lastHw = -1

// ---------------------------------------------------------------------------
// Main evaluate() function — V8-optimised dispatch loop
// ---------------------------------------------------------------------------

const NO_LOCALS = []


/**
 * Evaluate encoded bytecode against an activation object.
 *
 * @param {object} program   - decoded program: { consts, constUintFlags, hasUintConsts, varTable, opcodes, operands }
 * @param {object} activation - map of variable name → value
 * @returns {*} the result value
 */
function accumAppend(acc, v) {
  if (!(acc instanceof Accum)) return isError(acc) ? acc : celError('malformed program: LOOP_APPEND to no list being built')
  if (isError(v)) return v
  acc.items.push(v)
  return acc
}

function accumDone(acc) {
  return acc instanceof Accum || acc instanceof AccumMap ? acc.items : acc
}

// transformMapEntry's step: each entry of the map its expression gave, a key the result holds an error
function insertAll(acc, m) {
  if (isError(m)) return m
  if (!isMap(m) && !isStruct(m)) return celError(`transformMapEntry takes an expression of a map, got ${celTypeName(m)}`)
  for (const [k, v] of isMap(m) ? m : Object.entries(m)) {
    const out = accumInsert(acc, k, v)
    if (isError(out)) return out
  }
  return acc
}

function accumInsert(acc, k, v) {
  if (!(acc instanceof AccumMap)) return isError(acc) ? acc : celError('malformed program: INSERT into no map being built')
  if (isError(k)) return k
  if (isError(v)) return v
  if (typeof k !== 'string' && typeof k !== 'bigint' && typeof k !== 'boolean') {
    return celError(`a map key must be int, uint, bool or string, got ${celTypeName(k)}`)
  }
  if (mapGet(acc.items, k) !== MISSING) return celError(`repeated key: '${show(k)}'`)
  acc.items.set(k, v)
  return acc
}


// The work of EQ, NEQ and IN that grows within the instruction, charged against what is left of the limit as it
// goes (see charge()); the loop adds what was spent. CALL keeps its own inline: through a helper, JavaScriptCore
// inlined callBuiltin into the loop and slowed every loop after the first call several times over
function eqCharged(a, b, left, max) {
  budget = left; spent = 0; budgetMax = max
  const r = celEq(a, b)
  budget = Infinity
  return r
}

function inCharged(val, container, left, max) {
  budget = left; spent = 0; budgetMax = max
  const r = celIn(val, container)
  budget = Infinity
  return r
}

// The lists and sets extensions, as cel-go has them. Each charges its work before it does it: a sort its
// comparisons, a set function every pair it may compare, a range or a flattening every element it makes.

// sort() and sortBy() order values of one comparable kind; a NaN goes last, as in cel-go
function sortKind(v) {
  switch (typeof v) {
    case 'bigint': return 'int'
    case 'number': return 'double'
    case 'boolean': return 'bool'
    case 'string': return 'string'
  }
  if (isBytes(v)) return 'bytes'
  if (isTimestamp(v)) return 'timestamp'
  if (isDuration(v)) return 'duration'
  if (v instanceof Decimal) return 'decimal'
  return null
}

function compareSortable(a, b) {
  switch (typeof a) {
    case 'string': return compareStrings(a, b)
    case 'bigint': return a < b ? -1 : a > b ? 1 : 0
    case 'boolean': return (a ? 1 : 0) - (b ? 1 : 0)
    case 'number':
      if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) - Number.isNaN(b)
      return a < b ? -1 : a > b ? 1 : 0
  }
  if (isBytes(a)) {
    for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
    return a.length - b.length
  }
  if (a instanceof Decimal) return D.compare(a, b)
  return a.ms - b.ms || nsOf(a) - nsOf(b)
}

function sortOrder(items) {
  if (items.length === 0) return null
  const kind = sortKind(items[0])
  for (const v of items) {
    const k = sortKind(v)
    if (k === null || kind === null) return celError('list elements must be comparable')
    if (k !== kind) return celError('list elements must have the same type')
  }
  // each comparison may read the strings or bytes it compares
  let read = items.length
  if (kind === 'string' || kind === 'bytes') for (const v of items) read += v.length
  charge(read * Math.ceil(Math.log2(items.length + 1)))
  return null
}

// distinct() finds a scalar among those kept by a Set of its kind, under a key equal values share (1, 1u and
// 1.0 alike), and compares any other value with those of its kind kept so far
const SAFE = BigInt(Number.MAX_SAFE_INTEGER)

function distinct(list) {
  charge(list.length)
  const scalars = new Set(); const strings = new Set(); const instants = new Set(); const spans = new Set()
  const others = []; const decimals = []
  const out = []
  for (const v of list) {
    let set = scalars; let key = v
    if (typeof v === 'string') set = strings
    else if (typeof v === 'bigint') key = v >= -SAFE && v <= SAFE ? Number(v) : v
    else if (typeof v === 'number') key = Number.isNaN(v) ? undefined : Number.isSafeInteger(v) || !Number.isInteger(v) ? v + 0 : BigInt(v)
    else if (isTimestamp(v)) { set = instants; key = `${v.ms}.${nsOf(v)}` }
    else if (isDuration(v)) { set = spans; key = `${v.ms}.${nsOf(v)}` }
    else if (typeof v !== 'boolean' && v !== null) key = undefined
    if (key !== undefined) {
      // a number equal to a decimal kept is that decimal
      if (set.has(key)) continue
      if (decimals.length > 0 && set === scalars && (typeof v === 'bigint' || typeof v === 'number')) {
        charge(decimals.length)
        if (decimals.some(d => celEq(d, v) === true)) continue
      }
      set.add(key); out.push(v)
    } else if (v instanceof Decimal) {
      charge(out.length)
      if (!out.some(o => isNumber(o) && celEq(o, v) === true)) { decimals.push(v); out.push(v) }
    } else {
      charge(others.length)
      if (!others.some(o => celEq(o, v) === true)) { others.push(v); out.push(v) }
    }
  }
  return out
}

function flatten(list, depth, out) {
  for (const v of list) {
    charge(1)
    if (depth > 0 && isList(v)) flatten(v, depth - 1, out)
    else out.push(v)
  }
  return out
}

// whether every element of b equals one of a
function containsAll(a, b) {
  charge(a.length * b.length)
  return b.every(e => a.some(x => celEq(x, e) === true))
}

// A map literal's entries from the stack: an error among them is the literal, a {?k: v} of none is left out
function buildMap(stack, base, n) {
  const map = new Map()
  for (let i = 0; i < n; i++) {
    const k = stack[base + i * 2]; const v = stack[base + i * 2 + 1]
    if (isError(k)) return k
    if (isError(v)) return v
    if (typeof k !== 'string' && typeof k !== 'bigint' && typeof k !== 'boolean') {
      return celError(`a map key must be int, uint, bool or string, got ${celTypeName(k)}`)
    }
    if (v instanceof OptElem && v.value === undefined) continue
    if (mapGet(map, k) !== MISSING) return celError(`repeated key: '${show(k)}'`)
    map.set(k, v instanceof OptElem ? v.value : v)
  }
  return map
}

// The iterator of a comprehension's range: a list's indices and elements, a map's or an object's keys and, for
// two variables, values (one variable takes the keys as the values); else an error
function iterOver(range, two) {
  if (isList(range)) return new Iter(null, range, 0)
  if (isMap(range)) {
    const keys = [...range.keys()]
    return two ? new Iter(keys, [...range.values()], 2 * keys.length) : new Iter(null, keys, keys.length)
  }
  if (isStruct(range)) {
    const keys = structKeys(range)
    return two ? new Iter(keys, keys.map(k => structGet(range, k)), 2 * keys.length) : new Iter(null, keys, keys.length)
  }
  return isError(range) ? range : celError(`cannot iterate over ${celTypeName(range)}`)
}

function celNot(v) {
  if (isError(v)) return v
  return isBool(v) ? !v : celError(`! requires bool, got ${celTypeName(v)}`)
}

// The optional and logical opcodes' work, kept out of the dispatch loops: JavaScriptCore optimises a smaller
// loop markedly better, and a call this small is inlined where it is hot
function optOf(v) {
  return isError(v) ? v : new Optional(v)
}

function optOrValue(opt, def) {
  if (isError(def) && !isError(opt)) return def
  if (isOpt(opt)) return opt.value === undefined ? def : opt.value
  return isError(opt) ? opt : celError(`orValue() requires optional, got ${celTypeName(opt)}`)
}

function optElement(v) {
  if (isOpt(v)) return new OptElem(v.value)
  return isError(v) ? v : celError(`an optional element requires optional, got ${celTypeName(v)}`)
}

function optOfNonZero(v) {
  if (isError(v)) return v
  const isZero = v === null || v === false || v === 0n || v === 0 || v === '' ||
    (v instanceof Uint8Array && v.length === 0) ||
    (Array.isArray(v) && v.length === 0) ||
    (isMap(v) && v.size === 0) || (isStruct(v) && structKeys(v).length === 0) ||
    ((isDuration(v) || isTimestamp(v)) && v.ms === 0 && nsOf(v) === 0) || (v instanceof Decimal && D.isZero(v))
  return new Optional(isZero ? undefined : v)
}

function optHasValue(v) {
  if (isError(v)) return v
  return isOpt(v) ? v.value !== undefined : celError(`an optional is required, got ${celTypeName(v)}`)
}

// CEL's commutative && and ||: an error on one side gives way to the side that decides; a right side that is
// no bool is an error
function logicalAnd(lhs, right) {
  const rhs = isBool(right) || isError(right) ? right : celError(`no such overload: && of ${celTypeName(right)}`)
  if (lhs === false || rhs === false) return false
  if (lhs === true && rhs === true) return true
  if (lhs === true) return rhs
  if (rhs === true) return lhs
  return isError(lhs) ? lhs : rhs
}

function logicalOr(lhs, right) {
  const rhs = isBool(right) || isError(right) ? right : celError(`no such overload: || of ${celTypeName(right)}`)
  if (lhs === true || rhs === true) return true
  if (lhs === false && rhs === false) return false
  if (lhs === false) return rhs
  if (rhs === false) return lhs
  return isError(lhs) ? lhs : rhs
}

/**
 * evaluate(), and `meter.cost` set to what the evaluation spent, however it ends: its cost as it returned, which the
 * dispatch loop leaves on the program, its limit where it ran past it, what it had spent where a custom function
 * threw or a builtin failed, and where nothing tells, the limit. A wrapper of its own, so an evaluation nobody meters
 * pays nothing for it.
 */
export function evaluateMetered(program, activation, customFunctionTable, maxCost, meter) {
  program.cost = -1
  try {
    const result = evaluate(program, activation, customFunctionTable, maxCost)
    meter.cost = program.cost
    return result
  } catch (e) {
    meter.cost = e === hostThrown ? hostErrorCost
      : e instanceof EvaluationError && e.cost !== undefined ? e.cost
        : e === pricedError && pricedCost >= 0 ? pricedCost
          : program.cost >= 0 ? program.cost
            : Number.isFinite(maxCost) ? maxCost : 0
    throw e
  }
}

export function evaluate(program, activation, customFunctionTable, maxCost = Infinity) {
  // The pooled buffers unless re-entrant, grown once here so the loops need no bounds checks (an instruction pushes
  // one slot at most); the loops live outside this function's try/finally. A program that makes no uint, which
  // assemble() finds (no uint constant, uint() or *_UINT or AS_UINT instruction), runs the loop without uint flags.
  const fromPool = !pooledInUse
  // one evaluating within another (from a custom function or a getter) may run within a builtin of it, whose budget
  // it leaves as it was
  let outerBudget = Infinity
  let outerSpent = 0
  let outerBudgetMax = Infinity
  let outerProgram = null
  if (!fromPool) {
    outerBudget = budget
    outerSpent = spent
    outerBudgetMax = budgetMax
    outerProgram = evaluating
    budget = Infinity
  }
  evaluating = program
  const useFastPath = !program.hasUintConsts
  const len = program.opcodes.length
  // no cap: past one, uintFlags (a fixed Uint8Array) would drop the flags of the slots above it
  const requiredCapacity = len < STACK_MIN_CAPACITY ? STACK_MIN_CAPACITY : len
  const varTable = program.varTable
  const n = varTable.length
  let stack, uintFlags, vars

  if (fromPool) {
    pooledInUse = true
    if (pooledStack.length < requiredCapacity) {
      let newCap = pooledStack.length
      while (newCap < requiredCapacity) newCap *= 2
      const grown = new Array(newCap)
      for (let i = 0; i < newCap; i++) grown[i] = undefined
      pooledStack = grown
      // Both buffers must resize together: a later slow-path call at depth
      // N requires uintFlags.length >= N, even if this call is the fast path.
      pooledUintFlags = new Uint8Array(newCap)
      _lastHw = -1
    } else if (!useFastPath && _lastHw >= 0) {
      // LOAD_VAR and other opcodes push without setting uintFlags[sp]; they
      // rely on the slot being 0. Reset only the range touched by the prior
      // call — slots above _lastHw are still 0 by induction (only PUSH_CONST
      // writes a non-zero flag, and it only writes at the live sp).
      // Fast-path calls never read uintFlags, so we can skip this entirely.
      if (_lastHw < 4) {
        for (let i = 0; i <= _lastHw; i++) pooledUintFlags[i] = 0
      } else {
        pooledUintFlags.fill(0, 0, _lastHw + 1)
      }
    }
    stack = pooledStack
    uintFlags = pooledUintFlags

    if (pooledVars.length < n) {
      let newCap = pooledVars.length
      while (newCap < n) newCap *= 2
      const grown = new Array(newCap)
      for (let i = 0; i < newCap; i++) grown[i] = undefined
      pooledVars = grown
    }
    vars = pooledVars
    // Skip fill when activation is null — the prior call's finally cleared
    // slots [0..prior-n) to undefined, and any slots beyond that stay
    // undefined from init. LOAD_VAR correctly reads undefined either way.
    if (n > 0 && activation != null) {
      for (let i = 0; i < n; i++) {
        const name = varTable[i]
        vars[i] = Object.hasOwn(activation, name) ? activation[name] : undefined
      }
    }
  } else {
    stack = new Array(requiredCapacity)
    for (let i = 0; i < requiredCapacity; i++) stack[i] = undefined
    uintFlags = new Uint8Array(requiredCapacity)

    // Re-entrant path: fresh vars array. Pre-fill with undefined so the
    // element kind matches pooledVars (HOLEY) — avoids polymorphising the
    // dispatch function's `vars` parameter shape.
    vars = new Array(n > 0 ? n : VARS_INITIAL_CAPACITY)
    if (n > 0 && activation != null) {
      for (let i = 0; i < n; i++) {
        const name = varTable[i]
        vars[i] = Object.hasOwn(activation, name) ? activation[name] : undefined
      }
    } else {
      for (let i = 0; i < vars.length; i++) vars[i] = undefined
    }
  }
  const locals = program.localCount > 0 ? new Array(program.localCount) : NO_LOCALS
  // an evaluation a custom function or a getter runs leaves the instruction of the one it runs in as it was
  const outerPc = errAt.pc
  const decimalsBefore = decimalsMade

  // an error the loop ends with is thrown once the state is put back: a throw costs more than the rest of a short
  // evaluation, and one caught here only to be thrown again twice that
  let result
  try {
    result = useFastPath
      ? evaluateDispatchNoUint(program, customFunctionTable, stack, vars, locals, maxCost, decimalsBefore)
      : evaluateDispatch(program, customFunctionTable, stack, uintFlags, vars, locals, maxCost, decimalsBefore)
    if (!(result instanceof ErrorValue)) return decimalsMade !== decimalsBefore && typeof result === 'object' && result !== null ? toHost(result) : result
    // where it arose, or else the instruction that returned it, which errAt holds until the state is put back
    if (result._instrIndex < 0) result = new ErrorValue(result.message, errAt.pc)
  } catch (e) {
    if (e === hostThrown || e === null || typeof e !== 'object') throw e
    // a value of the activation nested deeper than the call stack, compared, formatted or flattened; and a program
    // that decodes may still be malformed (one written by hand): what it breaks in the VM is its error
    pricedError = e instanceof EvaluationError ? e
      : e instanceof RangeError && /call stack/i.test(e.message) ? new EvaluationError('a value is nested too deeply to evaluate')
        : new EvaluationError(`malformed program: ${e.message}`)
    pricedCost = budget === Infinity ? -1 : budgetMax - budget + spent
    throw pricedError
  } finally {
    budget = outerBudget
    if (!fromPool) {
      spent = outerSpent
      budgetMax = outerBudgetMax
      evaluating = outerProgram
    }
    errAt.pc = outerPc
    if (adaptedLists !== null) adaptedLists = null
    if (fromPool) {
      // Clear the slots the program can reach, which decode() measured, so evaluate-scoped intermediates are
      // eligible for GC; slots above it were never written, so the pool invariant "slots > hw are undefined"
      // holds. A watermark kept as it ran cost a tenth of a loop's pass.
      const hw = program.maxStack - 1
      for (let i = 0; i <= hw; i++) stack[i] = undefined
      for (let i = 0; i < n; i++) vars[i] = undefined
      _lastHw = hw
      pooledInUse = false
    }
  }
  throw new EvaluationError(result.message, result._instrIndex)
}

// Every instruction that leaves a value of its own clears its slot's uint flag as it breaks, or the flag of what
// the slot held before would stay with the new value; CALL sets its own (a uint() result is a uint).
function evaluateDispatch(program, customFunctionTable, stack, uintFlags, vars, locals, maxCost, decimalsBefore) {
  const { consts, constUintFlags, opcodes, operands, varTable } = program
  const len = opcodes.length

  let sp = -1
  const here = errAt

  // Program counter
  let pc = 0

  // a loop's pass costs the instructions of its body, and a value an instruction makes or reads whole costs its
  // size (see sizeOf); code that does not loop runs once, so it needs no count
  let cost = 0

  while (pc < len) {
    const op = opcodes[pc]
    const operand = operands[pc]
    here.pc = pc++

    switch (op) {
      // ── Push / Load ───────────────────────────────────────────────────────
      case 0 /* PUSH_CONST */: {
        stack[++sp] = consts[operand]
        uintFlags[sp] = constUintFlags[operand]
        break
      }

      case 1 /* LOAD_VAR */: {
        const v = vars[operand]
        stack[++sp] = v !== undefined ? v : celError(`no such variable: '${varTable[operand]}'`)
        { uintFlags[sp] = 0; break }
      }

      case 50 /* LOAD_VAR_OR_TYPE */: {
        const v = vars[operand]
        stack[++sp] = v !== undefined ? v : varTable[operand]
        { uintFlags[sp] = 0; break }
      }

      case 35 /* LOAD_LOCAL */: {
        const v = locals[operand]
        stack[++sp] = v !== undefined ? v : celError('no value: an element left undefined, or a local read before it is written')
        uintFlags[sp] = 0
        break
      }

      case 36 /* STORE_LOCAL */: {
        locals[operand] = stack[sp--]
        break
      }

      case 2 /* POP */: {
        sp--
        break
      }

      case 3 /* RETURN */: {
        program.cost = cost
        return stack[sp]
      }

      // ── Jumps ─────────────────────────────────────────────────────────────
      case 4 /* JUMP */: {
        pc += operand
        break
      }

      case 7 /* JUMP_IF_FALSE_K */: {
        // Peek (keep on stack)
        const cond = stack[sp]
        // false → jump (short-circuit); error/non-bool → fall through (evaluate right)
        if (cond === false) pc += operand
        else if (!isBool(cond) && !isError(cond)) stack[sp] = celError(`no such overload`)
        break
      }

      case 8 /* JUMP_IF_TRUE_K */: {
        // Peek (keep on stack)
        const cond = stack[sp]
        // true → jump (short-circuit); error/non-bool → fall through (evaluate right)
        if (cond === true) pc += operand
        else if (!isBool(cond) && !isError(cond)) stack[sp] = celError(`no such overload`)
        break
      }

      // ── Arithmetic ────────────────────────────────────────────────────────
      case 9 /* ADD */: {
        const bIsUint = uintFlags[sp]
        const b = stack[sp--]; const aIsUint = uintFlags[sp]; const a = stack[sp]
        const bothUint = aIsUint && bIsUint
        if (bothUint && isInt(a) && isInt(b)) {
          stack[sp] = checkUintOverflow(a + b)
        } else {
          if ((typeof a === 'object' || typeof a === 'string') && (cost += sizeOf(a) + sizeOf(b)) > maxCost) throw costExceeded(maxCost, pc - 1)
          stack[sp] = celAdd(a, b)
        }
        if (bothUint) uintFlags[sp] = 1
        else uintFlags[sp] = 0
        break
      }
      case 10 /* SUB */: {
        const bIsUint = uintFlags[sp]
        const b = stack[sp--]; const aIsUint = uintFlags[sp]; const a = stack[sp]
        const bothUint = aIsUint && bIsUint
        if (bothUint && isInt(a) && isInt(b)) {
          stack[sp] = checkUintOverflow(a - b)
        } else {
          stack[sp] = celSub(a, b)
        }
        if (bothUint) uintFlags[sp] = 1
        else uintFlags[sp] = 0
        break
      }
      case 11 /* MUL */: {
        const bIsUint = uintFlags[sp]
        const b = stack[sp--]; const aIsUint = uintFlags[sp]; const a = stack[sp]
        const bothUint = aIsUint && bIsUint
        if (bothUint && isInt(a) && isInt(b)) {
          stack[sp] = checkUintOverflow(a * b)
        } else {
          stack[sp] = celMul(a, b)
        }
        if (bothUint) uintFlags[sp] = 1
        else uintFlags[sp] = 0
        break
      }
      case 12 /* DIV */: {
        const bIsUint = uintFlags[sp]
        const b = stack[sp--]; const aIsUint = uintFlags[sp]; const a = stack[sp]
        const bothUint = aIsUint && bIsUint
        stack[sp] = bothUint && isInt(a) && isInt(b) ? celUintArith(55 /* DIV_UINT */, a, b) : celDiv(a, b)
        if (bothUint) uintFlags[sp] = 1
        else uintFlags[sp] = 0
        break
      }
      case 13 /* MOD */: {
        const bIsUint = uintFlags[sp]
        const b = stack[sp--]; const aIsUint = uintFlags[sp]; const a = stack[sp]
        const bothUint = aIsUint && bIsUint
        stack[sp] = bothUint && isInt(a) && isInt(b) ? celUintArith(56 /* MOD_UINT */, a, b) : celMod(a, b)
        if (bothUint) uintFlags[sp] = 1
        else uintFlags[sp] = 0
        break
      }
      case 15 /* NEG */: {
        if (uintFlags[sp]) {
          stack[sp] = celError('no such overload: -uint')
        } else {
          stack[sp] = celNeg(stack[sp])
        }
        uintFlags[sp] = 0
        break
      }

      // arithmetic the checker found to be of uints, whatever flags its operands carry
      case 52 /* ADD_UINT */: case 53 /* SUB_UINT */: case 54 /* MUL_UINT */: case 55 /* DIV_UINT */: case 56 /* MOD_UINT */: {
        const b = stack[sp--]
        stack[sp] = celUintArith(op, stack[sp], b)
        uintFlags[sp] = isInt(stack[sp]) ? 1 : 0
        break
      }
      case 57 /* AS_UINT */: {
        const v = stack[sp]
        if (isInt(v)) {
          stack[sp] = BigInt.asUintN(64, v)
          uintFlags[sp] = 1
        }
        break
      }
      case 65 /* ADAPT */: {
        stack[sp] = adaptOp(operand, stack[sp], consts, maxCost - cost, maxCost)
        cost += spent
        { uintFlags[sp] = 0; break }
      }

      // ── Comparison ────────────────────────────────────────────────────────
      case 16 /* EQ */: {
        const b = stack[sp--]; const a = stack[sp]
        if (typeof a === 'object' && a !== null) {
          stack[sp] = eqCharged(a, b, maxCost - cost, maxCost)
          cost += spent
        } else {
          if (typeof a === 'string' && (cost += a.length) > maxCost) throw costExceeded(maxCost, pc - 1)
          stack[sp] = celEq(a, b)
        }
        { uintFlags[sp] = 0; break }
      }
      case 17 /* NEQ */: {
        const b = stack[sp--]; const a = stack[sp]
        let r
        if (typeof a === 'object' && a !== null) {
          r = eqCharged(a, b, maxCost - cost, maxCost)
          cost += spent
        } else {
          if (typeof a === 'string' && (cost += a.length) > maxCost) throw costExceeded(maxCost, pc - 1)
          r = celEq(a, b)
        }
        stack[sp] = isError(r) ? r : !r
        { uintFlags[sp] = 0; break }
      }
      case 18 /* LT */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLt(a, b)
        { uintFlags[sp] = 0; break }
      }
      case 19 /* LE */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLe(a, b)
        { uintFlags[sp] = 0; break }
      }
      case 20 /* GT */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLt(b, a)
        { uintFlags[sp] = 0; break }
      }
      case 21 /* GE */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLe(b, a)
        { uintFlags[sp] = 0; break }
      }

      // ── Logic ─────────────────────────────────────────────────────────────
      case 22 /* NOT */: {
        stack[sp] = celNot(stack[sp])
        { uintFlags[sp] = 0; break }
      }

      // ── Collections ───────────────────────────────────────────────────────
      case 24 /* BUILD_LIST */: {
        const n = operand
        const list = new Array(n)
        for (let i = n - 1; i >= 0; i--) list[i] = stack[sp--]
        stack[++sp] = buildList(list)
        { uintFlags[sp] = 0; break }
      }
      case 25 /* BUILD_MAP */: {
        // keys and values were pushed in turn: k0, v0, k1, v1, ...
        const base = sp - operand * 2 + 1
        stack[base] = buildMap(stack, base, operand)
        sp = base
        { uintFlags[sp] = 0; break }
      }
      case 26 /* INDEX */: {
        const idx = stack[sp--]; const obj = stack[sp]
        if (Array.isArray(obj) && typeof idx === 'bigint') {
          const i = Number(idx)
          stack[sp] = i >= 0 && i < obj.length && obj[i] !== undefined ? obj[i] : celIndex(obj, idx)
        } else {
          if ((cost += indexCost(obj, idx)) > maxCost) throw costExceeded(maxCost, pc - 1)
          stack[sp] = celIndex(obj, idx)
        }
        { uintFlags[sp] = 0; break }
      }
      case 27 /* IN */: {
        const container = stack[sp--]; const val = stack[sp]
        if ((cost += sizeOf(container) + (typeof val === 'string' ? val.length : 0)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = inCharged(val, container, maxCost - cost, maxCost)
        cost += spent
        { uintFlags[sp] = 0; break }
      }

      // ── Field access ──────────────────────────────────────────────────────
      case 28 /* SELECT */: {
        stack[sp] = celSelect(stack[sp], consts[operand])
        { uintFlags[sp] = 0; break }
      }
      case 29 /* HAS_FIELD */: {
        stack[sp] = celHasField(stack[sp], consts[operand])
        { uintFlags[sp] = 0; break }
      }

      // ── Function call ─────────────────────────────────────────────────────
      case 30 /* CALL */: {
        const builtinId = operand >>> 16
        const argc = operand & 0xFFFF
        for (let i = 0; i < argc; i++) cost += sizeOf(stack[sp - i])
        if (cost > maxCost) throw costExceeded(maxCost, pc - 1)
        let result
        budget = maxCost - cost; spent = 0; budgetMax = maxCost
        if (builtinId >= 128) {
          result = callCustom(builtinId, argc, stack, sp, customFunctionTable, decimalsBefore, cost)
        } else if (builtinId === BUILTIN.TYPE_OF && uintFlags[sp] === 1 && isInt(stack[sp])) {
          result = 'uint'
        } else {
          result = callBuiltin(builtinId, argc, stack, sp)
        }
        cost += spent; budget = Infinity
        if ((cost += sizeOf(result)) > maxCost) throw costExceeded(maxCost, pc - 1)
        sp -= argc - 1
        stack[sp] = result
        // uint() makes a uint, and dyn() keeps one
        if (builtinId !== BUILTIN.DYN) uintFlags[sp] = builtinId === BUILTIN.TO_UINT && isInt(result) ? 1 : 0
        break
      }

      case 31 /* SIZE */: {
        const v = stack[sp]
        if ((typeof v === 'string' || isStruct(v)) && (cost += sizeOf(v)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celSize(v)
        { uintFlags[sp] = 0; break }
      }

      // ── Comprehension ─────────────────────────────────────────────────────
      case 32 /* ITER_INIT */:
      case 61 /* ITER_INIT2 */: {
        // a range that cannot be iterated is the comprehension's result: the operand jumps past it
        const iter = iterOver(stack[sp], op === 61 /* ITER_INIT2 */)
        stack[sp] = iter
        uintFlags[sp] = 0
        if (!(iter instanceof Iter)) { pc += operand; break }
        if ((cost += iter.listed) > maxCost) throw costExceeded(maxCost, pc - 1)
        break
      }

      case 33 /* ITER_NEXT */:
      case 62 /* ITER_NEXT2 */: {
        const iter = stack[sp]
        // a pass costs the instructions of the loop's body, which its exit jumps over
        if ((cost += 1 + (operand >> 16)) > maxCost) throw costExceeded(maxCost, pc - 1)
        if (!(iter instanceof Iter)) throw new EvaluationError('malformed program: ITER_NEXT over no iterator', pc - 1)
        if (iter.idx >= iter.values.length) {
          pc += operand >> 16
        } else if (op === 33 /* ITER_NEXT */) {
          locals[operand & 0xFFFF] = iter.values[iter.idx++]
        } else {
          // two variables take the index or key first
          locals[operand & 0xFFFF] = iter.keys === null ? BigInt(iter.idx) : iter.keys[iter.idx]
          locals[(operand & 0xFFFF) + 1] = iter.values[iter.idx++]
        }
        break
      }

      case 34 /* ITER_POP */: {
        sp--
        break
      }

      // ── Optional types ────────────────────────────────────────────────────
      case 38 /* OPT_NONE */: {
        stack[++sp] = new Optional(undefined)
        { uintFlags[sp] = 0; break }
      }
      case 39 /* OPT_OF */: {
        stack[sp] = optOf(stack[sp])
        { uintFlags[sp] = 0; break }
      }
      case 40 /* OPT_OR_VALUE */: {
        const def = stack[sp--]
        stack[sp] = optOrValue(stack[sp], def)
        { uintFlags[sp] = 0; break }
      }
      case 37 /* OPT_SELECT */: {
        stack[sp] = celOptSelect(stack[sp], consts[operand])
        { uintFlags[sp] = 0; break }
      }
      case 51 /* OPT_ELEMENT */: {
        stack[sp] = optElement(stack[sp])
        { uintFlags[sp] = 0; break }
      }
      case 44 /* OPT_INDEX */: {
        const key = stack[sp--]
        if ((cost += indexCost(stack[sp], key)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celOptIndex(stack[sp], key)
        { uintFlags[sp] = 0; break }
      }

      case 46 /* OPT_OF_NON_ZERO */: {
        if (isStruct(stack[sp]) && (cost += sizeOf(stack[sp])) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = optOfNonZero(stack[sp])
        { uintFlags[sp] = 0; break }
      }
      case 45 /* OPT_HAS_VALUE */: {
        stack[sp] = optHasValue(stack[sp])
        { uintFlags[sp] = 0; break }
      }

      // ── Commutative logical operators ─────────────────────────────────────
      case 42 /* LOGICAL_AND */: {
        const right = stack[sp--]
        stack[sp] = logicalAnd(stack[sp], right)
        { uintFlags[sp] = 0; break }
      }
      case 43 /* LOGICAL_OR */: {
        const right = stack[sp--]
        stack[sp] = logicalOr(stack[sp], right)
        { uintFlags[sp] = 0; break }
      }

      case 58 /* ACCUM_LIST */:
      case 63 /* ACCUM_MAP */: {
        stack[++sp] = op === 58 /* ACCUM_LIST */ ? new Accum() : new AccumMap()
        { uintFlags[sp] = 0; break }
      }
      case 60 /* ACCUM_DONE */: {
        stack[sp] = accumDone(stack[sp])
        { uintFlags[sp] = 0; break }
      }

      // the end of a loop's pass: the accumulator in the slot, the jump back to ITER_NEXT
      case 66 /* LOOP_AND */:
      case 67 /* LOOP_OR */: {
        const slot = operand & 0xFFFF
        const v = op === 66 /* LOOP_AND */ ? logicalAnd(locals[slot], stack[sp--]) : logicalOr(locals[slot], stack[sp--])
        locals[slot] = v
        // decided, it leaves the loop
        if (v !== (op === 67 /* LOOP_OR */)) pc += operand >> 16
        break
      }
      case 68 /* LOOP_IF */: {
        // a test that is not true passes to the next element, and one that is no bool is the result
        const c = stack[sp--]
        if (c !== true) {
          if (c !== false) locals[operand & 0xFFFF] = isError(c) ? c : celError('no such overload')
          pc += operand >> 16
        }
        break
      }
      case 69 /* LOOP_STORE */: {
        locals[operand & 0xFFFF] = stack[sp--]
        pc += operand >> 16
        break
      }
      case 70 /* LOOP_APPEND */: {
        const slot = operand & 0xFFFF
        locals[slot] = accumAppend(locals[slot], stack[sp--])
        if (++cost > maxCost) throw costExceeded(maxCost, pc - 1)
        pc += operand >> 16
        break
      }

      case 64 /* INSERT */: {
        const v = stack[sp--]; const k = stack[sp--]
        stack[sp] = accumInsert(stack[sp], k, v)
        if (++cost > maxCost) throw costExceeded(maxCost, pc - 1)
        { uintFlags[sp] = 0; break }
      }

      default:
        throw new EvaluationError(`unknown opcode: ${op}`, pc - 1)
    }
  }

  // Should not reach here if bytecode ends with RETURN
  program.cost = cost
  return stack[sp]
}

// evaluateDispatchNoUint: specialised dispatch for programs whose const pool
// contains no uint64 literals. Relies on the invariant that the ONLY source
// of a `1` in uintFlags is PUSH_CONST reading from a constUintFlags[i] === 1
// entry; every other write is either `0` or an AND-propagation. If a future
// opcode ever sets uintFlags[sp] = 1 from something other than a uint const,
// extend hasUintConsts detection in decode() to cover it — or route all
// traffic through evaluateDispatch.
function evaluateDispatchNoUint(program, customFunctionTable, stack, vars, locals, maxCost, decimalsBefore) {
  const { consts, opcodes, operands, varTable } = program
  const len = opcodes.length

  let sp = -1
  const here = errAt
  let pc = 0

  // a loop's pass costs the instructions of its body, and a value an instruction makes or reads whole costs its
  // size (see sizeOf); code that does not loop runs once, so it needs no count
  let cost = 0

  while (pc < len) {
    const op = opcodes[pc]
    const operand = operands[pc]
    here.pc = pc++

    switch (op) {
      // ── Push / Load ───────────────────────────────────────────────────────
      case 0 /* PUSH_CONST */: {
        stack[++sp] = consts[operand]
        break
      }

      case 1 /* LOAD_VAR */: {
        const v = vars[operand]
        stack[++sp] = v !== undefined ? v : celError(`no such variable: '${varTable[operand]}'`)
        break
      }

      case 50 /* LOAD_VAR_OR_TYPE */: {
        const v = vars[operand]
        stack[++sp] = v !== undefined ? v : varTable[operand]
        break
      }

      case 35 /* LOAD_LOCAL */: {
        const v = locals[operand]
        stack[++sp] = v !== undefined ? v : celError('no value: an element left undefined, or a local read before it is written')
        break
      }

      case 36 /* STORE_LOCAL */: {
        locals[operand] = stack[sp--]
        break
      }

      case 2 /* POP */: {
        sp--
        break
      }

      case 3 /* RETURN */: {
        program.cost = cost
        return stack[sp]
      }

      // ── Jumps ─────────────────────────────────────────────────────────────
      case 4 /* JUMP */: {
        pc += operand
        break
      }

      case 7 /* JUMP_IF_FALSE_K */: {
        const cond = stack[sp]
        if (cond === false) pc += operand
        else if (!isBool(cond) && !isError(cond)) stack[sp] = celError(`no such overload`)
        break
      }

      case 8 /* JUMP_IF_TRUE_K */: {
        const cond = stack[sp]
        if (cond === true) pc += operand
        else if (!isBool(cond) && !isError(cond)) stack[sp] = celError(`no such overload`)
        break
      }

      // ── Arithmetic (no uint path — program has no uint consts) ────────────
      case 9 /* ADD */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'object' || typeof a === 'string') && (cost += sizeOf(a) + sizeOf(b)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celAdd(a, b)
        break
      }
      case 10 /* SUB */: {
        const b = stack[sp--]; const a = stack[sp]
        stack[sp] = celSub(a, b)
        break
      }
      case 11 /* MUL */: {
        const b = stack[sp--]; const a = stack[sp]
        stack[sp] = celMul(a, b)
        break
      }
      case 12 /* DIV */: {
        const b = stack[sp--]; const a = stack[sp]
        stack[sp] = celDiv(a, b)
        break
      }
      case 13 /* MOD */: {
        const b = stack[sp--]; const a = stack[sp]
        stack[sp] = celMod(a, b)
        break
      }
      case 15 /* NEG */: {
        stack[sp] = celNeg(stack[sp])
        break
      }

      // arithmetic the checker found to be of uints, whatever flags its operands carry
      case 52 /* ADD_UINT */: case 53 /* SUB_UINT */: case 54 /* MUL_UINT */: case 55 /* DIV_UINT */: case 56 /* MOD_UINT */: {
        const b = stack[sp--]
        stack[sp] = celUintArith(op, stack[sp], b)
        break
      }
      case 57 /* AS_UINT */: {
        const v = stack[sp]
        if (isInt(v)) stack[sp] = BigInt.asUintN(64, v)
        break
      }
      case 65 /* ADAPT */: {
        stack[sp] = adaptOp(operand, stack[sp], consts, maxCost - cost, maxCost)
        cost += spent
        break
      }

      // ── Comparison ────────────────────────────────────────────────────────
      case 16 /* EQ */: {
        const b = stack[sp--]; const a = stack[sp]
        if (typeof a === 'object' && a !== null) {
          stack[sp] = eqCharged(a, b, maxCost - cost, maxCost)
          cost += spent
        } else {
          if (typeof a === 'string' && (cost += a.length) > maxCost) throw costExceeded(maxCost, pc - 1)
          stack[sp] = celEq(a, b)
        }
        break
      }
      case 17 /* NEQ */: {
        const b = stack[sp--]; const a = stack[sp]
        let r
        if (typeof a === 'object' && a !== null) {
          r = eqCharged(a, b, maxCost - cost, maxCost)
          cost += spent
        } else {
          if (typeof a === 'string' && (cost += a.length) > maxCost) throw costExceeded(maxCost, pc - 1)
          r = celEq(a, b)
        }
        stack[sp] = isError(r) ? r : !r
        break
      }
      case 18 /* LT */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLt(a, b)
        break
      }
      case 19 /* LE */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLe(a, b)
        break
      }
      case 20 /* GT */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLt(b, a)
        break
      }
      case 21 /* GE */: {
        const b = stack[sp--]; const a = stack[sp]
        if ((typeof a === 'string' || typeof a === 'object') && (cost += sizeOf(a)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celLe(b, a)
        break
      }

      // ── Logic ─────────────────────────────────────────────────────────────
      case 22 /* NOT */: {
        stack[sp] = celNot(stack[sp])
        break
      }

      // ── Collections ───────────────────────────────────────────────────────
      case 24 /* BUILD_LIST */: {
        const n = operand
        const list = new Array(n)
        for (let i = n - 1; i >= 0; i--) list[i] = stack[sp--]
        stack[++sp] = buildList(list)
        break
      }
      case 25 /* BUILD_MAP */: {
        // keys and values were pushed in turn: k0, v0, k1, v1, ...
        const base = sp - operand * 2 + 1
        stack[base] = buildMap(stack, base, operand)
        sp = base
        break
      }
      case 26 /* INDEX */: {
        const idx = stack[sp--]; const obj = stack[sp]
        if (Array.isArray(obj) && typeof idx === 'bigint') {
          const i = Number(idx)
          stack[sp] = i >= 0 && i < obj.length && obj[i] !== undefined ? obj[i] : celIndex(obj, idx)
        } else {
          if ((cost += indexCost(obj, idx)) > maxCost) throw costExceeded(maxCost, pc - 1)
          stack[sp] = celIndex(obj, idx)
        }
        break
      }
      case 27 /* IN */: {
        const container = stack[sp--]; const val = stack[sp]
        if ((cost += sizeOf(container) + (typeof val === 'string' ? val.length : 0)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = inCharged(val, container, maxCost - cost, maxCost)
        cost += spent
        break
      }

      // ── Field access ──────────────────────────────────────────────────────
      case 28 /* SELECT */: {
        stack[sp] = celSelect(stack[sp], consts[operand])
        break
      }
      case 29 /* HAS_FIELD */: {
        stack[sp] = celHasField(stack[sp], consts[operand])
        break
      }

      // ── Function call ─────────────────────────────────────────────────────
      case 30 /* CALL */: {
        const builtinId = operand >>> 16
        const argc = operand & 0xFFFF
        for (let i = 0; i < argc; i++) cost += sizeOf(stack[sp - i])
        if (cost > maxCost) throw costExceeded(maxCost, pc - 1)
        let result
        budget = maxCost - cost; spent = 0; budgetMax = maxCost
        result = builtinId >= 128
          ? callCustom(builtinId, argc, stack, sp, customFunctionTable, decimalsBefore, cost)
          : callBuiltin(builtinId, argc, stack, sp)
        cost += spent; budget = Infinity
        if ((cost += sizeOf(result)) > maxCost) throw costExceeded(maxCost, pc - 1)
        sp -= argc - 1
        stack[sp] = result
        break
      }

      case 31 /* SIZE */: {
        const v = stack[sp]
        if ((typeof v === 'string' || isStruct(v)) && (cost += sizeOf(v)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celSize(v)
        break
      }

      // ── Comprehension ─────────────────────────────────────────────────────
      case 32 /* ITER_INIT */:
      case 61 /* ITER_INIT2 */: {
        // a range that cannot be iterated is the comprehension's result: the operand jumps past it
        const iter = iterOver(stack[sp], op === 61 /* ITER_INIT2 */)
        stack[sp] = iter
        if (!(iter instanceof Iter)) { pc += operand; break }
        if ((cost += iter.listed) > maxCost) throw costExceeded(maxCost, pc - 1)
        break
      }

      case 33 /* ITER_NEXT */:
      case 62 /* ITER_NEXT2 */: {
        const iter = stack[sp]
        // a pass costs the instructions of the loop's body, which its exit jumps over
        if ((cost += 1 + (operand >> 16)) > maxCost) throw costExceeded(maxCost, pc - 1)
        if (!(iter instanceof Iter)) throw new EvaluationError('malformed program: ITER_NEXT over no iterator', pc - 1)
        if (iter.idx >= iter.values.length) {
          pc += operand >> 16
        } else if (op === 33 /* ITER_NEXT */) {
          locals[operand & 0xFFFF] = iter.values[iter.idx++]
        } else {
          // two variables take the index or key first
          locals[operand & 0xFFFF] = iter.keys === null ? BigInt(iter.idx) : iter.keys[iter.idx]
          locals[(operand & 0xFFFF) + 1] = iter.values[iter.idx++]
        }
        break
      }

      case 34 /* ITER_POP */: {
        sp--
        break
      }

      // ── Optional types ────────────────────────────────────────────────────
      case 38 /* OPT_NONE */: {
        stack[++sp] = new Optional(undefined)
        break
      }
      case 39 /* OPT_OF */: {
        stack[sp] = optOf(stack[sp])
        break
      }
      case 40 /* OPT_OR_VALUE */: {
        const def = stack[sp--]
        stack[sp] = optOrValue(stack[sp], def)
        break
      }
      case 37 /* OPT_SELECT */: {
        stack[sp] = celOptSelect(stack[sp], consts[operand])
        break
      }
      case 51 /* OPT_ELEMENT */: {
        stack[sp] = optElement(stack[sp])
        break
      }
      case 44 /* OPT_INDEX */: {
        const key = stack[sp--]
        if ((cost += indexCost(stack[sp], key)) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = celOptIndex(stack[sp], key)
        break
      }

      case 46 /* OPT_OF_NON_ZERO */: {
        if (isStruct(stack[sp]) && (cost += sizeOf(stack[sp])) > maxCost) throw costExceeded(maxCost, pc - 1)
        stack[sp] = optOfNonZero(stack[sp])
        break
      }
      case 45 /* OPT_HAS_VALUE */: {
        stack[sp] = optHasValue(stack[sp])
        break
      }

      // ── Commutative logical operators ─────────────────────────────────────
      case 42 /* LOGICAL_AND */: {
        const right = stack[sp--]
        stack[sp] = logicalAnd(stack[sp], right)
        break
      }
      case 43 /* LOGICAL_OR */: {
        const right = stack[sp--]
        stack[sp] = logicalOr(stack[sp], right)
        break
      }

      case 58 /* ACCUM_LIST */:
      case 63 /* ACCUM_MAP */: {
        stack[++sp] = op === 58 /* ACCUM_LIST */ ? new Accum() : new AccumMap()
        break
      }
      case 60 /* ACCUM_DONE */: {
        stack[sp] = accumDone(stack[sp])
        break
      }

      // the end of a loop's pass: the accumulator in the slot, the jump back to ITER_NEXT
      case 66 /* LOOP_AND */:
      case 67 /* LOOP_OR */: {
        const slot = operand & 0xFFFF
        const v = op === 66 /* LOOP_AND */ ? logicalAnd(locals[slot], stack[sp--]) : logicalOr(locals[slot], stack[sp--])
        locals[slot] = v
        // decided, it leaves the loop
        if (v !== (op === 67 /* LOOP_OR */)) pc += operand >> 16
        break
      }
      case 68 /* LOOP_IF */: {
        // a test that is not true passes to the next element, and one that is no bool is the result
        const c = stack[sp--]
        if (c !== true) {
          if (c !== false) locals[operand & 0xFFFF] = isError(c) ? c : celError('no such overload')
          pc += operand >> 16
        }
        break
      }
      case 69 /* LOOP_STORE */: {
        locals[operand & 0xFFFF] = stack[sp--]
        pc += operand >> 16
        break
      }
      case 70 /* LOOP_APPEND */: {
        const slot = operand & 0xFFFF
        locals[slot] = accumAppend(locals[slot], stack[sp--])
        if (++cost > maxCost) throw costExceeded(maxCost, pc - 1)
        pc += operand >> 16
        break
      }

      case 64 /* INSERT */: {
        const v = stack[sp--]; const k = stack[sp--]
        stack[sp] = accumInsert(stack[sp], k, v)
        if (++cost > maxCost) throw costExceeded(maxCost, pc - 1)
        break
      }

      default:
        throw new EvaluationError(`unknown opcode: ${op}`, pc - 1)
    }
  }

  program.cost = cost
  return stack[sp]
}

/**
 * Debug-aware evaluate — wraps evaluate() and enriches EvaluationError
 * with source {line, col} from the program's debug info.
 * Zero cost when not called — production code uses evaluate() directly.
 *
 * @param {object} program   - decoded program (must include debugInfo if available)
 * @param {object} activation - map of variable name → value
 * @param {Array}  [customFunctionTable]
 * @returns {*} the result value
 */
export function evaluateDebug(program, activation, customFunctionTable, maxCost = Infinity, meter) {
  const { debugInfo } = program
  try {
    return meter === undefined
      ? evaluate(program, activation, customFunctionTable, maxCost)
      : evaluateMetered(program, activation, customFunctionTable, maxCost, meter)
  } catch (e) {
    if (e instanceof EvaluationError && debugInfo && e.instrIndex >= 0) {
      const entry = debugInfo[e.instrIndex]
      if (entry && (entry.line > 0 || entry.col > 0)) {
        locate(e, entry.line, entry.col)
        e.message = `${e.message} at ${entry.line}:${entry.col}`
        if (FRAMELESS && !NAMED_STACK) frameless(e)
      }
    }
    throw e
  }
}
