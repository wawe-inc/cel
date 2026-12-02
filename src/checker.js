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
  format, equals, isAssignable, substitute, join, isNumeric,
} from './types.js'
import { LIBRARY, VARIADIC_NUMERIC } from './library.js'

export class CheckError extends Error {
  constructor(msg, line, col) {
    super(line !== undefined ? `${msg} at ${line}:${col}` : msg)
    this.name = 'CheckError'
    if (line !== undefined) {
      this.line = line
      this.col = col
    }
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
  ['null_type', 'null_type'], ['type', 'type'],
])

// Const pool tags (mirror compiler.js) and the types of constants of each
const TAG_TYPES = [NULL, BOOL, INT, UINT, DOUBLE, STRING, BYTES]

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
const UINT64_MAX = 2n ** 64n - 1n

const UINT_ARITHMETIC = new Set(['+', '-', '*', '/', '%'])

// functions whose uint result evaluation would give as an int, out of range where it is a bit pattern
const UINT_RESULTS = new Set([
  'math.bitAnd', 'math.bitOr', 'math.bitXor', 'math.bitNot', 'math.bitShiftLeft', 'math.bitShiftRight',
])

const BINARY_OPS = {
  '+': '_+_', '-': '_-_', '*': '_*_', '/': '_/_', '%': '_%_', '**': '_**_', '^': '_^_',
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

// filter and map append to a list of their own, in place: `@result + [x]` would copy it each pass
function Append(elem) { return { type: 'Append', list: Ident(RESULT), elem } }
const accumList = () => ({ type: 'AccumList' })
const accumDone = () => ({ type: 'AccumDone', expr: Ident(RESULT) })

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

const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])
const OPTIONAL_MACROS = new Set(['optMap', 'optFlatMap'])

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
export function check(ast, config = null) {
  const typed = config !== null && config !== undefined
  const variables = typed ? config.variables ?? null : null
  const objects = typed ? config.objects ?? new Map() : new Map()
  const constants = typed ? config.constants ?? new Map() : new Map()
  const customFunctions = typed ? config.customFunctions ?? new Map() : new Map()
  const customMethods = typed ? config.customMethods ?? new Map() : new Map()
  const allowed = typed ? config.library ?? null : null

  function fail(node, msg) {
    throw new CheckError(msg, node.line, node.col)
  }

  // a type error: thrown with an environment, dyn without one
  function mistyped(node, msg) {
    if (typed) fail(node, msg)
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
          out.push({ overload: o, result: substitute(o.result, bindings) })
        }
      }
      return out
    }
    if (custom) {
      const found = matching(custom)
      if (found.length > 1 && new Set(found.map(f => f.overload.id)).size > 1) {
        return { ambiguous: found.map(f => f.overload) }
      }
      if (found.length > 0) return { id: found[0].overload.id, type: found[0].result }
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

  function describeArgs(args) {
    return args.map(format).join(', ')
  }

  // ── Walk ─────────────────────────────────────────────────────────────────

  /** @returns {{ node: object, type: object }} */
  function walk(node, scope) {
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
        const r = resolve(null, LIBRARY.operators.get(name), [operand.type])
        const type = r ? r.type : mistyped(node, `no such overload: ${node.op}${format(operand.type)}`)
        return { node: { ...node, operand: operand.node }, type }
      }

      case 'Binary': {
        const left = walk(node.left, scope)
        const right = walk(node.right, scope)
        const name = BINARY_OPS[node.op]
        const r = resolve(null, LIBRARY.operators.get(name), [left.type, right.type])
        const type = r ? r.type : mistyped(node, `no such overload: ${format(left.type)} ${node.op} ${format(right.type)}`)
        const out = { ...node, left: left.node, right: right.node }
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
        const object = walk(node.object, scope)
        return { node: { ...node, object: object.node }, type: fieldType(node, object.type, node.field) }
      }

      case 'OptSelect': {
        if (DANGEROUS_FIELDS.has(node.field)) fail(node, `field name '${node.field}' is not allowed`)
        const object = walk(node.object, scope)
        // an optional receiver chains: its value is selected from, and a field that is itself optional nests
        const target = object.type.kind === 'optional' ? object.type.of : object.type
        return { node: { ...node, object: object.node }, type: optional(fieldType(node, target, node.field)) }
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
        if (opt) type = optional(type)
        return { node: { ...node, object: object.node, index: index.node }, type }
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

  function walkIdent(node, scope) {
    const { name } = node
    if (RESERVED.has(name)) fail(node, `'${name}' is a reserved word and cannot be used as an identifier`)
    const bound = lookup(scope, name)
    if (bound !== undefined) return { node, type: bound }
    if (variables !== null && variables.has(name)) return { node, type: variables.get(name) }
    if (constants.has(name)) return { node, type: TAG_TYPES[constants.get(name).tag] ?? DYN }
    if (TYPE_NAMES.has(name)) {
      // without declarations, a variable of the activation may take a type's name: it wins where it is bound
      if (variables === null) return { node: { ...node, orType: TYPE_NAMES.get(name) }, type: DYN }
      return { node: at({ type: 'TypeLit', name: TYPE_NAMES.get(name) }, node), type: TYPE }
    }
    // an undeclared name in strict mode is the compiler's to refuse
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
        if (!fields.has(field)) return mistyped(node, `no field '${field}' on ${type.name}`)
        return fields.get(field)
      }
      case 'optional':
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
    const args = rawArgs.map(a => walk(a, scope))
    const out = { ...node, type: 'Call', name, args: args.map(a => a.node) }
    delete out.receiver
    delete out.method
    const types = args.map(a => a.type)

    if (variadic && !custom) return { node: out, type: variadicNumeric(node, name, types) }

    if (!custom && !builtin) {
      if (typed) fail(node, `unknown function '${name}'`)
      return { node: out, type: DYN }
    }
    const r = resolve(custom, builtin, types)
    if (r && r.ambiguous) {
      fail(node, `ambiguous call of '${name}(${describeArgs(types)})': convert the arguments of dyn to pick an overload`)
    }
    if (!r && !takesArity(custom, builtin, types.length)) fail(node, `no overload of '${name}' takes ${types.length} argument${types.length === 1 ? '' : 's'}`)
    if (!r) return { node: out, type: mistyped(node, `no matching overload for '${name}(${describeArgs(types)})'`) }
    if (r.id !== undefined) out.overloadId = r.id
    // a uint result of a bit function, or a uint whose type() is asked, is marked one as evaluation goes
    if (r.id === undefined && (UINT_RESULTS.has(name) ? r.type.kind === 'uint' : name === 'type' && types[0].kind === 'uint')) {
      out.asUint = true
    }
    return { node: out, type: r.type }
  }

  function variadicNumeric(node, name, types) {
    if (types.length === 0) return mistyped(node, `${name}() takes at least one argument`)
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

    // a qualified function: math.abs(x), strings.quote(s), optional.of(v) or a custom fin.clamp(...)
    const qualified = qualifiedName(receiver)
    if (qualified !== null && !isValue(scope, rootName(receiver))) {
      const name = `${qualified}.${method}`
      if (customFunctions.has(name) || LIBRARY.functions.has(name) || VARIADIC_NUMERIC.has(name)) {
        return walkFunction(node, name, args, scope)
      }
    }

    const recv = walk(receiver, scope)
    const walkedArgs = args.map(a => walk(a, scope))
    const out = { ...node, receiver: recv.node, args: walkedArgs.map(a => a.node) }
    const custom = customMethods.get(method)
    const builtin = builtinMethod(method)
    if (!custom && LIBRARY.methods.has(method)) requireAvailable(node, method)
    const types = [recv.type, ...walkedArgs.map(a => a.type)]
    if (!custom && !builtin) {
      if (typed) fail(node, `unknown method '${method}'`)
      return { node: out, type: DYN }
    }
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
    if (r.id !== undefined) out.overloadId = r.id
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
    if (t.kind === 'object') {
      fieldType(arg, t, arg.field)
    } else if (t.kind !== 'map' && t.kind !== 'dyn') {
      mistyped(arg, `has() takes a field of a map or an object, got ${format(t)}`)
    }
    return { node: at({ type: 'HasMacro', expr: { ...arg, object: object.node } }, node), type: BOOL }
  }

  function walkBind(node, scope) {
    const [nameNode, initNode, bodyNode] = node.args
    const init = walk(initNode, scope)
    const body = walk(bodyNode, bind(scope, new Map([[nameNode.name, init.type]])))
    return { node: expandBind(nameNode.name, init.node, body.node, node), type: body.type }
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
    const arity = method === 'map' ? [2, 3] : [2]
    if (!arity.includes(args.length)) {
      fail(node, `macro '${method}' takes ${method === 'map' ? '2 or 3' : '2'} arguments, got ${args.length}`)
    }
    if (args[0].type !== 'Ident') fail(args[0], `the first argument of macro '${method}' must be the name of a loop variable`)
    const iterVar = args[0].name
    if (RESERVED.has(iterVar)) fail(args[0], `'${iterVar}' is a reserved word and cannot be used as an identifier`)
    const range = walk(receiver, scope)
    let elem
    switch (range.type.kind) {
      case 'list': elem = range.type.elem; break
      case 'map':  elem = range.type.key; break
      case 'dyn':  elem = DYN; break
      default:     elem = mistyped(receiver, `cannot iterate over ${format(range.type)}`)
    }
    const inner = bind(scope, new Map([[iterVar, elem]]))
    const predicate = (expr) => {
      const r = walk(expr, inner)
      if (!isAssignable(BOOL, r.type, new Map())) mistyped(expr, `the condition of '${method}' must be bool, got ${format(r.type)}`)
      return r
    }

    switch (method) {
      case 'all':        { const p = predicate(args[1]); return { node: expandAll(range.node, iterVar, p.node, node), type: BOOL } }
      case 'exists':     { const p = predicate(args[1]); return { node: expandExists(range.node, iterVar, p.node, node), type: BOOL } }
      case 'exists_one': { const p = predicate(args[1]); return { node: expandExistsOne(range.node, iterVar, p.node, node), type: BOOL } }
      case 'filter':     { const p = predicate(args[1]); return { node: expandFilter(range.node, iterVar, p.node, node), type: list(elem) } }
      case 'map': {
        const p = args.length === 3 ? predicate(args[1]) : null
        const f = walk(args[args.length - 1], inner)
        return { node: expandMap(range.node, iterVar, p && p.node, f.node, node), type: list(f.type) }
      }
    }
    throw new CheckError(`unknown macro '${method}'`)
  }

  const result = walk(ast, null)
  return { ast: result.node, type: result.type }
}
