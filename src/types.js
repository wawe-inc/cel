// CEL type model for the checker.
//
// A type is a frozen plain object with a `kind`. Composite kinds carry their parts: list (elem),
// map (key, value), optional (of), object (name: a type registered on the environment) and
// param (name: a type parameter of a signature, such as A in `list<A>.size(): int`).
//
// Type strings name them as users write them: `int`, `list<string>`, `map<string, double>`,
// `optional<int>`, `Order`. `list`, `map` and `optional` alone hold `dyn`.

// A type string or a signature that does not parse; the environment reports it as its own error.
export class TypeParseError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'TypeParseError'
  }
}

function prim(kind) { return Object.freeze({ kind }) }

export const DYN       = prim('dyn')
export const NULL      = prim('null_type')
export const BOOL      = prim('bool')
export const INT       = prim('int')
export const UINT      = prim('uint')
export const DOUBLE    = prim('double')
export const STRING    = prim('string')
export const BYTES     = prim('bytes')
export const TIMESTAMP = prim('timestamp')
export const DURATION  = prim('duration')
export const DECIMAL   = prim('decimal')
export const TYPE      = prim('type')

export function list(elem)       { return Object.freeze({ kind: 'list', elem }) }
export function map(key, value)  { return Object.freeze({ kind: 'map', key, value }) }
export function optional(of)     { return Object.freeze({ kind: 'optional', of }) }
export function object(name)     { return Object.freeze({ kind: 'object', name }) }
/** `t` that may be null as well, `decimal?`: null compares with it, as with cel-go's wrapper types */
export function nullable(t)      { return t.nullable === true ? t : Object.freeze({ ...t, nullable: true }) }
export function param(name)      { return Object.freeze({ kind: 'param', name }) }

const PRIMITIVES = new Map([
  ['dyn', DYN], ['any', DYN],
  ['null_type', NULL], ['null', NULL],
  ['bool', BOOL], ['int', INT], ['uint', UINT], ['double', DOUBLE],
  ['string', STRING], ['bytes', BYTES],
  ['timestamp', TIMESTAMP], ['google.protobuf.Timestamp', TIMESTAMP],
  ['duration', DURATION], ['google.protobuf.Duration', DURATION],
  ['decimal', DECIMAL],
  ['type', TYPE],
])

const GENERICS = { list: 1, map: 2, optional: 1 }

/** Names a type of its own, which a registered object type may not take. */
export function isReservedTypeName(name) {
  return PRIMITIVES.has(name) || Object.hasOwn(GENERICS, name)
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const TYPE_TOKEN = /\s*(?:([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|([<>,?]))/y

/**
 * Parse a type string. A name no type of its own is an object type, or with `params`, a single
 * capital letter is a type parameter. Throws TypeParseError on a string that is no type.
 *
 * @param {string} src
 * @param {{ params?: boolean }} [options]
 */
export function parseType(src, options = {}) {
  const { type, end } = parseTypeAt(src, 0, options)
  if (src.slice(end).trim() !== '') throw new TypeParseError(`unexpected '${src.slice(end).trim()}' in type '${src}'`)
  return type
}

/**
 * Parse a type at `pos` of `src`, returning it and where it ends, for parsers of strings that hold types.
 * @returns {{ type: object, end: number }}
 */
export function parseTypeAt(src, pos, options = {}) {
  let at = pos
  // tokens are read lazily: the type ends where its brackets close
  function next() {
    TYPE_TOKEN.lastIndex = at
    const m = TYPE_TOKEN.exec(src)
    if (!m) return null
    at = TYPE_TOKEN.lastIndex
    return m[1] !== undefined ? { name: m[1] } : { sign: m[2] }
  }
  function peekSign(sign) {
    TYPE_TOKEN.lastIndex = at
    const m = TYPE_TOKEN.exec(src)
    return m !== null && m[2] === sign
  }
  function one() {
    const tok = next()
    if (!tok || tok.name === undefined) throw new TypeParseError(`expected a type in '${src}'`)
    const name = tok.name
    let args = []
    if (peekSign('<')) {
      next()
      args.push(maybe())
      while (peekSign(',')) { next(); args.push(maybe()) }
      const close = next()
      if (!close || close.sign !== '>') throw new TypeParseError(`expected '>' in type '${src}'`)
    }
    if (Object.hasOwn(GENERICS, name)) {
      if (args.length === 0) args = Array(GENERICS[name]).fill(DYN)
      if (args.length !== GENERICS[name]) {
        throw new TypeParseError(`${name} takes ${GENERICS[name]} type argument(s) in '${src}'`)
      }
      if (name === 'list') return list(args[0])
      if (name === 'map') return map(args[0], args[1])
      return optional(args[0])
    }
    if (args.length > 0) throw new TypeParseError(`${name} takes no type arguments in '${src}'`)
    if (PRIMITIVES.has(name)) return PRIMITIVES.get(name)
    if (options.params && /^[A-Z]$/.test(name)) return param(name)
    return object(name)
  }
  // `T?`, a type that may be null as well
  function maybe() {
    const type = one()
    if (!peekSign('?')) return type
    next()
    return nullable(type)
  }
  const type = maybe()
  return { type, end: at }
}

// ---------------------------------------------------------------------------
// Formatting and comparison
// ---------------------------------------------------------------------------

export function format(t) {
  const written = formatBare(t)
  return t.nullable === true ? `${written}?` : written
}

function formatBare(t) {
  switch (t.kind) {
    case 'list':     return `list<${format(t.elem)}>`
    case 'map':      return `map<${format(t.key)}, ${format(t.value)}>`
    case 'optional': return `optional<${format(t.of)}>`
    case 'object':
    case 'param':    return t.name
    default:         return t.enum !== undefined ? t.enum.name : t.kind
  }
}

/** A string of an enum: the values it may hold, which the checker holds a literal compared with it to. */
export function enumType(name, values) {
  return { kind: 'string', enum: { name, values: new Set(values) } }
}

/** `t` with each object type named in `enums` (name → enum type) made that enum. */
export function resolveEnums(t, enums) {
  switch (t.kind) {
    case 'list':     return list(resolveEnums(t.elem, enums))
    case 'map':      return map(resolveEnums(t.key, enums), resolveEnums(t.value, enums))
    case 'optional': return optional(resolveEnums(t.of, enums))
    case 'object': {
      const named = enums.get(t.name)
      return named === undefined ? t : t.nullable === true ? nullable(named) : named
    }
    default:         return t
  }
}

export function equals(a, b) {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'list':     return equals(a.elem, b.elem)
    case 'map':      return equals(a.key, b.key) && equals(a.value, b.value)
    case 'optional': return equals(a.of, b.of)
    case 'object':
    case 'param':    return a.name === b.name
    case 'string':   return a.enum?.name === b.enum?.name
    default:         return true
  }
}

export function isNumeric(t) {
  return t.kind === 'int' || t.kind === 'uint' || t.kind === 'double' || t.kind === 'decimal'
}

/** Whether null may stand for a value of `t`: an object's or dyn's, not an optional's, which null is no value of. */
export function isNullable(t) {
  return t.nullable === true || t.kind === 'null_type' || t.kind === 'object' || t.kind === 'dyn'
}

/** Every object type `t` refers to, however deep. */
export function objectNames(t, out = new Set()) {
  switch (t.kind) {
    case 'list':     objectNames(t.elem, out); break
    case 'map':      objectNames(t.key, out); objectNames(t.value, out); break
    case 'optional': objectNames(t.of, out); break
    case 'object':   out.add(t.name); break
  }
  return out
}

// ---------------------------------------------------------------------------
// Assignability and unification
// ---------------------------------------------------------------------------

/**
 * Whether a value of type `from` may stand where `to` is expected, binding the type parameters of `to`
 * in `bindings` as it goes. A parameter bound already widens to a type both fit, so `A, A` takes
 * `null_type, Order` as Order. `dyn` fits anything either way.
 *
 * @param {object} to
 * @param {object} from
 * @param {Map<string, object>} bindings
 */
export function isAssignable(to, from, bindings) {
  if (to.kind === 'param') {
    const bound = bindings.get(to.name)
    if (bound === undefined) {
      bindings.set(to.name, from)
      return true
    }
    // a parameter takes what fits both: list<int> and list<dyn> make it list<dyn>, or its result would claim int
    const wider = widen(bound, from)
    if (wider === null) return false
    bindings.set(to.name, wider)
    return true
  }
  if (to.kind === 'dyn' || from.kind === 'dyn') {
    bindDyn(to, bindings)
    return true
  }
  if (from.kind === 'null_type') return isNullable(to)
  if (to.kind !== from.kind) return false
  switch (to.kind) {
    case 'list':     return isAssignable(to.elem, from.elem, bindings)
    case 'map':      return isAssignable(to.key, from.key, bindings) && isAssignable(to.value, from.value, bindings)
    case 'optional': return isAssignable(to.of, from.of, bindings)
    case 'object':   return to.name === from.name
    default:         return true
  }
}

/** The least type both `a` and `b` fit, part by part, `dyn` where a part is; null where they do not fit one another. */
export function widen(a, b) {
  if (a.kind === 'dyn' || b.kind === 'dyn') return DYN
  // what one of them may be null, both together may be
  if ((a.nullable === true) !== (b.nullable === true) && a.kind !== 'null_type' && b.kind !== 'null_type') {
    const wider = widen({ ...a, nullable: false }, { ...b, nullable: false })
    return wider === null ? null : nullable(wider)
  }
  if (a.kind === 'null_type' && isNullable(b)) return b
  if (b.kind === 'null_type' && isNullable(a)) return a
  if (a.kind !== b.kind) return null
  switch (a.kind) {
    case 'list': {
      const elem = widen(a.elem, b.elem)
      return elem === null ? null : list(elem)
    }
    case 'map': {
      const key = widen(a.key, b.key)
      const value = widen(a.value, b.value)
      return key === null || value === null ? null : map(key, value)
    }
    case 'optional': {
      const of = widen(a.of, b.of)
      return of === null ? null : optional(of)
    }
    case 'object':
    case 'param':
      return a.name === b.name ? a : null
    // values of two enums, or of one and any string, are strings
    case 'string':
      return a.enum === b.enum ? a : STRING
    default:
      return a
  }
}

// a dyn argument may hold anything where a parameter stands, whatever it was bound to before
function bindDyn(t, bindings) {
  switch (t.kind) {
    case 'param':    bindings.set(t.name, DYN); break
    case 'list':     bindDyn(t.elem, bindings); break
    case 'map':      bindDyn(t.key, bindings); bindDyn(t.value, bindings); break
    case 'optional': bindDyn(t.of, bindings); break
  }
}

/** `t` with its type parameters replaced by their bindings, `dyn` where unbound. */
export function substitute(t, bindings) {
  switch (t.kind) {
    case 'param':    return bindings.get(t.name) ?? DYN
    case 'list':     return list(substitute(t.elem, bindings))
    case 'map':      return map(substitute(t.key, bindings), substitute(t.value, bindings))
    case 'optional': return optional(substitute(t.of, bindings))
    default:         return t
  }
}

/** The type of the elements of a list or map literal holding both `a` and `b`: `dyn` where they differ. */
export function join(a, b) {
  if (equals(a, b)) return a.nullable === true || b.nullable !== true ? a : b
  if (a.kind === 'string' && b.kind === 'string') return STRING
  if (a.kind === 'null_type' && isNullable(b)) return b
  if (b.kind === 'null_type' && isNullable(a)) return a
  return DYN
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

/**
 * Parse a function signature: `name(params): result`, or `receiver.name(params): result` for a method.
 * The name may be qualified, as `math.abs`: what stands before the last dot is a receiver only where it is
 * a type. Type parameters are single capital letters.
 *
 * @param {string} src
 * @param {(name: string) => boolean} [isTypeName] - whether a bare name is a registered object type
 * @param {boolean} [operator] - the name is an operator's, as `_+_`, and takes no receiver
 * @returns {{ name: string, receiver: object | null, params: object[], result: object }}
 */
export function parseSignature(src, isTypeName = () => false, operator = false) {
  const open = src.indexOf('(')
  if (open < 0) throw new TypeParseError(`expected '(' in signature '${src}'`)
  const head = src.slice(0, open).trim()
  let receiver = null
  let name = head
  // a receiver may itself hold dots or brackets: try every split from the right
  for (let i = operator ? 0 : head.length - 1; i > 0; i--) {
    if (head[i] !== '.') continue
    const left = head.slice(0, i)
    // a generic written bare is a namespace, as optional in `optional.of(A)`
    if (Object.hasOwn(GENERICS, left)) continue
    let type = null
    try { type = parseType(left, { params: true }) } catch { continue }
    if (type.kind === 'object' && !isTypeName(type.name)) continue
    receiver = type
    name = head.slice(i + 1)
    break
  }
  if (!operator && !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(name)) {
    throw new TypeParseError(`bad function name '${name}' in signature '${src}'`)
  }
  const params = []
  let pos = open + 1
  const rest = () => src.slice(pos).trimStart()
  if (rest().startsWith(')')) {
    pos = src.indexOf(')', pos) + 1
  } else {
    for (;;) {
      const { type, end } = parseTypeAt(src, pos, { params: true })
      params.push(type)
      pos = end
      const r = rest()
      if (r.startsWith(',')) { pos = src.indexOf(',', pos) + 1; continue }
      if (r.startsWith(')')) { pos = src.indexOf(')', pos) + 1; break }
      throw new TypeParseError(`expected ',' or ')' in signature '${src}'`)
    }
  }
  const tail = rest()
  if (!tail.startsWith(':')) throw new TypeParseError(`expected ': result' in signature '${src}'`)
  pos = src.indexOf(':', pos) + 1
  const { type: result, end } = parseTypeAt(src, pos, { params: true })
  if (src.slice(end).trim() !== '') throw new TypeParseError(`unexpected '${src.slice(end).trim()}' in signature '${src}'`)
  return { name, receiver, params, result }
}

// ---------------------------------------------------------------------------
// Runtime values
// ---------------------------------------------------------------------------

/** Whether a runtime value is one of type `t`; a type parameter and `dyn` take anything. */
export function valueMatches(t, v) {
  switch (t.kind) {
    case 'dyn': case 'param': return true
    case 'null_type': return v === null
    case 'bool':      return typeof v === 'boolean'
    case 'int':
    case 'uint':      return typeof v === 'bigint'
    case 'double':    return typeof v === 'number'
    case 'string':    return typeof v === 'string'
    case 'bytes':     return v instanceof Uint8Array
    case 'list':      return Array.isArray(v)
    case 'timestamp': return v !== null && typeof v === 'object' && v.__celTimestamp === true
    case 'duration':  return v !== null && typeof v === 'object' && v.__celDuration === true
    case 'decimal':   return typeof v === 'string'
    case 'optional':  return v !== null && typeof v === 'object' && v.__celOptional === true
    case 'map':
    case 'object':    return v instanceof Map || (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array))
    case 'type':      return typeof v === 'string'
    default:          return false
  }
}
