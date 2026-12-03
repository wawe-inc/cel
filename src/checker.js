// CEL Checker — macro expansion, name resolution and type checking
//
// Input:  plain-object AST produced by src/parser.js, and the environment's config (or null)
// Output: { ast, type }: the AST with macros expanded and names resolved, and the type of its result
//
// With an environment, every expression is type-checked: a call or operator no overload of which
// takes its arguments throws CheckError. Without one (the standalone compile()), the checker only
// expands macros and resolves names, and every type is dyn, so nothing is refused for its types.
//
// Names are resolved here so that the compiler needs no scope of its own: `math.abs(x)` becomes a
// call of `math.abs`, a type name such as `int` a TypeLit, and a call of a custom function carries
// the id of the overload it takes.

import {
  DYN, NULL, BOOL, INT, UINT, DOUBLE, STRING, BYTES, TYPE,
  list, map, optional,
  format, equals, isAssignable, substitute, join, widen, isNumeric,
} from './types.js'
import { LIBRARY, VARIADIC_NUMERIC } from './library.js'
import { CompileError } from './compiler.js'
import { locate, codeOf, didYouMean, nearest, CHECK_CODES } from './errors.js'
import { compilePattern, RegexError } from './regex.js'
import { literalError } from './vm.js'

export class CheckError extends Error {
  constructor(msg, line, col) {
    super(line !== undefined ? `${msg} at ${line}:${col}` : msg)
    this.name = 'CheckError'
    this.code = codeOf(msg, CHECK_CODES, 'invalid')
    locate(this, line, col)
  }
}

// ---------------------------------------------------------------------------
// Reserved identifiers and fields
// ---------------------------------------------------------------------------

const RESERVED = new Set(['if', 'else', 'for', 'var', 'package', 'as', 'import'])

const DANGEROUS_FIELDS = new Set(['__proto__', 'constructor', 'prototype'])

// Type names an identifier may stand for, and the name type() gives a value of that type at runtime.
const TYPE_NAMES = new Map([
  ['bool', 'bool'], ['int', 'int'], ['uint', 'uint'], ['double', 'double'],
  ['string', 'string'], ['bytes', 'bytes'], ['list', 'list'], ['map', 'map'],
  ['null_type', 'null_type'], ['type', 'type'], ['decimal', 'decimal'], ['optional_type', 'optional_type'],
  ['google.protobuf.Timestamp', 'google.protobuf.Timestamp'], ['google.protobuf.Duration', 'google.protobuf.Duration'],
])

// the last part of each qualified type name, which a selection must end in to be one
const QUALIFIED_TYPE_ENDS = new Set([...TYPE_NAMES.keys()].filter(n => n.includes('.')).map(n => n.slice(n.lastIndexOf('.') + 1)))

// Const pool tags (mirror compiler.js) and the types of constants of each
const TAG_TYPES = [NULL, BOOL, INT, UINT, DOUBLE, STRING, BYTES]

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
const UINT64_MAX = 2n ** 64n - 1n

// what cel-vm, and this library before 3.0, took beyond CEL, and what CEL has in its place
// the conversions whose string literal is read as the checker walks it
const LITERALS = new Set(['timestamp', 'duration', 'decimal'])

const RETIRED = new Map([
  ['math.max', 'math.greatest'], ['math.min', 'math.least'], ['toLowerCase', 'lowerAscii'], ['toUpperCase', 'upperAscii'],
  ['optional.ofNonZero', 'optional.ofNonZeroValue'],
])
const hint = (name, known) => RETIRED.has(name) ? ` (did you mean '${RETIRED.get(name)}'?)` : didYouMean(name, known)

const UINT_ARITHMETIC = new Set(['+', '-', '*', '/', '%'])

// functions whose uint result evaluation would give as an int, out of range where it is a bit pattern
const UINT_RESULTS = new Set([
  'math.sum',
  'math.bitAnd', 'math.bitOr', 'math.bitXor', 'math.bitNot', 'math.bitShiftLeft', 'math.bitShiftRight',
])

const BINARY_OPS = {
  '+': '_+_', '-': '_-_', '*': '_*_', '/': '_/_', '%': '_%_',
  '==': '_==_', '!=': '_!=_', '<': '_<_', '<=': '_<=_', '>': '_>_', '>=': '_>=_',
  'in': '@in', '&&': '_&&_', '||': '_||_',
}

// ---------------------------------------------------------------------------
// AST node helpers (produce plain objects matching the shapes from parser.js)
// ---------------------------------------------------------------------------

function BoolLit(value)   { return { type: 'BoolLit', value } }
function IntLit(value)    { return { type: 'IntLit', value } }         // value is BigInt
function List(elements)   { return { type: 'List', elements } }
function Ident(name)      { return { type: 'Ident', name } }
function Binary(op, left, right) { return { type: 'Binary', op, left, right } }
function Unary(op, operand)      { return { type: 'Unary', op, operand } }
function Ternary(cond, thenNode, elseNode) {
  return { type: 'Ternary', cond, then: thenNode, else: elseNode }
}

function at(node, srcNode) {
  if (srcNode && srcNode.line !== undefined) {
    node.line = srcNode.line
    node.col = srcNode.col
  }
  return node
}

// ---------------------------------------------------------------------------
// Macro expansion
// ---------------------------------------------------------------------------

// The accumulator of a macro is named so that no expression can read it: '@' starts no identifier.
const RESULT = '@result'

function makeComprehension(iterVar, iterRange, accuVar, accuInit, loopCondition, loopStep, result, srcNode) {
  return at({
    type: 'Comprehension',
    iterVar,
    iterRange,
    accuVar,
    accuInit,
    loopCondition,
    loopStep,
    result,
  }, srcNode)
}

function expandAll(iterRange, iterVar, pred, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, BoolLit(true),
    Ident(RESULT),
    Binary('&&', Ident(RESULT), pred),
    Ident(RESULT),
    srcNode,
  )
}

function expandExists(iterRange, iterVar, pred, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, BoolLit(false),
    Unary('!', Ident(RESULT)),
    Binary('||', Ident(RESULT), pred),
    Ident(RESULT),
    srcNode,
  )
}

function expandExistsOne(iterRange, iterVar, pred, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, IntLit(0n),
    BoolLit(true),
    Ternary(pred, Binary('+', Ident(RESULT), IntLit(1n)), Ident(RESULT)),
    Binary('==', Ident(RESULT), IntLit(1n)),
    srcNode,
  )
}

// filter and map append to a list of their own, in place: `@result + [x]` would copy it each pass; transformMap
// inserts into a map of its own alike
function Append(elem) { return { type: 'Append', list: Ident(RESULT), elem } }
function Insert(key, value) { return { type: 'Insert', map: Ident(RESULT), key, value } }
function InsertAll(entries) { return { type: 'InsertAll', map: Ident(RESULT), entries } }
const accumList = () => ({ type: 'AccumList' })
const accumDone = () => ({ type: 'AccumDone', expr: Ident(RESULT) })

// cel-go's transformMapEntry: each map the expression gives merged into the result, a key it repeats an error
function expandTransformMapEntry(iterRange, iterVar, pred, f, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, { type: 'AccumMap' },
    BoolLit(true),
    pred ? Ternary(pred, InsertAll(f), Ident(RESULT)) : InsertAll(f),
    accumDone(),
    srcNode,
  )
}

function expandTransformMap(iterRange, iterVar, pred, f, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, { type: 'AccumMap' },
    BoolLit(true),
    pred ? Ternary(pred, Insert(Ident(iterVar), f), Ident(RESULT)) : Insert(Ident(iterVar), f),
    accumDone(),
    srcNode,
  )
}

function expandFilter(iterRange, iterVar, pred, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, accumList(),
    BoolLit(true),
    Ternary(pred, Append(Ident(iterVar)), Ident(RESULT)),
    accumDone(),
    srcNode,
  )
}

function expandMap(iterRange, iterVar, pred, f, srcNode) {
  return makeComprehension(
    iterVar, iterRange, RESULT, accumList(),
    BoolLit(true),
    pred ? Ternary(pred, Append(f), Ident(RESULT)) : Append(f),
    accumDone(),
    srcNode,
  )
}

// cel.bind(name, init, body) binds name as the accumulator of a loop over nothing, as cel-go does.
function expandBind(name, init, body, srcNode) {
  return makeComprehension(
    '@unused', List([]), name, init,
    BoolLit(false),
    Ident(name),
    body,
    srcNode,
  )
}

// t.optMap(x, e) is t.hasValue() ? optional.of(e with x = t.value()) : optional.none(), and optFlatMap the same
// without optional.of. t is bound once: cel-go repeats it, which doubles a chain of them with each link.
function expandOptMap(target, name, body, flat, srcNode) {
  const opt = Ident('@optional')
  const mapped = expandBind(name, { type: 'RCall', receiver: opt, method: 'value', args: [] }, body, srcNode)
  return expandBind('@optional', target, Ternary(
    { type: 'RCall', receiver: opt, method: 'hasValue', args: [] },
    flat ? mapped : { type: 'Call', name: 'optional.of', args: [mapped] },
    { type: 'Call', name: 'optional.none', args: [] },
  ), srcNode)
}

const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'existsOne', 'filter', 'map', 'transformList', 'transformMap', 'transformMapEntry'])

// the arguments each comprehension takes, its variables counted; one more names a second variable, the index or
// key with the element or value (cel-spec's two-variable comprehensions), except for map, whose third is a filter
const COMPREHENSION_ARITY = {
  all: [2, 3], exists: [2, 3], exists_one: [2, 3], existsOne: [2, 3], filter: [2, 2], map: [2, 3],
  transformList: [3, 4], transformMap: [3, 4], transformMapEntry: [3, 4],
}
const OPTIONAL_MACROS = new Set(['optMap', 'optFlatMap'])

// the kinds of value sort() and sortBy() order
const SORTABLE = new Set(['int', 'uint', 'double', 'decimal', 'bool', 'string', 'bytes', 'timestamp', 'duration', 'dyn'])

// Whether a value of `t` the host gives is read as one by the VM: a decimal, a timestamp or a duration may come
// in a form of the host's (a string), so where an expression reads one from the activation, the compiler converts
// it. A list is converted whole, as it is read; a map's values and an object's fields as each is.
function adapted(t) {
  switch (t.kind) {
    case 'decimal': case 'timestamp': case 'duration': return true
    case 'list': return adapted(t.elem)
    case 'optional': return adapted(t.of)
    default: return false
  }
}

// `out` marked to have its value read as `type`, where the host gives it
function adapt(out, type) {
  if (adapted(type)) out.adapt = type
  return out
}

// Whether a value of `t` holds, in a map's values or an object's fields, a value the host may give in a form of its
// own, which reading it whole leaves as the host gave it: equality of two such compares the host's spellings
function holdsHostForms(t, objects, seen = new Set()) {
  switch (t.kind) {
    case 'list': return holdsHostForms(t.elem, objects, seen)
    case 'optional': return holdsHostForms(t.of, objects, seen)
    case 'map': return adapted(t.value) || holdsHostForms(t.value, objects, seen)
    case 'object': {
      if (seen.has(t.name)) return false
      seen.add(t.name)
      const fields = objects.get(t.name)
      return fields !== undefined && [...fields.values()].some(f => adapted(f) || holdsHostForms(f, objects, seen))
    }
    default: return false
  }
}

// `node` with the selection `from` within it put as `to`
function replaceSelected(node, from, to) {
  return node === from ? to : { ...node, object: replaceSelected(node.object, from, to) }
}

// Whether a value may hold what the host gave: one made of literals, and of the library's functions, operators,
// selections and indexes of them, holds only what the expression made
function fromHost(node) {
  switch (node.type) {
    case 'IntLit': case 'UintLit': case 'FloatLit': case 'StringLit': case 'BytesLit': case 'BoolLit': case 'NullLit':
      return false
    case 'List': return node.elements.some(fromHost)
    case 'OptElement': return fromHost(node.expr)
    case 'Map': return node.entries.some(e => fromHost(e.value))
    case 'Unary': return node.overloadId !== undefined || fromHost(node.operand)
    case 'Binary': return node.overloadId !== undefined || fromHost(node.left) || fromHost(node.right)
    case 'Ternary': return fromHost(node.then) || fromHost(node.else)
    case 'Select': case 'OptSelect': case 'Index': case 'OptIndex': return fromHost(node.object)
    case 'Call': return node.overloadId !== undefined || node.args.some(fromHost)
    default: return true
  }
}

// null and optional.none() hold nothing an equality compares
function holdsNothing(node) {
  return node.type === 'NullLit' || (node.type === 'Call' && node.name === 'optional.none')
}

function holdsDyn(t) {
  switch (t.kind) {
    case 'dyn': return true
    case 'list': return holdsDyn(t.elem)
    case 'map': return holdsDyn(t.key) || holdsDyn(t.value)
    case 'optional': return holdsDyn(t.of)
    default: return false
  }
}

// Whether a type is or holds a decimal: only then may an operator take one of the decimal extension's overloads
function mentionsDecimal(t) {
  switch (t.kind) {
    case 'decimal': return true
    case 'list': return mentionsDecimal(t.elem)
    case 'map': return mentionsDecimal(t.key) || mentionsDecimal(t.value)
    case 'optional': return mentionsDecimal(t.of)
    default: return false
  }
}

// ---------------------------------------------------------------------------
// Checker
// ---------------------------------------------------------------------------

/**
 * Expand macros, resolve names and infer types.
 *
 * @param {object} ast    - root AST node from parse()
 * @param {object|null} [config] - the environment's config (Environment.toConfig()), or null
 * @returns {{ ast: object, type: object }}
 * @throws {CheckError}
 */
export function check(ast, config = null, issues, annotate = false) {
  const typed = config !== null && config !== undefined
  const variables = typed ? config.variables ?? null : null
  const objects = typed ? config.objects ?? new Map() : new Map()
  const constants = typed ? config.constants ?? new Map() : new Map()
  const customFunctions = typed ? config.customFunctions ?? new Map() : new Map()
  const customMethods = typed ? config.customMethods ?? new Map() : new Map()
  const customOperators = typed ? config.customOperators ?? new Map() : new Map()
  const enums = typed ? config.enums ?? new Map() : new Map()
  const allowed = typed ? config.library ?? null : null
  const homogeneous = typed && config.homogeneousAggregateLiterals === true
  const dotted = variables !== null && [...variables.keys()].some(n => n.includes('.'))

  // `details` are fields the error carries, as `subject`, the name it was about
  function fail(node, msg, details) {
    throw Object.assign(new CheckError(msg, node.line, node.col), details)
  }

  // an error the checking may go on past, its node taken as dyn: thrown, or where `issues` gathers them, kept
  function report(error) {
    if (issues === undefined) throw error
    issues.push(error)
  }

  // a type error: reported with an environment, dyn without one
  function mistyped(node, msg, details) {
    if (typed) report(Object.assign(new CheckError(msg, node.line, node.col), details))
    return DYN
  }

  function available(name) {
    return allowed === null || allowed.has(name)
  }

  function requireAvailable(node, name) {
    if (!available(name)) fail(node, `'${name}' is not available in this environment`)
  }

  // a built-in left out of the environment's library is no overload, though a custom one of its name may be
  function builtinFunction(name) {
    return available(name) ? LIBRARY.functions.get(name) : undefined
  }

  function builtinMethod(name) {
    return available(name) ? LIBRARY.methods.get(name) : undefined
  }

  function scopeNames(scope) {
    const names = new Set()
    for (let s = scope; s !== null; s = s.parent) for (const n of s.vars.keys()) names.add(n)
    return names
  }

  function lookup(scope, name) {
    for (let s = scope; s !== null; s = s.parent) {
      if (s.vars.has(name)) return s.vars.get(name)
    }
    return undefined
  }

  function bind(scope, vars) {
    return { parent: scope, vars }
  }

  // Whether `name` is bound as a value: a loop variable, a declared variable or a constant.
  function isValue(scope, name) {
    if (lookup(scope, name) !== undefined) return true
    if (constants.has(name)) return true
    return variables !== null && variables.has(name)
  }

  // The dotted name of a chain of identifiers and field selections, or null.
  function qualifiedName(node) {
    if (node.type === 'Ident') return node.name
    if (node.type === 'Select') {
      const left = qualifiedName(node.object)
      return left === null ? null : `${left}.${node.field}`
    }
    return null
  }

  function rootName(node) {
    while (node.type === 'Select') node = node.object
    return node.type === 'Ident' ? node.name : null
  }

  // Resolve a call against overloads: the first custom one that takes the arguments wins, as a custom
  // function extends the built-in one of its name; then the built-ins, whose results are joined.
  function resolve(custom, builtin, args) {
    const matching = (overloads) => {
      const out = []
      for (const o of overloads) {
        const params = o.receiver ? [o.receiver, ...o.params] : o.params
        if (params.length !== args.length) continue
        const bindings = new Map()
        if (params.every((p, i) => isAssignable(p, args[i], bindings))) {
          out.push({ overload: o, result: substitute(o.result, bindings), params })
        }
      }
      return out
    }
    if (custom) {
      const found = matching(custom)
      if (found.length > 1 && new Set(found.map(f => f.overload.id)).size > 1) {
        return { ambiguous: found.map(f => f.overload) }
      }
      if (found.length > 0) return { id: found[0].overload.id, type: found[0].result, params: found[0].params }
    }
    if (builtin) {
      const found = matching(builtin)
      if (found.length > 0) {
        const type = found.every(f => equals(f.result, found[0].result)) ? found[0].result : DYN
        return { type }
      }
    }
    return null
  }

  // whether an overload of the name takes n arguments, a receiver counted: none is a mistake whatever the
  // types, so it is refused unchecked as well, and no built-in is left to read past what it was given
  function takesArity(custom, builtin, n) {
    const fits = o => (o.receiver ? o.params.length + 1 : o.params.length) === n
    return (custom ?? []).some(fits) || (builtin ?? []).some(fits)
  }

  // where a field is compared with null, which its type has no value of: has() tells whether the host gave it
  function nullHint(op, left, right) {
    if (op !== '==' && op !== '!=') return ''
    const field = left.type === 'NullLit' ? right : right.type === 'NullLit' ? left : null
    if (field === null || field.type !== 'Select') return ''
    return `: has(${qualifiedName(field) ?? `….${field.field}`}) tells whether the host gave it, or a field declared with a ? (as decimal?) compares with null`
  }

  // a string literal compared with a value of an enum must be one of its values: the mistake an author makes most
  // a string literal where an enum stands is one of its values, inside a list or map literal as well
  function enumLiteral(type, node) {
    if (type.kind === 'list' && node.type === 'List') {
      for (const e of node.elements) enumLiteral(type.elem, e)
      return
    }
    if (type.kind === 'map' && node.type === 'Map') {
      for (const { key, value } of node.entries) {
        enumLiteral(type.key, key)
        enumLiteral(type.value, value)
      }
      return
    }
    if (type.enum === undefined || node.type !== 'StringLit' || type.enum.values.has(node.value)) return
    const values = [...type.enum.values]
    const listed = values.length > 12 ? `${values.slice(0, 12).join(', ')}…` : values.join(', ')
    mistyped(node, `'${node.value}' is no value of ${type.enum.name} (${listed})${didYouMean(node.value, values)}`, { subject: node.value, type: type.enum.name })
  }

  // A registered overload of an operator that takes the operands, where no operand is or holds dyn: a value of an
  // object type is a plain object, which says nothing of the type it was declared, so evaluation cannot choose one
  function customOperator(node, name, operands) {
    const overloads = customOperators.get(name)
    if (overloads === undefined || operands.some(o => holdsDyn(o.type))) return null
    const r = resolve(overloads, null, operands.map(o => o.type))
    if (r === null) return null
    if (r.ambiguous) fail(node, `ambiguous operator '${node.op}' for ${describeArgs(operands.map(o => o.type))}`)
    return r
  }

  function describeArgs(args) {
    return args.map(format).join(', ')
  }

  // ── Walk ─────────────────────────────────────────────────────────────────

  /** @returns {{ node: object, type: object }} */
  // with `annotate`, each checked node carries its type (`ctype`), for what reads the checked tree after
  function walk(node, scope) {
    const result = walkNode(node, scope)
    if (annotate) result.node.ctype = result.type
    return result
  }

  function walkNode(node, scope) {
    switch (node.type) {
      case 'IntLit':
        if (node.value < INT64_MIN || node.value > INT64_MAX) fail(node, `integer literal out of range: ${node.value}`)
        return { node, type: INT }
      case 'UintLit':
        if (node.value > UINT64_MAX) fail(node, `unsigned integer literal out of range: ${node.value}u`)
        return { node, type: UINT }
      case 'FloatLit':  return { node, type: DOUBLE }
      case 'StringLit': return { node, type: STRING }
      case 'BytesLit':  return { node, type: BYTES }
      case 'BoolLit':   return { node, type: BOOL }
      case 'NullLit':   return { node, type: NULL }

      case 'Ident':     return walkIdent(node, scope)

      case 'Unary': {
        const operand = walk(node.operand, scope)
        const name = node.op === '!' ? '!_' : '-_'
        const custom = customOperator(node, name, [operand])
        if (custom !== null) return { node: adapt({ ...node, operand: operand.node, overloadId: custom.id }, custom.type), type: custom.type }
        const table = mentionsDecimal(operand.type) ? LIBRARY.operators : LIBRARY.plainOperators
        const r = resolve(null, table.get(name), [operand.type])
        const type = r ? r.type : mistyped(node, `no such overload: ${node.op}${format(operand.type)}`)
        return { node: { ...node, operand: operand.node }, type }
      }

      case 'Binary': {
        const left = walk(node.left, scope)
        const right = walk(node.right, scope)
        const name = BINARY_OPS[node.op]
        const custom = customOperator(node, name, [left, right])
        if (custom !== null) {
          return { node: adapt({ ...node, left: left.node, right: right.node, overloadId: custom.id }, custom.type), type: custom.type }
        }
        // the decimal extension's overloads apply where an operand is or holds a decimal, so an operand of dyn takes
        // the overloads it took without them: dyn + int is an int, as it was
        const table = mentionsDecimal(left.type) || mentionsDecimal(right.type) ? LIBRARY.operators : LIBRARY.plainOperators
        const r = resolve(null, table.get(name), [left.type, right.type])
        const type = r ? r.type : mistyped(node, `no such overload: ${format(left.type)} ${node.op} ${format(right.type)}${nullHint(node.op, left.node, right.node)}`)
        if (node.op === '==' || node.op === '!=') {
          enumLiteral(left.type, right.node)
          enumLiteral(right.type, left.node)
        } else if (node.op === 'in' && (right.type.kind === 'list' || right.type.kind === 'map')) {
          enumLiteral(right.type.kind === 'list' ? right.type.elem : right.type.key, left.node)
          if (right.node.type === 'List') for (const e of right.node.elements) enumLiteral(left.type, e)
        }
        if ((node.op === '==' || node.op === '!=' || node.op === 'in') && !holdsNothing(left.node) && !holdsNothing(right.node)) {
          const sides = [[left.node, left.type], [right.node, node.op !== 'in' ? right.type : right.type.kind === 'list' ? right.type.elem : DYN]]
          const whole = sides.find(([n, t]) => holdsHostForms(t, objects) && fromHost(n))
          if (whole !== undefined) {
            mistyped(node, `cannot compare ${format(whole[1])} whole: the decimals, timestamps and durations the host gave in it are compared as the host wrote them, so compare them one by one`)
          }
        }
        const out = { ...node, left: left.node, right: right.node }
        // an operand of dyn in arithmetic of another number: a decimal there is refused as evaluation goes
        if (typed && table === LIBRARY.plainOperators && UINT_ARITHMETIC.has(node.op) && isNumeric(type)) {
          if (left.type.kind === 'dyn') out.left = { ...out.left, notDecimal: true }
          if (right.type.kind === 'dyn') out.right = { ...out.right, notDecimal: true }
        }
        // arithmetic known to be of uints runs as such: evaluation alone cannot tell a uint from an int
        if (type.kind === 'uint' && UINT_ARITHMETIC.has(node.op)) out.uint = true
        return { node: out, type }
      }

      case 'Ternary': {
        const cond = walk(node.cond, scope)
        const then = walk(node.then, scope)
        const else_ = walk(node.else, scope)
        const r = resolve(null, LIBRARY.operators.get('_?_:_'), [cond.type, then.type, else_.type])
        const type = r
          ? r.type
          : !isAssignable(BOOL, cond.type, new Map())
            ? mistyped(node.cond, `condition must be bool, got ${format(cond.type)}`)
            : mistyped(node, `branches must be of one type, got ${format(then.type)} and ${format(else_.type)}`)
        return { node: { ...node, cond: cond.node, then: then.node, else: else_.node }, type }
      }

      case 'Select': {
        if (DANGEROUS_FIELDS.has(node.field)) fail(node, `field name '${node.field}' is not allowed`)
        const qualified = dotted || enums.size > 0 || QUALIFIED_TYPE_ENDS.has(node.field) ? qualifiedName(node) : null
        if (qualified !== null && lookup(scope, rootName(node)) === undefined) {
          // an enum's value, as Status.SHIPPED, where the enum's first part names no value
          const enumName = qualified.slice(0, qualified.lastIndexOf('.'))
          const named = enums.get(enumName)
          if (named !== undefined && !isValue(scope, rootName(node))) {
            if (!named.enum.values.has(node.field)) fail(node, `'${node.field}' is no value of ${enumName}${didYouMean(node.field, named.enum.values)}`, { subject: node.field, type: enumName })
            return { node: at({ type: 'StringLit', value: node.field }, node), type: named }
          }
          // a variable of a dotted name, the longest that the selection begins with, as cel-spec resolves one
          if (dotted) {
            for (let n = node; n.type === 'Select'; n = n.object) {
              const name = qualifiedName(n)
              if (variables.has(name)) return walk(replaceSelected(node, n, at({ type: 'Ident', name }, n)), scope)
            }
          }
          // a qualified type name, as google.protobuf.Timestamp, where its first part names no value
          if (TYPE_NAMES.has(qualified) && !isValue(scope, rootName(node))) {
            return { node: at({ type: 'TypeLit', name: TYPE_NAMES.get(qualified) }, node), type: TYPE }
          }
        }
        const object = walk(node.object, scope)
        const type = fieldType(node, object.type, node.field)
        return { node: adapt({ ...node, object: object.node }, type), type }
      }

      case 'OptSelect': {
        if (DANGEROUS_FIELDS.has(node.field)) fail(node, `field name '${node.field}' is not allowed`)
        const object = walk(node.object, scope)
        // an optional receiver chains: its value is selected from, and a field that is itself optional nests
        const target = object.type.kind === 'optional' ? object.type.of : object.type
        const type = optional(fieldType(node, target, node.field))
        // a field of an object that the host gave as null is unset
        const unsetNull = target.kind === 'object'
        return { node: adapt({ ...node, object: object.node, unsetNull }, type), type }
      }

      case 'Index':
      case 'OptIndex': {
        const object = walk(node.object, scope)
        const index = walk(node.index, scope)
        // indexing an optional is optional indexing, as selecting from one is optional selection
        const opt = node.type === 'OptIndex' || object.type.kind === 'optional'
        const target = object.type.kind === 'optional' ? object.type.of : object.type
        const r = resolve(null, LIBRARY.operators.get('_[_]'), [target, index.type])
        let type = r ? r.type : mistyped(node, `cannot index ${format(target)} by ${format(index.type)}`)
        if (target.kind === 'map') enumLiteral(target.key, index.node)
        if (opt) type = optional(type)
        const out = { ...node, object: object.node, index: index.node }
        return { node: target.kind === 'map' ? adapt(out, type) : out, type }
      }

      case 'OptElement': {
        const expr = walk(node.expr, scope)
        const type = expr.type.kind === 'optional'
          ? expr.type.of
          : expr.type.kind === 'dyn' ? DYN : mistyped(node, `an optional element must be optional, got ${format(expr.type)}`)
        return { node: { ...node, expr: expr.node }, type }
      }

      case 'List': {
        const elements = node.elements.map(e => walk(e, scope))
        if (homogeneous) oneType(elements, 'elements of a list')
        const elem = elements.length === 0 ? DYN : elements.map(e => e.type).reduce(join)
        return { node: { ...node, elements: elements.map(e => e.node) }, type: list(elem) }
      }

      case 'Map': {
        const entries = node.entries.map(({ key, value }) => ({ key: walk(key, scope), value: walk(value, scope) }))
        for (const { key } of entries) {
          const k = key.type.kind
          if (k !== 'string' && k !== 'int' && k !== 'uint' && k !== 'bool' && k !== 'dyn') {
            mistyped(key.node.line !== undefined ? key.node : node, `a map key must be int, uint, bool or string, got ${format(key.type)}`)
          }
        }
        if (homogeneous) {
          oneType(entries.map(e => e.key), 'keys of a map')
          oneType(entries.map(e => e.value), 'values of a map')
        }
        const keyType = entries.length === 0 ? DYN : entries.map(e => e.key.type).reduce(join)
        const valueType = entries.length === 0 ? DYN : entries.map(e => e.value.type).reduce(join)
        return {
          node: { ...node, entries: entries.map(e => ({ key: e.key.node, value: e.value.node })) },
          type: map(keyType, valueType),
        }
      }

      case 'Call':  return walkCall(node, scope)
      case 'RCall': return walkRCall(node, scope)

      default:
        throw new CheckError(`Unknown AST node type: '${node.type}'`)
    }
  }

  // homogeneousAggregateLiterals, as cel-go has it: the parts of a literal are of one type, dyn fitting any part of
  // one, as the empty list in [[1], []]; each part is held to the type of those before it, whatever their order
  function oneType(parts, what) {
    let type = null
    for (const p of parts) {
      if (type === null) { type = p.type; continue }
      const wider = widen(type, p.type)
      if (wider === null) {
        fail(p.node.line !== undefined ? p.node : parts[0].node, `${what} literal must be of one type, got ${format(type)} and ${format(p.type)}`)
      }
      type = wider
    }
  }


  function walkIdent(node, scope) {
    const { name } = node
    if (RESERVED.has(name)) fail(node, `'${name}' is a reserved word and cannot be used as an identifier`)
    const bound = lookup(scope, name)
    if (bound !== undefined) return { node, type: bound }
    if (variables !== null && variables.has(name)) return { node: adapt({ ...node }, variables.get(name)), type: variables.get(name) }
    if (constants.has(name)) return { node, type: TAG_TYPES[constants.get(name).tag] ?? DYN }
    if (TYPE_NAMES.has(name)) {
      // without declarations, a variable of the activation may take a type's name: it wins where it is bound
      if (variables === null) return { node: { ...node, orType: TYPE_NAMES.get(name) }, type: DYN }
      return { node: at({ type: 'TypeLit', name: TYPE_NAMES.get(name) }, node), type: TYPE }
    }
    // an undeclared name, where variables are declared: the compiler's error, with where it is and what it may misspell
    if (typed && variables !== null) {
      const known = [...variables.keys(), ...constants.keys(), ...[...scopeNames(scope)]]
      report(Object.assign(new CompileError(`Undeclared variable: '${name}'${didYouMean(name, known)}`, node.line, node.col), { subject: name }))
    }
    return { node, type: DYN }
  }

  function fieldType(node, type, field) {
    switch (type.kind) {
      case 'dyn': return DYN
      case 'map':
        if (type.key.kind === 'string' || type.key.kind === 'dyn') return type.value
        return mistyped(node, `cannot select field '${field}' from ${format(type)}`)
      case 'object': {
        const fields = objects.get(type.name)
        if (!fields) return mistyped(node, `unknown type '${type.name}'`)
        if (!fields.has(field)) return mistyped(node, `no field '${field}' on ${type.name}${didYouMean(field, fields.keys())}`, { subject: field })
        return fields.get(field)
      }
      case 'optional':
        // selecting through an optional of an optional is an error, as in cel-go
        if (type.of.kind === 'optional') return mistyped(node, `cannot select field '${field}' from ${format(type)}`)
        return optional(fieldType(node, type.of, field))
      default:
        return mistyped(node, `cannot select field '${field}' from ${format(type)}`)
    }
  }

  // ── Calls ────────────────────────────────────────────────────────────────

  function walkCall(node, scope) {
    const { name } = node
    if (name === 'has') {
      requireAvailable(node, 'has')
      return walkHas(node, scope)
    }
    return walkFunction(node, name, node.args, scope)
  }

  // A global function call, by its (possibly qualified) name.
  function walkFunction(node, name, rawArgs, scope) {
    const custom = customFunctions.get(name)
    const builtin = builtinFunction(name)
    const variadic = VARIADIC_NUMERIC.has(name)
    if (!custom && (LIBRARY.functions.has(name) || variadic)) requireAvailable(node, name)
    // an unknown name is the mistake, before what its arguments name
    if (typed && !custom && !builtin && !variadic) {
      mistyped(node, `unknown function '${name}'${hint(name, [...customFunctions.keys(), ...LIBRARY.functions.keys(), ...VARIADIC_NUMERIC, 'has'].filter(available))}`, { subject: name })
    }
    const args = rawArgs.map(a => walk(a, scope))
    const out = { ...node, type: 'Call', name, args: args.map(a => a.node) }
    delete out.receiver
    delete out.method
    const types = args.map(a => a.type)

    if (variadic && !custom) return { node: out, type: variadicNumeric(node, name, types) }

    if (!custom && !builtin) return { node: out, type: DYN }
    const r = resolve(custom, builtin, types)
    if (r && r.ambiguous) {
      fail(node, `ambiguous call of '${name}(${describeArgs(types)})': convert the arguments of dyn to pick an overload`)
    }
    if (!r && !takesArity(custom, builtin, types.length)) fail(node, `no overload of '${name}' takes ${types.length} argument${types.length === 1 ? '' : 's'}`)
    if (!r) return { node: out, type: mistyped(node, `no matching overload for '${name}(${describeArgs(types)})'`, { subject: name, args: types.map(format) }) }
    if (r.id !== undefined) {
      out.overloadId = r.id
      adapt(out, r.type)
      r.params.forEach((p, i) => enumLiteral(p, out.args[i]))
    }
    // a uint result of a bit function, or a uint whose type() is asked or dyn() is taken, is marked one as evaluation goes
    if (r.id === undefined && (UINT_RESULTS.has(name) ? r.type.kind === 'uint' : (name === 'type' || name === 'dyn') && types[0].kind === 'uint')) {
      out.asUint = true
    }
    if (r.id === undefined && name === 'math.sum') out.sumOf = types[0].kind === 'list' ? types[0].elem.kind : 'dyn'
    // a type is its name at runtime, so type() of one is known here
    if (r.id === undefined && name === 'type' && types[0].kind === 'type') out.ofType = true
    if (r.id === undefined && (name === 'matches' || name.startsWith('regex.'))) validPattern(out.args[1], name === 'regex.extract' || name === 'regex.extractAll')
    if (r.id === undefined && LITERALS.has(name)) validLiteral(name, out.args[0])
    return { node: out, type: r.type }
  }

  // A literal a builtin cannot read is an error where it is written, as cel-go's literal validators have it: the
  // expression would fail wherever it reached it
  function validPattern(node, oneGroup = false) {
    if (!typed || node?.type !== 'StringLit') return
    try {
      const prog = compilePattern(node.value)
      // regex.extract and extractAll give a match or its one group's text
      if (oneGroup && prog.groups > 1) mistyped(node, `invalid regular expression: more than one capturing group, which regex.extract and regex.extractAll refuse`)
    } catch (e) {
      if (!(e instanceof RegexError)) throw e
      mistyped(node, e.message)
    }
  }

  function validLiteral(name, node) {
    if (!typed || node?.type !== 'StringLit') return
    const why = literalError(name, node.value)
    if (why !== null) mistyped(node, `invalid literal: ${why}`)
  }

  function variadicNumeric(node, name, types) {
    if (types.length === 0) fail(node, `${name}() takes at least one argument`)
    const items = types.length === 1 && types[0].kind === 'list' ? [types[0].elem] : types
    if (types.length === 1 && types[0].kind !== 'list' && !isNumeric(types[0]) && types[0].kind !== 'dyn') {
      return mistyped(node, `no matching overload for '${name}(${describeArgs(types)})'`)
    }
    for (const t of items) {
      if (!isNumeric(t) && t.kind !== 'dyn') return mistyped(node, `no matching overload for '${name}(${describeArgs(types)})'`)
    }
    return items.every(t => equals(t, items[0])) ? items[0] : DYN
  }

  function walkRCall(node, scope) {
    const { receiver, method, args } = node

    // cel.bind(name, init, body)
    if (method === 'bind' && receiver.type === 'Ident' && receiver.name === 'cel' && !isValue(scope, 'cel')) {
      requireAvailable(node, 'cel.bind')
      if (args.length !== 3 || args[0].type !== 'Ident') fail(node, `cel.bind takes a name, an initial value and an expression`)
      return walkBind(node, scope)
    }

    if (COMPREHENSIONS.has(method)) {
      requireAvailable(node, method)
      return walkComprehension(node, scope)
    }

    if (OPTIONAL_MACROS.has(method)) {
      requireAvailable(node, method)
      return walkOptMap(node, scope)
    }

    if (method === 'sortBy') {
      requireAvailable(node, method)
      return walkSortBy(node, scope)
    }

    // a macro by its name and its arguments' number, as cel-go matches one: reduce of another is a custom function's
    // or method's where one has the name
    const qualifier = qualifiedName(receiver)
    const registered = customMethods.has(method) || (qualifier !== null && customFunctions.has(`${qualifier}.${method}`))
    if (method === 'reduce' && (args.length === 4 || !registered)) {
      requireAvailable(node, method)
      return walkReduce(node, scope)
    }

    // a qualified function: math.abs(x), strings.quote(s), optional.of(v) or a custom fin.clamp(...)
    const qualified = qualifiedName(receiver)
    if (qualified !== null && !isValue(scope, rootName(receiver))) {
      const name = `${qualified}.${method}`
      if (customFunctions.has(name) || LIBRARY.functions.has(name) || VARIADIC_NUMERIC.has(name)) {
        return walkFunction(node, name, args, scope)
      }
      // a function of a namespace that has none of that name (math.max) is an unknown function, not a method
      const namespace = `${qualified}.`
      if ([...customFunctions.keys(), ...LIBRARY.functions.keys(), ...VARIADIC_NUMERIC].some(f => f.startsWith(namespace))) {
        return walkFunction(node, name, args, scope)
      }
    }

    const custom = customMethods.get(method)
    const builtin = builtinMethod(method)
    if (!custom && LIBRARY.methods.has(method)) requireAvailable(node, method)
    // an unknown name is the mistake, before what its arguments name, as a loop variable of a misspelt macro
    if (typed && !custom && !builtin) {
      const macros = [...COMPREHENSIONS, ...OPTIONAL_MACROS, 'sortBy', 'reduce'].filter(available)
      const known = [...customMethods.keys(), ...LIBRARY.methods.keys(), ...macros].filter(available)
      mistyped(node, `unknown method '${method}'${hint(method, known)}`, { subject: method })
      // a misspelt macro's arguments name its loop variables, which would each be reported undeclared
      if (nearest(method, macros) !== null) return { node: { ...node, receiver: walk(receiver, scope).node }, type: DYN }
    }
    const recv = walk(receiver, scope)
    const walkedArgs = args.map(a => walk(a, scope))
    const out = { ...node, receiver: recv.node, args: walkedArgs.map(a => a.node) }
    const types = [recv.type, ...walkedArgs.map(a => a.type)]
    if (!custom && !builtin) return { node: out, type: DYN }
    const r = resolve(custom, builtin, types)
    if (r && r.ambiguous) {
      fail(node, `ambiguous call of '${format(recv.type)}.${method}(${describeArgs(types.slice(1))})': convert the arguments of dyn to pick an overload`)
    }
    if (!r && !takesArity(custom, builtin, types.length)) {
      fail(node, `no overload of '${method}' takes ${types.length - 1} argument${types.length === 2 ? '' : 's'}`)
    }
    if (!r) {
      return { node: out, type: mistyped(node, `no matching overload for '${format(recv.type)}.${method}(${describeArgs(types.slice(1))})'`) }
    }
    if (r.id !== undefined) {
      out.overloadId = r.id
      adapt(out, r.type)
      r.params.forEach((p, i) => enumLiteral(p, i === 0 ? out.receiver : out.args[i - 1]))
    }
    if (r.id === undefined && method === 'matches') validPattern(out.args[0])
    return { node: out, type: r.type }
  }

  // ── Macros ───────────────────────────────────────────────────────────────

  function walkHas(node, scope) {
    if (node.args.length !== 1) fail(node, `'has' macro requires exactly 1 argument, got ${node.args.length}`)
    const arg = node.args[0]
    if (arg.type !== 'Select') {
      fail(node, `argument to 'has' must be a field selection expression (e.g. has(obj.field))`)
    }
    if (DANGEROUS_FIELDS.has(arg.field)) fail(arg, `field name '${arg.field}' is not allowed`)
    const object = walk(arg.object, scope)
    const t = object.type.kind === 'optional' ? object.type.of : object.type
    // a field of an object the host gave as null is unset, as an unset protobuf field is in cel-go
    let unsetNull = false
    if (t.kind === 'object') {
      fieldType(arg, t, arg.field)
      unsetNull = true
    } else if (t.kind !== 'map' && t.kind !== 'dyn') {
      mistyped(arg, `has() takes a field of a map or an object, got ${format(t)}`)
    }
    return { node: at({ type: 'HasMacro', expr: { ...arg, object: object.node }, unsetNull }, node), type: BOOL }
  }

  function walkBind(node, scope) {
    const [nameNode, initNode, bodyNode] = node.args
    const init = walk(initNode, scope)
    const body = walk(bodyNode, bind(scope, new Map([[nameNode.name, init.type]])))
    return { node: expandBind(nameNode.name, init.node, body.node, node), type: body.type }
  }

  // l.reduce(acc, x, init, step): acc is init, then step of acc and each element (a map's key) in turn, as cel-go's
  // lead drew it in cel-spec#143; a comprehension whose accumulator the expression names, of init's type throughout
  function walkReduce(node, scope) {
    const { receiver, args } = node
    if (args.length !== 4) fail(node, `macro 'reduce' takes 4 arguments, got ${args.length}`)
    const [acc, iter] = args
    for (const n of [acc, iter]) {
      if (n.type !== 'Ident') fail(n, `the first two arguments of macro 'reduce' must be the names of variables`)
      if (RESERVED.has(n.name)) fail(n, `'${n.name}' is a reserved word and cannot be used as an identifier`)
    }
    if (acc.name === iter.name) fail(iter, `the two variables of macro 'reduce' must differ`)
    const range = walk(receiver, scope)
    const elem = range.type.kind === 'list' ? range.type.elem : range.type.kind === 'map' ? range.type.key
      : range.type.kind === 'dyn' ? DYN : mistyped(receiver, `cannot iterate over ${format(range.type)}`)
    const init = walk(args[2], scope)
    const step = walk(args[3], bind(scope, new Map([[iter.name, elem], [acc.name, init.type]])))
    if (!isAssignable(init.type, step.type, new Map())) {
      mistyped(args[3], `the step of 'reduce' must be of its initial value's type, ${format(init.type)}, got ${format(step.type)}`)
    }
    return {
      node: makeComprehension(iter.name, range.node, acc.name, init.node, BoolLit(true), step.node, Ident(acc.name), node),
      // a step of dyn may give what init's type is not
      type: holdsDyn(step.type) && !equals(init.type, step.type) ? join(init.type, step.type) : init.type,
    }
  }

  // l.sortBy(x, key): the list bound once, its keys made by map, and the two sorted together by @sortByKeys
  function walkSortBy(node, scope) {
    const { receiver, args } = node
    if (args.length !== 2) fail(node, `macro 'sortBy' takes 2 arguments, got ${args.length}`)
    if (args[0].type !== 'Ident') fail(args[0], `the first argument of macro 'sortBy' must be the name of a variable`)
    const name = args[0].name
    if (RESERVED.has(name)) fail(args[0], `'${name}' is a reserved word and cannot be used as an identifier`)
    const range = walk(receiver, scope)
    let elem
    switch (range.type.kind) {
      case 'list': elem = range.type.elem; break
      case 'dyn':  elem = DYN; break
      default:     elem = mistyped(receiver, `sortBy takes a list, got ${format(range.type)}`)
    }
    const key = walk(args[1], bind(scope, new Map([[name, elem]])))
    if (!SORTABLE.has(key.type.kind)) mistyped(args[1], `a key of sortBy must be comparable, got ${format(key.type)}`)
    const list = Ident('@sortBy')
    const keys = expandMap(list, name, null, key.node, node)
    const sorted = { type: 'Call', name: '@sortByKeys', args: [list, keys] }
    if (annotate) {
      list.ctype = range.type
      keys.ctype = Object.freeze({ kind: 'list', elem: key.type })
      sorted.ctype = range.type
    }
    return { node: expandBind('@sortBy', range.node, sorted, node), type: range.type.kind === 'list' ? range.type : DYN }
  }

  function walkOptMap(node, scope) {
    const { receiver, method, args } = node
    if (args.length !== 2) fail(node, `macro '${method}' takes 2 arguments, got ${args.length}`)
    if (args[0].type !== 'Ident') fail(args[0], `the first argument of macro '${method}' must be the name of a variable`)
    const name = args[0].name
    if (RESERVED.has(name)) fail(args[0], `'${name}' is a reserved word and cannot be used as an identifier`)
    const target = walk(receiver, scope)
    let elem
    switch (target.type.kind) {
      case 'optional': elem = target.type.of; break
      case 'dyn':      elem = DYN; break
      default:         elem = mistyped(receiver, `'${method}' takes an optional, got ${format(target.type)}`)
    }
    const body = walk(args[1], bind(scope, new Map([[name, elem]])))
    let type
    if (method === 'optMap') {
      type = optional(body.type)
    } else if (body.type.kind === 'optional' || body.type.kind === 'dyn') {
      type = body.type
    } else {
      type = mistyped(args[1], `the expression of 'optFlatMap' must be optional, got ${format(body.type)}`)
    }
    return { node: expandOptMap(target.node, name, body.node, method === 'optFlatMap', node), type }
  }

  function walkComprehension(node, scope) {
    const { receiver, method, args } = node
    const [least, most] = COMPREHENSION_ARITY[method]
    if (args.length < least || args.length > most) {
      fail(node, `macro '${method}' takes ${least === most ? least : `${least} or ${most}`} arguments, got ${args.length}`)
    }
    const two = method.startsWith('transform') || (method !== 'map' && args.length === 3)
    const names = two ? args.slice(0, 2) : args.slice(0, 1)
    for (const n of names) {
      if (n.type !== 'Ident') fail(n, `the variables of macro '${method}' must be the name of a loop variable`)
      if (RESERVED.has(n.name)) fail(n, `'${n.name}' is a reserved word and cannot be used as an identifier`)
    }
    if (two && names[0].name === names[1].name) fail(names[1], `the two variables of macro '${method}' must differ`)
    const iterVar = names[0].name
    const range = walk(receiver, scope)
    // one variable takes a list's elements or a map's keys; two take a list's indices and elements, or a map's
    // keys and values
    let first, second
    switch (range.type.kind) {
      case 'list': [first, second] = two ? [INT, range.type.elem] : [range.type.elem]; break
      case 'map':  [first, second] = [range.type.key, range.type.value]; break
      case 'dyn':  [first, second] = [DYN, DYN]; break
      default:     first = second = mistyped(receiver, `cannot iterate over ${format(range.type)}`)
    }
    const inner = bind(scope, new Map(two ? [[iterVar, first], [names[1].name, second]] : [[iterVar, first]]))
    const predicate = (expr) => {
      const r = walk(expr, inner)
      if (!isAssignable(BOOL, r.type, new Map())) mistyped(expr, `the condition of '${method}' must be bool, got ${format(r.type)}`)
      return r
    }
    const rest = args.slice(names.length)
    const twoVars = (out) => {
      if (two) {
        out.node.iterVar2 = names[1].name
        if (range.type.kind === 'map' && adapted(range.type.value)) out.node.adaptValue = range.type.value
      }
      return out
    }

    switch (method) {
      case 'all':        { const p = predicate(rest[0]); return twoVars({ node: expandAll(range.node, iterVar, p.node, node), type: BOOL }) }
      case 'exists':     { const p = predicate(rest[0]); return twoVars({ node: expandExists(range.node, iterVar, p.node, node), type: BOOL }) }
      case 'exists_one':
      case 'existsOne':  { const p = predicate(rest[0]); return twoVars({ node: expandExistsOne(range.node, iterVar, p.node, node), type: BOOL }) }
      case 'filter':     { const p = predicate(rest[0]); return { node: expandFilter(range.node, iterVar, p.node, node), type: list(first) } }
      case 'map':
      case 'transformList': {
        const p = rest.length === 2 ? predicate(rest[0]) : null
        const f = walk(rest[rest.length - 1], inner)
        return twoVars({ node: expandMap(range.node, iterVar, p && p.node, f.node, node), type: list(f.type) })
      }
      case 'transformMap': {
        const p = rest.length === 2 ? predicate(rest[0]) : null
        const f = walk(rest[rest.length - 1], inner)
        const key = range.type.kind === 'list' ? INT : range.type.kind === 'map' ? range.type.key : DYN
        return twoVars({ node: expandTransformMap(range.node, iterVar, p && p.node, f.node, node), type: map(key, f.type) })
      }
      case 'transformMapEntry': {
        const p = rest.length === 2 ? predicate(rest[0]) : null
        const f = walk(rest[rest.length - 1], inner)
        const type = f.type.kind === 'map' ? f.type : f.type.kind === 'dyn' ? map(DYN, DYN) : mistyped(rest[rest.length - 1], `transformMapEntry takes an expression of a map, not ${format(f.type)}`)
        return twoVars({ node: expandTransformMapEntry(range.node, iterVar, p && p.node, f.node, node), type: type.kind === 'map' ? type : map(DYN, DYN) })
      }
    }
    throw new CheckError(`unknown macro '${method}'`)
  }

  const result = walk(ast, null)
  return { ast: result.node, type: result.type }
}
