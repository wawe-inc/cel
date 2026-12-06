// Environment — declarations an expression is checked and evaluated against
//
// Collects constants, object types, variables, custom functions and methods, the subset of the
// standard library an expression may call, and the limits of parsing and evaluation. Produces a plain
// config object consumed by the checker, the compiler and the VM.

export class EnvironmentError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'EnvironmentError'
  }
}

/**
 * What several evaluations may spend together, in the units of `limits.maxCost`: an evaluation given it runs within
 * what is left of it as well as its environment's limit, and is charged what it spent, however it ends (its limit
 * where it ran past it). One given a single evaluation tells what that evaluation cost.
 */
export class Budget {
  /** @param {number} [limit] */
  constructor(limit = Infinity) {
    if (!(typeof limit === 'number' && limit >= 0)) throw new EnvironmentError('a budget is a number of 0 or more')
    this.limit = limit
    this.spent = 0
  }

  get remaining() {
    return Math.max(0, this.limit - this.spent)
  }
}

// the budgets of the evaluations running
const running = new WeakSet()

import { build, validate, analyze, estimate } from './pipeline.js'
import { decode, toBase64, fromBase64 } from './bytecode.js'
import { evaluate as evalProgram, evaluateMetered, evaluateDebug as evalProgramDebug } from './vm.js'
import { LIBRARY, LIBRARY_NAMES } from './library.js'
import {
  DYN, BOOL, parseType, parseSignature, equals, objectNames, isReservedTypeName, isAssignable, format, enumType, resolveEnums,
} from './types.js'

// Decoded program cache: Uint8Array reference → decoded program object
const decodeCache = new WeakMap()

function cachedDecode(bytecode) {
  let program = decodeCache.get(bytecode)
  if (!program) {
    program = decode(bytecode)
    decodeCache.set(bytecode, program)
  }
  return program
}

// Const pool tags (must match bytecode.js / compiler.js)
const TAG_NULL   = 0
const TAG_BOOL   = 1
const TAG_INT64  = 2
const TAG_UINT64 = 3
const TAG_DOUBLE = 4
const TAG_STRING = 5
const TAG_BYTES  = 6

// Compiled expressions an environment keeps, the oldest dropped first
const CACHE_LIMIT = 1024

// First custom function BUILTIN ID (0–127 reserved for builtins)
const CUSTOM_ID_BASE = 128

const TYPE_TAGS = {
  int:    TAG_INT64,
  uint:   TAG_UINT64,
  double: TAG_DOUBLE,
  string: TAG_STRING,
  bool:   TAG_BOOL,
  bytes:  TAG_BYTES,
  null:   TAG_NULL,
}

// what a constant of each type may be: an int or uint a BigInt or a safe integer within its range
const integer = (v, lo, hi) => (typeof v === 'bigint' || Number.isSafeInteger(v)) && BigInt(v) >= lo && BigInt(v) <= hi
const CONSTANT_VALUES = {
  int: [(v) => integer(v, -(2n ** 63n), 2n ** 63n - 1n), 'an integer within int64'],
  uint: [(v) => integer(v, 0n, 2n ** 64n - 1n), 'an integer within uint64'],
  double: [(v) => typeof v === 'number', 'a number'],
  string: [(v) => typeof v === 'string', 'a string'],
  bool: [(v) => typeof v === 'boolean', 'a boolean'],
  bytes: [(v) => v instanceof Uint8Array, 'a Uint8Array'],
  null: [(v) => v === null, 'null'],
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const TYPE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

function typeOf(src, what) {
  let type
  try {
    type = parseType(src)
  } catch (e) {
    throw new EnvironmentError(`${what}: ${e.message}`)
  }
  checkKeys(type, what, true)
  return type
}

// CEL's map keys: an int, a uint, a bool or a string, an enum's among them; one of a decimal, a timestamp or a double
// would be read as the host spelt it. `named` lets a name pass, which may be an enum registered later.
const MAP_KEYS = new Set(['int', 'uint', 'bool', 'string', 'dyn'])

function checkKeys(t, what, named = false) {
  switch (t.kind) {
    case 'map':
      if (!MAP_KEYS.has(t.key.kind) && !(named && t.key.kind === 'object')) {
        throw new EnvironmentError(`${what}: a map's key is int, uint, bool, string or an enum, got ${format(t.key)}`)
      }
      checkKeys(t.value, what, named)
      break
    case 'list': checkKeys(t.elem, what, named); break
    case 'optional': checkKeys(t.of, what, named); break
  }
}

// the sizes an estimate takes, each 0 or more
function sizesOf(options) {
  const sizes = options.sizes ?? {}
  const stringSize = options.stringSize ?? 32
  for (const [path, size] of [...Object.entries(sizes), ['stringSize', stringSize]]) {
    if (!(typeof size === 'number' && size >= 0)) throw new EnvironmentError(`the size of '${path}' is a number of 0 or more`)
  }
  return { sizes, stringSize }
}

export class Environment {
  /**
   * @param {object} [options]
   * @param {object} [options.limits] — limits of parsing, and of evaluation
   * @param {number} [options.limits.maxAstNodes]      — max AST nodes
   * @param {number} [options.limits.maxDepth]          — max nesting depth
   * @param {number} [options.limits.maxListElements]   — max list literal elements
   * @param {number} [options.limits.maxMapEntries]     — max map literal entries
   * @param {number} [options.limits.maxCallArguments]  — max function call arguments
   * @param {number} [options.limits.maxCost]           — max cost of one evaluation: a loop's pass costs its body's
   *   instructions, and a value an instruction builds or reads whole its size; exceeding it throws EvaluationError
   * @param {object} [options.library] — the part of the standard library expressions may call
   * @param {string[]} [options.library.include] — only these functions, methods and macros
   * @param {string[]} [options.library.exclude] — all but these
   * @param {boolean} [options.homogeneousAggregateLiterals] — refuse a list or map literal whose elements, keys
   *   or values are of more than one type, as cel-go's option of that name does
   */
  constructor(options = {}) {
    this._constants = new Map()       // name → {tag, value}
    this._functions = new Map()       // name → [{id, impl, arity, receiver, params, result}]  (overloads)
    this._methods = new Map()         // name → [{id, impl, arity, receiver, params, result}]  (overloads)
    this._operators = new Map()       // '_+_', '-_' … → [{id, impl, arity, params, result}]  (overloads)
    this._types = new Map()           // object type name → { field: type string }
    this._enums = new Map()           // enum name → enum type, a string of a fixed set
    this._declaredVars = null         // null = permissive; Map name → type string = strict
    this._nextCustomId = CUSTOM_ID_BASE
    this._debug = false
    this._limits = options.limits || null
    this._library = resolveLibrary(options.library)
    this._options = options
    if (options.homogeneousAggregateLiterals !== undefined && typeof options.homogeneousAggregateLiterals !== 'boolean') {
      throw new EnvironmentError('homogeneousAggregateLiterals must be a boolean')
    }
    this._homogeneous = options.homogeneousAggregateLiterals === true
    this._cache = new Map()           // source string → { bytes, type }
    this._debugCache = new Map()      // the same, compiled with source positions
    this._configDirty = true          // invalidate cache on registration
    this._cachedConfig = null
    const maxCost = this._limits && this._limits.maxCost
    if (maxCost !== undefined && maxCost !== null && !(typeof maxCost === 'number' && maxCost > 0)) {
      throw new EnvironmentError(`limits.maxCost must be a number above 0`)
    }
    this._maxCost = maxCost ?? Infinity
  }

  /**
   * Enable debug mode: compile emits source positions, evaluate enriches errors.
   * @returns {this}
   */
  enableDebug() {
    this._debug = true
    return this
  }

  /**
   * Register a compile-time constant.
   * @param {string} name
   * @param {string} type - one of: int, uint, double, string, bool, bytes, null
   * @param {*} value
   * @returns {this}
   */
  registerConstant(name, type, value) {
    if (typeof name !== 'string' || !IDENT.test(name)) throw new EnvironmentError(`'${name}' cannot name a constant`)
    if (this._constants.has(name) || this._functions.has(name)) {
      throw new EnvironmentError(`'${name}' is already registered`)
    }
    if (!Object.hasOwn(TYPE_TAGS, type)) throw new EnvironmentError(`Unknown constant type: '${type}'`)
    const [holds, what] = CONSTANT_VALUES[type]
    if (!holds(value)) throw new EnvironmentError(`constant '${name}' of type ${type} must be ${what}`)
    this._constants.set(name, { tag: TYPE_TAGS[type], value: type === 'int' || type === 'uint' ? BigInt(value) : value })
    this._invalidate()
    return this
  }

  /**
   * Register an object type: a value with these fields, each of the type its string names. A variable,
   * a field or a function may then name the type. Fields may name types registered later.
   *
   * @param {string} name - such as 'Order', or a qualified 'shop.Order'
   * @param {Record<string, string>} fields - field name → type string, such as { qty: 'double', lines: 'list<Line>' }
   * @returns {this}
   */
  registerType(name, fields) {
    if (!TYPE_NAME.test(name) || /^[A-Z]$/.test(name)) throw new EnvironmentError(`'${name}' cannot name a type`)
    if (isReservedTypeName(name)) throw new EnvironmentError(`'${name}' is a built-in type`)
    if (this._types.has(name) || this._enums.has(name)) throw new EnvironmentError(`type '${name}' is already registered`)
    if (fields === null || typeof fields !== 'object') throw new EnvironmentError(`fields of type '${name}' must be an object`)
    for (const [field, type] of Object.entries(fields)) {
      if (!IDENT.test(field)) throw new EnvironmentError(`'${field}' cannot name a field of '${name}'`)
      typeOf(type, `field '${field}' of '${name}'`)
    }
    this._types.set(name, { ...fields })
    this._invalidate()
    return this
  }

  /**
   * A child environment, as cel-go's Extend makes one: it holds the parent's declarations, options and functions, and
   * what it registers is its own. Its compile cache starts empty, as its declarations may change what an expression
   * means.
   *
   * @returns {Environment}
   */
  extend() {
    const child = new Environment(this._options)
    child._constants = new Map(this._constants)
    child._functions = copyOverloads(this._functions)
    child._methods = copyOverloads(this._methods)
    child._operators = copyOverloads(this._operators)
    child._types = new Map(this._types)
    child._enums = new Map(this._enums)
    child._declaredVars = this._declaredVars === null ? null : new Map(this._declaredVars)
    child._nextCustomId = this._nextCustomId
    child._debug = this._debug
    return child
  }

  /**
   * Register an enum: a type of string that holds one of `values`. A field, variable or parameter of it is a string
   * at evaluation, the host's; the checker refuses to compare it with a string literal of none of its values
   * (`o.status == "SHIPED"`), and `Name.VALUE` is that value, as a protobuf enum's constant is in CEL.
   *
   * @param {string} name - such as 'Status', or a qualified 'shop.Status'
   * @param {string[]} values - such as ['NEW', 'SHIPPED', 'DELIVERED']
   * @returns {this}
   */
  registerEnum(name, values) {
    if (typeof name !== 'string' || !TYPE_NAME.test(name) || /^[A-Z]$/.test(name)) throw new EnvironmentError(`'${name}' cannot name an enum`)
    if (isReservedTypeName(name)) throw new EnvironmentError(`'${name}' is a built-in type`)
    if (this._types.has(name) || this._enums.has(name)) throw new EnvironmentError(`type '${name}' is already registered`)
    if (!Array.isArray(values) || values.length === 0 || !values.every(v => typeof v === 'string' && v !== '')) {
      throw new EnvironmentError(`the values of enum '${name}' are a list of strings, one at least`)
    }
    if (new Set(values).size !== values.length) throw new EnvironmentError(`enum '${name}' has a value twice`)
    this._enums.set(name, enumType(name, values))
    this._invalidate()
    return this
  }

  /**
   * Register a custom global function, in either of two forms:
   *
   *   registerFunction('clamp(double, double, double): double', impl)  — typed by its signature
   *   registerFunction('clamp', 3, impl)                               — arguments and result of dyn
   *
   * A signature with a receiver, as 'string.title(): string', registers a method. A name may be
   * qualified, as 'fin.clamp'. Several overloads may share a name, as long as their parameters differ.
   *
   * @param {string} nameOrSignature
   * @param {number|Function} arityOrImpl
   * @param {Function} [impl]
   * @returns {this}
   */
  registerFunction(nameOrSignature, arityOrImpl, impl) {
    const overload = this._overload(nameOrSignature, arityOrImpl, impl, false)
    const into = overload.receiver ? this._methods : this._functions
    if (!overload.receiver && this._constants.has(overload.name)) {
      throw new EnvironmentError(`'${overload.name}' is already registered as a constant`)
    }
    this._add(into, overload)
    return this
  }

  /**
   * Register a custom method (called on a receiver), in either of two forms:
   *
   *   registerMethod('string.title(): string', impl)  — typed by its signature
   *   registerMethod('title', 0, impl)                — any receiver, arguments and result of dyn
   *
   * The implementation takes the receiver first: (receiver, ...args) => result.
   *
   * @param {string} nameOrSignature
   * @param {number|Function} arityOrImpl - number of arguments EXCLUDING the receiver
   * @param {Function} [impl]
   * @returns {this}
   */
  registerMethod(nameOrSignature, arityOrImpl, impl) {
    const overload = this._overload(nameOrSignature, arityOrImpl, impl, true)
    if (!overload.receiver) throw new EnvironmentError(`a method needs a receiver: '${nameOrSignature}'`)
    this._add(this._methods, overload)
    return this
  }

  /**
   * Overload an operator for types the standard library leaves it out for, as cel-js's registerOperator:
   *
   *   registerOperator('Vec + Vec', (a, b) => ({ x: a.x + b.x, y: a.y + b.y }))  — the result is the left type
   *   registerOperator('Money * int: Money', impl)                                — or the one written
   *   registerOperator('Vec < Vec', impl)                                         — a comparison gives a bool
   *   registerOperator('-Vec', impl)
   *
   * It takes `+ - * / %`, `< <= > >=`, and `-` and `!` of one operand. It applies where the checker knows its
   * operands to be of those types: an operand of dyn takes the built-in operator, as a plain object does not say
   * which registered type it is.
   *
   * @param {string} signature
   * @param {Function} impl
   * @returns {this}
   */
  registerOperator(signature, impl) {
    if (typeof impl !== 'function') throw new EnvironmentError(`impl for '${signature}' must be a function`)
    const fail = (why) => { throw new EnvironmentError(`operator '${signature}': ${why}`) }
    if (typeof signature !== 'string') fail('a signature is a string')
    const [head, resultSrc, extra] = signature.split(':')
    if (extra !== undefined) fail('one result type at most')
    const read = (src) => {
      let type
      try { type = parseType(src.trim()) } catch (e) { fail(e.message) }
      checkKeys(type, `operator '${signature}'`, true)
      return resolveEnums(type, this._enums)
    }
    let op, params
    const unary = /^\s*([-!])\s*([^\s].*)$/.exec(head)
    if (unary !== null) {
      op = unary[1]
      params = [read(unary[2])]
    } else {
      const at = head.search(/ (?:<=|>=|[-+*\/%<>]) /)
      if (at < 0) fail("expected 'Type op Type', 'op Type' or either with ': Result'")
      op = head.slice(at + 1).match(/^(?:<=|>=|[-+*\/%<>])/)[0]
      params = [read(head.slice(0, at)), read(head.slice(at + op.length + 2))]
    }
    const relational = params.length === 2 && ['<', '<=', '>', '>='].includes(op)
    const result = resultSrc !== undefined ? read(resultSrc) : relational ? BOOL : params[0]
    if (relational && result.kind !== 'bool') fail('a comparison gives a bool')
    const name = params.length === 1 ? `${op}_` : `_${op}_`
    libraryOperator(name, params, signature)
    this._add(this._operators, { name, signature, impl, arity: params.length, receiver: null, params, result, untyped: false })
    return this
  }

  /** @private */
  _overload(nameOrSignature, arityOrImpl, impl, method) {
    if (typeof arityOrImpl === 'number') {
      const name = nameOrSignature
      if (typeof impl !== 'function') throw new EnvironmentError(`impl for '${name}' must be a function`)
      if (!Number.isInteger(arityOrImpl) || arityOrImpl < 0) throw new EnvironmentError(`arity of '${name}' must be a whole number`)
      return {
        name,
        impl,
        arity: arityOrImpl,
        receiver: method ? DYN : null,
        params: Array(arityOrImpl).fill(DYN),
        result: DYN,
        untyped: true,
      }
    }
    if (typeof arityOrImpl !== 'function') {
      throw new EnvironmentError(`impl for '${nameOrSignature}' must be a function`)
    }
    let sig
    try {
      sig = parseSignature(nameOrSignature, (name) => this._types.has(name) || this._enums.has(name))
    } catch (e) {
      throw new EnvironmentError(`signature '${nameOrSignature}': ${e.message}`)
    }
    for (const t of [sig.receiver, ...sig.params, sig.result]) {
      if (t !== null) checkKeys(t, `signature '${nameOrSignature}'`, true)
    }
    return { ...sig, src: nameOrSignature, impl: arityOrImpl, arity: sig.params.length, untyped: false }
  }

  /** @private */
  _add(into, overload) {
    const overloads = into.get(overload.name) || []
    const clash = overloads.find(o =>
      o.arity === overload.arity && (o.untyped || overload.untyped || (
        equals(o.receiver ?? DYN, overload.receiver ?? DYN) && o.params.every((p, i) => equals(p, overload.params[i]))
      )))
    if (clash && into === this._operators) throw new EnvironmentError(`operator '${overload.signature}' is already registered`)
    if (clash) {
      const what = overload.receiver ? 'method' : 'function'
      throw new EnvironmentError(`${what} '${overload.name}' with arity ${overload.arity} is already registered`)
    }
    const id = this._nextCustomId++
    overloads.push({ ...overload, id })
    into.set(overload.name, overloads)
    this._invalidate()
  }

  /**
   * Declare a variable that must exist in the activation at evaluation time, of the type its string names:
   * 'double', 'list<Order>', 'map<string, double>', a registered object type, or 'dyn' for anything.
   * Calling this at least once enables "strict mode": the compiler rejects references to undeclared variables.
   *
   * @param {string} name
   * @param {string} type
   * @returns {this}
   */
  registerVariable(name, type) {
    // a dotted name, `a.b`, is read where an expression selects it, before a field `b` of a variable `a`
    if (typeof name !== 'string' || !TYPE_NAME.test(name)) throw new EnvironmentError(`'${name}' cannot name a variable`)
    if (this._declaredVars === null) this._declaredVars = new Map()
    if (this._declaredVars.has(name)) {
      throw new EnvironmentError(`variable '${name}' is already registered`)
    }
    typeOf(type, `variable '${name}'`)
    this._declaredVars.set(name, type)
    this._invalidate()
    return this
  }

  /** @private Invalidate caches when declarations change. */
  _invalidate() {
    this._cache.clear()
    this._debugCache.clear()
    this._configDirty = true
    this._cachedConfig = null
  }

  /** @private Compile and check, cached by source. */
  _compiled(src, options = {}) {
    const useCache = options.cache !== false
    const debug = this._debug || options.debugInfo === true
    const cache = debug ? this._debugCache : this._cache
    if (useCache && cache.has(src)) return cache.get(src)

    const entry = build(src, this.toConfig(), debug)

    if (useCache) {
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
      cache.set(src, entry)
    }
    return entry
  }

  /**
   * Check a CEL expression and return the type of its result, such as 'bool', 'double' or 'list<Order>'.
   * 'dyn' is a result the checker cannot know. Throws what compile() throws.
   * @param {string} src
   * @returns {string}
   */
  check(src) {
    return this._compiled(src).type
  }

  /**
   * What an expression reads, so a host that knows what changed since it last ran can skip it where nothing it reads
   * did: the variables it names, the paths into them it reads whole (`orders[].qty`; `[]` is any element), the lists
   * and maps of which it reads which elements there are, the functions it calls, and the string literals it compares
   * with a path or looks one up by. The paths and elements over-approximate. Throws what check() throws.
   *
   * @param {string} src
   * @returns {{ variables: string[], paths: string[], elements: string[], functions: string[],
   *   literals: Array<{ value: string, path: string, line?: number, col?: number }> }}
   */
  analyze(src) {
    return analyze(src, this.toConfig())
  }

  /**
   * What evaluating an expression may cost at most, in the units of `limits.maxCost`, given the most elements,
   * entries or characters the lists, maps and strings it reads have, by their paths as analyze() writes them, as
   * cel-go's EstimateCost takes size hints: `{ orders: 100, 'orders[].lines': 20 }`. A loop over a list of no
   * given size makes it unbounded (`max` Infinity), the list named in `unbounded`. Throws what check() throws.
   *
   * @param {string} src
   * @param {{ sizes?: Record<string, number>, stringSize?: number }} [options] - `stringSize`, what a string of no
   *   given size counts as (32 characters where unset); a value of an enum counts as its longest value
   * @returns {{ max: number, unbounded: string[] }}
   */
  estimateCost(src, options = {}) {
    const { max, unbounded } = this._estimate(src, options)
    return { max, unbounded }
  }

  /** @private The estimate, and where its cost lies past `limit`. */
  _estimate(src, options, limit) {
    const { sizes, stringSize } = sizesOf(options)
    return estimate(src, this.toConfig(), sizes, stringSize, limit)
  }

  /**
   * Every issue of an expression, without throwing, as cel-go's Compile reports them: an editor or a validator shows
   * them all with where each is. With `options.type`, a type or a list of them, the result must be of one of them
   * (dyn is taken as fitting). With `options.sizes` or `options.maxCost`, an expression that may cost more than the
   * limit (`maxCost`, or the environment's) is an issue `too_costly`, as estimateCost() finds it.
   *
   * @param {string} src
   * @param {{ type?: string | string[], sizes?: Record<string, number>, stringSize?: number, maxCost?: number }} [options]
   * @returns {{ type: string | null, issues: Array<{ code: string, message: string, line?: number, col?: number,
   *   subject?: string }> }}
   */
  validate(src, options = {}) {
    const config = this.toConfig()
    const { type, issues } = validate(src, config)
    // with sizes or a limit, an expression that may cost more than the limit is an issue too, at the loop that costs
    // the most, or the one whose list has no size
    const limit = options.maxCost ?? this._maxCost
    sizesOf(options)
    if (options.maxCost !== undefined && !(typeof options.maxCost === 'number' && options.maxCost > 0)) {
      throw new EnvironmentError('options.maxCost must be a number above 0')
    }
    if ((options.sizes !== undefined || options.maxCost !== undefined) && issues.length === 0 && Number.isFinite(limit)) {
      const { max, unbounded, line, col, subject } = this._estimate(src, options, limit)
      if (max > limit) {
        issues.push(unbounded.length > 0
          ? { code: 'too_costly', message: `its cost has no bound: no size is given for ${unbounded.join(', ')}`, line, col, subject }
          : { code: 'too_costly', message: `it may cost ${max}, past the limit of ${limit}`, line, col })
      }
    }
    const expected = options.type === undefined ? [] : [options.type].flat()
    const wanted = expected.map(t => this._known(typeOf(t, 'options.type'), 'options.type'))
    if (type !== null && wanted.length > 0 && !wanted.some(t => isAssignable(t, type, new Map()))) {
      issues.push({ code: 'type_mismatch', message: `the expression is of ${format(type)}, where ${expected.join(' or ')} is expected`, line: 1, col: 1 })
    }
    return { type: type === null ? null : format(type), issues }
  }

  /**
   * Compile a CEL expression within this environment.
   * @param {string} src
   * @param {object} [options]
   * @returns {Uint8Array}
   */
  compile(src, options = {}) {
    const entry = this._compiled(src, options)
    const bytes = entry.bytes
    // evaluate() of these bytes runs the program they were written of, without decoding them
    decodeCache.set(bytes, entry.program)
    return bytes
  }

  /**
   * Evaluate bytecode compiled within this environment.
   * @param {Uint8Array} bytecode
   * @param {object} [activation]
   * @param {{ budget?: Budget }} [options] - a budget the evaluation runs within and is charged
   * @returns {*}
   */
  evaluate(bytecode, activation, options) {
    return this._evaluate(cachedDecode(bytecode), activation, this.toConfig(), options)
  }

  /** @private */
  _evaluate(program, activation, config, options) {
    const budget = options?.budget
    if (budget === undefined) return (this._debug ? evalProgramDebug : evalProgram)(program, activation || {}, config.functionTable, this._maxCost)
    if (!(budget instanceof Budget)) throw new EnvironmentError('options.budget must be a Budget')
    // what an evaluation spends is charged as it ends, so one it runs within (a custom function's) could spend the same
    if (running.has(budget)) throw new EnvironmentError('a budget is in use by an evaluation still running: give one that runs within it a budget of its own')
    running.add(budget)
    const meter = { cost: 0 }
    try {
      return (this._debug ? evalProgramDebug : evaluateMetered)(program, activation || {}, config.functionTable, Math.min(this._maxCost, budget.remaining), meter)
    } finally {
      running.delete(budget)
      budget.spent += meter.cost
    }
  }

  /**
   * Compile a CEL expression and return a callable function.
   * @param {string} src
   * @param {object} [options]
   * @returns {(activation?: object, options?: { budget?: Budget }) => *}
   */
  program(src, options) {
    const decoded = this._compiled(src, options).program
    const config = this.toConfig()
    const evalFn = this._debug ? evalProgramDebug : evalProgram
    const maxCost = this._maxCost
    return (activation, evaluation) => evaluation === undefined
      ? evalFn(decoded, activation || {}, config.functionTable, maxCost)
      : this._evaluate(decoded, activation, config, evaluation)
  }

  /**
   * Convenience: compile + evaluate in one call.
   * @param {string} src
   * @param {object} [activation]
   * @param {{ budget?: Budget }} [options] - a budget the evaluation runs within and is charged
   * @returns {*}
   */
  run(src, activation, options) {
    return this._evaluate(this._compiled(src).program, activation, this.toConfig(), options)
  }

  /**
   * The environment's declarations as plain JSON, as cel-go's environment config: its options, object types, enums,
   * variables, constants, and its functions, methods and operators by their signatures, without their
   * implementations. `Environment.fromJSON()` makes an environment of it, which checks and compiles alike, so a browser
   * may check what a server will evaluate; each type is written as `check()` writes one.
   *
   * @returns {object}
   */
  toJSON() {
    const options = {}
    const { limits, library, homogeneousAggregateLiterals } = this._options
    if (limits) options.limits = { ...limits }
    if (library) options.library = library.include ? { include: [...library.include] } : { exclude: [...library.exclude] }
    if (homogeneousAggregateLiterals) options.homogeneousAggregateLiterals = true
    const written = (src) => format(parseType(src))
    const signature = (o) => o.signature ?? `${o.receiver ? `${format(o.receiver)}.` : ''}${o.name}(${o.params.map(format).join(', ')}): ${format(o.result)}`
    const operator = (o) => {
      const op = o.name.replaceAll('_', '')
      return o.params.length === 1
        ? `${op}${format(o.params[0])}: ${format(o.result)}`
        : `${format(o.params[0])} ${op} ${format(o.params[1])}: ${format(o.result)}`
    }
    return {
      options,
      types: Object.fromEntries([...this._types].map(([name, fields]) => [name, Object.fromEntries(Object.entries(fields).map(([f, t]) => [f, written(t)]))])),
      enums: Object.fromEntries([...this._enums].map(([name, t]) => [name, [...t.enum.values]])),
      variables: Object.fromEntries([...(this._declaredVars ?? [])].map(([name, t]) => [name, written(t)])),
      constants: Object.fromEntries([...this._constants].map(([name, { tag, value }]) => [name, { type: CONSTANT_TYPES[tag], value: constantJSON(tag, value) }])),
      functions: [...this._functions.values()].flat().map(o => o.untyped ? `${o.name}(${o.params.map(format).join(', ')}): dyn` : o.src),
      methods: [...this._methods.values()].flat().map(o => o.untyped ? `dyn.${o.name}(${o.params.map(format).join(', ')}): dyn` : o.src),
      operators: [...this._operators.values()].flat().map(operator),
    }
  }

  /**
   * An environment of what `toJSON()` gave. A function, method or operator is given its implementation by its
   * signature as written there; one given none is declared, so expressions calling it check and compile, and
   * calling it at evaluation throws.
   *
   * @param {object} json
   * @param {Record<string, Function>} [implementations] - signature → implementation
   * @returns {Environment}
   */
  static fromJSON(json, implementations = {}) {
    const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
    if (!object(json)) throw new EnvironmentError('fromJSON takes what toJSON gave')
    const entries = (key) => {
      const v = json[key] ?? {}
      if (!object(v)) throw new EnvironmentError(`fromJSON: '${key}' must be an object`)
      return Object.entries(v)
    }
    const signatures = (key) => {
      const v = json[key] ?? []
      if (!Array.isArray(v) || !v.every(s => typeof s === 'string')) throw new EnvironmentError(`fromJSON: '${key}' must be a list of signatures`)
      return v
    }
    const env = new Environment(Object.fromEntries(entries('options')))
    const impl = (signature) => Object.hasOwn(implementations, signature) ? implementations[signature] : () => {
      throw new EnvironmentError(`'${signature}' has no implementation in this environment`)
    }
    for (const [name, values] of entries('enums')) env.registerEnum(name, values)
    for (const [name, fields] of entries('types')) env.registerType(name, fields)
    for (const [name, type] of entries('variables')) env.registerVariable(name, type)
    for (const [name, constant] of entries('constants')) {
      if (!object(constant)) throw new EnvironmentError(`fromJSON: constant '${name}' must be { type, value }`)
      let value
      try { value = constantValue(constant.type, constant.value) } catch { throw new EnvironmentError(`fromJSON: constant '${name}' has no value of type ${constant.type}`) }
      env.registerConstant(name, constant.type, value)
    }
    for (const signature of signatures('functions')) env.registerFunction(signature, impl(signature))
    for (const signature of signatures('methods')) env.registerMethod(signature, impl(signature))
    for (const signature of signatures('operators')) env.registerOperator(signature, impl(signature))
    return env
  }

  toConfig() {
    if (!this._configDirty && this._cachedConfig) return this._cachedConfig

    // Object types: every type a field names must be registered
    const objects = new Map()
    for (const [name, fields] of this._types) {
      const resolved = new Map()
      for (const [field, src] of Object.entries(fields)) {
        resolved.set(field, this._known(typeOf(src, `field '${field}' of '${name}'`), `field '${field}' of '${name}'`))
      }
      objects.set(name, resolved)
    }

    let variables = null
    if (this._declaredVars) {
      variables = new Map()
      for (const [name, src] of this._declaredVars) {
        variables.set(name, this._known(typeOf(src, `variable '${name}'`), `variable '${name}'`))
      }
    }

    // each overload with its types checked, and its enums made what they are
    const known = (registered) => new Map([...registered].map(([name, overloads]) => [name, overloads.map(o => {
      const what = `'${o.signature ?? o.name}'`
      return {
        ...o,
        receiver: o.receiver === null ? null : this._known(o.receiver, what),
        params: o.params.map(t => this._known(t, what)),
        result: this._known(o.result, what),
      }
    })]))

    // Build ordered function table (array indexed by id - CUSTOM_ID_BASE)
    const functionTable = new Array(this._nextCustomId - CUSTOM_ID_BASE)
    for (const overloads of this._functions.values()) {
      for (const { id, impl } of overloads) {
        functionTable[id - CUSTOM_ID_BASE] = impl
      }
    }
    for (const overloads of [...this._methods.values(), ...this._operators.values()]) {
      for (const { id, impl } of overloads) {
        functionTable[id - CUSTOM_ID_BASE] = impl
      }
    }

    this._cachedConfig = {
      constants: new Map(this._constants),
      customFunctions: known(this._functions),
      customMethods: known(this._methods),
      // an operator registered before an enum it takes is checked against the library as that enum is
      customOperators: new Map([...known(this._operators)].map(([name, overloads]) => {
        for (const o of overloads) libraryOperator(name, o.params, o.signature)
        return [name, overloads]
      })),
      enums: new Map(this._enums),
      declaredVars: this._declaredVars ? new Map(this._declaredVars) : null,
      variables,
      objects,
      library: this._library,
      homogeneousAggregateLiterals: this._homogeneous,
      functionTable,
      limits: this._limits,
    }
    this._configDirty = false
    return this._cachedConfig
  }

  /** @private A type, once every object type it names is registered, its enums made what they are. */
  _known(type, what) {
    const resolved = this._enums.size > 0 ? resolveEnums(type, this._enums) : type
    for (const name of objectNames(resolved)) {
      if (!this._types.has(name)) throw new EnvironmentError(`${what}: unknown type '${name}'`)
    }
    checkKeys(resolved, what)
    return resolved
  }
}

// The standard library's overloads of an operator stay its own: one of them taking these operands is no gap to fill
function libraryOperator(name, params, signature) {
  for (const o of LIBRARY.operators.get(name) ?? []) {
    const bindings = new Map()
    if (o.params.length === params.length && o.params.every((p, i) => isAssignable(p, params[i], bindings))) {
      const op = name.replaceAll('_', '')
      throw new EnvironmentError(`operator '${signature}': the standard library has ${params.length === 1 ? op + format(params[0]) : `${format(params[0])} ${op} ${format(params[1])}`}`)
    }
  }
}

// a map of name → overloads whose lists another environment may add to without touching these
function copyOverloads(registered) {
  return new Map([...registered].map(([name, overloads]) => [name, [...overloads]]))
}

const CONSTANT_TYPES = Object.fromEntries(Object.entries(TYPE_TAGS).map(([name, tag]) => [tag, name]))

// a constant's value in JSON: an int or uint as its digits, bytes as base64, a double that JSON cannot hold as its name
function constantJSON(tag, value) {
  if (typeof value === 'bigint') return String(value)
  if (value instanceof Uint8Array) return toBase64(value)
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  return value
}

function constantValue(type, value) {
  if (type === 'int' || type === 'uint') return typeof value === 'string' && /^-?\d+$/.test(value) ? BigInt(value) : value
  if (type === 'bytes') return typeof value === 'string' ? fromBase64(value) : value
  if (type === 'double' && ['NaN', 'Infinity', '-Infinity'].includes(value)) return Number(value)
  return value
}

function resolveLibrary(library) {
  if (library === undefined || library === null) return null
  const { include, exclude } = library
  if (include !== undefined && exclude !== undefined) {
    throw new EnvironmentError(`library takes include or exclude, not both`)
  }
  const names = include ?? exclude
  if (!Array.isArray(names)) throw new EnvironmentError(`library.include or library.exclude must be a list of names`)
  for (const name of names) {
    if (!LIBRARY_NAMES.has(name)) throw new EnvironmentError(`library has no '${name}'`)
  }
  if (include !== undefined) return new Set(include)
  return new Set([...LIBRARY_NAMES].filter(name => !exclude.includes(name)))
}
