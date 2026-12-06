// What a checked expression reads: the variables it names, the paths into them it reads whole, the lists and maps
// whose elements it reads which there are, the functions it calls, and the string literals it compares with a path
// or looks a path up by. A host that knows what changed since an expression last ran can skip it where nothing it
// reads changed.
//
// A path is a variable and the steps into it: `.field` (a field, or a map's key written as one), `[0]` or `["key"]`
// (an index or a key the expression writes), and `[]` (any element of a list or value of a map). A path in `paths`
// is read whole, everything under it; one in `elements` is a list or a map of which a loop, size() or `in` reads
// which elements or keys there are. Both over-approximate: an expression reads nothing outside them.

import { compilePattern, MAX_PROGRAM, RegexError } from './regex.js'

const NAVIGATING = new Set(['Select', 'OptSelect', 'Index', 'OptIndex'])
const IDENT_LIKE = /^[A-Za-z_][A-Za-z0-9_]*$/
const TIME_ZONED = new Set(['getFullYear', 'getMonth', 'getDate', 'getDayOfMonth', 'getDayOfWeek', 'getDayOfYear', 'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds'])
const FIXED_OFFSET = /^[+-]?\d+:\d+$/

/**
 * @param {object} ast - a checked AST whose nodes carry their types (`ctype`)
 * @param {Map<string, unknown>} constants - the environment's constants, which name no variable
 * @returns {{ variables: string[], paths: string[], elements: string[], functions: string[],
 *   literals: Array<{ value: string, path: string, line?: number, col?: number }> }}
 */
export function analyze(ast, constants) {
  const variables = new Set()
  const paths = new Set()
  const elements = new Set()
  const functions = new Set()
  const literals = []

  const read = (path) => { if (path !== null) paths.add(path) }
  const literal = (node, path) => {
    if (node.type === 'StringLit' && path !== null) literals.push({ value: node.value, path, line: node.line, col: node.col })
  }

  // the path of the value `node` gives, where it is one into a variable; its parts read as they are taken
  function walk(node, scope) {
    switch (node.type) {
      case 'Ident': {
        if (scope.has(node.name)) return scope.get(node.name)
        if (constants.has(node.name)) return null
        variables.add(node.name)
        return node.name
      }
      case 'Select':
      case 'OptSelect': {
        const p = walk(node.object, scope)
        return p === null ? null : `${p}.${node.field}`
      }
      case 'Index':
      case 'OptIndex': {
        const p = walk(node.object, scope)
        const index = node.index
        literal(index, p)
        if (index.type === 'StringLit') return p === null ? null : IDENT_LIKE.test(index.value) ? `${p}.${index.value}` : `${p}[${JSON.stringify(index.value)}]`
        if (index.type === 'IntLit' || index.type === 'UintLit') return p === null ? null : `${p}[${index.value}]`
        read(walk(index, scope))
        return p === null ? null : `${p}[]`
      }
      case 'HasMacro': {
        const p = walk(node.expr.object, scope)
        if (p !== null) read(`${p}.${node.expr.field}`)
        return null
      }
      case 'Comprehension': {
        const inner = new Map(scope)
        // cel.bind: a loop over nothing, whose accumulator is the value bound, a path where that is one
        if (node.iterRange.type === 'List' && node.iterRange.elements.length === 0) {
          inner.set(node.accuVar, walk(node.accuInit, scope))
          return walk(node.result, inner)
        }
        const range = walk(node.iterRange, scope)
        if (range !== null) elements.add(range)
        read(walk(node.accuInit, scope))
        inner.set(node.accuVar, null)
        const element = range === null ? null : `${range}[]`
        if (node.iterVar2 !== undefined) {
          inner.set(node.iterVar, null)
          inner.set(node.iterVar2, element)
        } else {
          inner.set(node.iterVar, element)
        }
        read(walk(node.loopCondition, inner))
        read(walk(node.loopStep, inner))
        return walk(node.result, inner)
      }
      case 'Call':
      case 'RCall': {
        const name = node.type === 'Call' ? node.name : node.method
        if (!name.startsWith('@')) functions.add(name)
        const parts = node.type === 'RCall' ? [node.receiver, ...node.args] : node.args
        // size() of a list or a map reads which elements there are, not what they hold; of a string, the string
        if (name === 'size' && parts.length === 1) {
          const p = walk(parts[0], scope)
          if (p !== null && ['list', 'map'].includes(parts[0].ctype?.kind)) elements.add(p)
          else read(p)
          return null
        }
        for (const part of parts) read(walk(part, scope))
        return null
      }
      case 'Binary': {
        const left = walk(node.left, scope)
        const right = walk(node.right, scope)
        if (node.op === '==' || node.op === '!=') {
          literal(node.left, right)
          literal(node.right, left)
        } else if (node.op === 'in') {
          literal(node.left, right)
          if (node.right.type === 'List') for (const e of node.right.elements) literal(e, left)
          // `in` reads which elements or keys there are, and a list's elements whole
          read(left)
          if (right !== null) { elements.add(right); read(`${right}[]`) }
          return null
        }
        read(left)
        read(right)
        return null
      }
      default: {
        for (const child of children(node)) read(walk(child, scope))
        return null
      }
    }
  }

  read(walk(ast, new Map()))
  return {
    variables: [...variables].sort(),
    paths: [...paths].sort(),
    elements: [...elements].sort(),
    functions: [...functions].sort(),
    literals,
  }
}

// the sub-expressions of a node no case above takes apart
function children(node) {
  switch (node.type) {
    case 'Unary': return [node.operand]
    case 'Ternary': return [node.cond, node.then, node.else]
    case 'List': return node.elements
    case 'Map': return node.entries.flatMap(e => [e.key, e.value])
    case 'OptElement': return [node.expr]
    // the accumulating steps of map, filter and transformMap
    case 'Append': return [node.elem]
    case 'Insert': return [node.key, node.value]
    case 'InsertAll': return [node.entries]
    case 'AccumDone': return [node.expr]
    default: return NAVIGATING.has(node.type) ? [node.object] : []
  }
}

/**
 * What evaluating a checked expression may cost at most, in the units of `limits.maxCost`, given the sizes of the
 * lists, maps and strings it reads by their paths, as analyze() writes them (`orders`, `orders[].lines`). The tree's
 * nodes carry their types (`ctype`). A loop is charged as the VM charges it: each pass, and the one that ends it, the
 * instructions of its body, which `loopBodies` gives, and its accumulation; an operation that reads or builds a value
 * whole is charged what the value holds however deep, and a built-in what it charges as it works. A list or map of
 * no known size, which a loop runs over or an operation reads whole, makes the cost unbounded, its path listed; a
 * string of no known size, a custom function's among them, counts as `stringSize` characters, and a value of an enum
 * as its longest value.
 *
 * @param {object} ast - a checked AST whose nodes carry their types
 * @param {Map<string, unknown>} constants
 * @param {Map<string, Map<string, object>>} objects - each object type's fields and their types
 * @param {Map<object, number>} loopBodies - each loop's node to its body's instructions, as the compiler gave them
 * @param {Record<string, number>} sizes - path → the most elements, entries or characters the value there has
 * @param {number} stringSize
 * @param {number} [limit] - the cost past which where it lies is sought
 * @returns {{ max: number, unbounded: string[], line: number, col: number, subject?: string }} - and where the cost
 *   lies: past the limit, the smallest part whose cost alone passes it; unbounded, the innermost loop whose walk first
 *   met what has no size, the subject
 */
export function estimate(ast, constants, objects, loopBodies, sizes, stringSize, limit = Infinity) {
  const unbounded = new Set()
  // the sizes the walk finds of what no path leads to: the elements of a list a loop built
  const derived = new Map()
  const hint = (path) => {
    if (path === null) return undefined
    if (Object.hasOwn(sizes, path)) return sizes[path]
    if (derived.has(path)) return derived.get(path)
    const anyIndex = path.replace(/\[(\d+|"(?:[^"\\]|\\.)*")\]/g, '[]')
    return Object.hasOwn(sizes, anyIndex) ? sizes[anyIndex] : undefined
  }
  const unknown = (what) => { unbounded.add(what); return Infinity }
  // where the cost lies: what each node costs, and the innermost loop whose walk first found it unbounded, with what
  const costs = new Map()
  let unboundedAt = null
  let unboundedFirst
  // a type value is its name: a built-in's, google.protobuf.Timestamp the longest, or a declared object's
  const typeName = Math.max(25, ...[...objects.keys()].map(name => name.length))
  // the type a walked value has: dyn() keeps its argument's
  const typeOf = (out) => out.typed ?? out.node.ctype

  // a timestamp's getter in a named zone reads through a formatter, which the VM builds once a zone (4,096) while it
  // keeps no more than 64: a zone the expression writes is built once, unless it writes more zones than are kept
  const zones = new Set()
  const zoneOf = (node) => node.type === 'RCall' && TIME_ZONED.has(node.method) && node.args.length === 1 &&
    node.receiver.ctype?.kind === 'timestamp' ? node.args[0] : null
  ;(function scan(v) {
    if (v === null || typeof v !== 'object' || typeof v.kind === 'string') return
    if (Array.isArray(v)) { for (const x of v) scan(x); return }
    const zone = typeof v.type === 'string' ? zoneOf(v) : null
    if (zone?.type === 'StringLit' && !FIXED_OFFSET.test(zone.value)) zones.add(zone.value)
    for (const x of Object.values(v)) scan(x)
  })(ast)
  const builtOnce = zones.size <= 64

  // what a value of `type` at `path` holds however deep: its elements and entries and its strings' characters, or,
  // `text`, the characters writing it takes. `size` is its own size where known without a hint, `each` its
  // elements' path where it was built of them, `seen` the object types it lies within.
  // A string of no given size counts as stringSize characters, an enum's as its longest value
  const textSize = (type) => type?.enum === undefined ? stringSize : Math.max(0, ...[...type.enum.values].map(v => v.length))
  // reduce's accumulators, and the paths within them, whose strings may grow with each pass: of no size to count
  const growing = new Set()
  const grows = (path) => path !== null && path !== undefined && [...growing].some(g => path === g || path.startsWith(`${g}.`) || path.startsWith(`${g}[`))
  const textOf = (type, path) => grows(path) ? unknown(path) : textSize(type)
  // where no path leads to the elements of a list, one standing for them: those of a list a loop built as large as
  // what its step appended, those of a literal as its largest
  const elementOf = (list, node) => {
    if (list.each !== undefined) return list.each
    const sized = list.elem !== undefined ? [list.elem] : list.items
    if (sized === undefined) return null
    const path = `the element of the list at ${node.line ?? 1}:${node.col ?? 1}`
    derived.set(path, Math.max(0, ...sized.map(e => deepOf(e, false))))
    return path
  }
  function deep(type, path, size, each, text, seen = new Set()) {
    switch (type?.kind) {
      case 'list':
      case 'map': {
        const n = hint(path) ?? size
        if (n === undefined) return unknown(path ?? `a ${type.kind} read whole`)
        const inner = each ?? (path === null ? null : `${path}[]`)
        const element = type.kind === 'list'
          ? deep(type.elem, inner, undefined, null, text, seen)
          : deep(type.key, null, undefined, null, text, seen) + deep(type.value, inner, undefined, null, text, seen)
        return n * (1 + element + (text ? 4 : 0))
      }
      case 'string':
      case 'bytes': return (hint(path) ?? size ?? textOf(type, path)) + (text ? 2 : 0)
      case 'type': return typeName + (text ? 2 : 0)
      // a value of the host declared dyn is as large as its size says, and unbounded without one
      // and holds, for all it says, a list or map of elements and entries as large as the size given for its `[]`, and
      // a string's length where none is
      case 'dyn': {
        if (path === null) return size ?? 0
        const n = hint(path) ?? unknown(path)
        const inner = hint(`${path}[]`) !== undefined ? deep(type, `${path}[]`, undefined, null, text, seen) : stringSize
        return n * (1 + 2 * inner)
      }
      case 'optional': return deep(type.of, path, size, each, text, seen) + (text ? 16 : 0)
      case 'object': {
        const fields = objects.get(type.name)
        if (fields === undefined) return text ? stringSize : 1
        if (seen.has(type.name)) return unknown(`a ${type.name} within a ${type.name}`)
        const within = new Set(seen).add(type.name)
        let total = 0
        for (const [field, t] of fields) total += 1 + deep(t, path === null ? null : `${path}.${field}`, undefined, null, text, within) + (text ? field.length + 2 : 0)
        return total
      }
      default: return text ? 40 : 0
    }
  }
  // what a walked value holds however deep: a literal list by its elements, a list a loop built by the element its
  // step appends, a list of split strings by the string split
  function deepOf(out, text) {
    if (out.items !== undefined) return sum(out.items.map(item => 1 + deepOf(item, text) + (text ? 2 : 0)))
    if (out.split !== undefined) return (out.split + 1) * (1 + (text ? 6 : 0)) + out.split
    if (out.elem !== undefined) {
      const n = hint(out.path) ?? out.size
      return n === undefined ? unknown(out.path ?? 'a list read whole') : n * (1 + deepOf(out.elem, text) + (text ? 4 : 0))
    }
    return deep(typeOf(out), out.path, out.size, out.each, text)
  }

  // the length a call is charged for a value it takes or gives: a list's, a map's, a string's, an object's fields
  function top(p) {
    const type = typeOf(p)
    const known = p.items?.length ?? hint(p.path) ?? p.size
    switch (type?.kind) {
      case 'list': case 'map': return known ?? unknown(p.path ?? `the ${type.kind} at ${p.node.line ?? 1}:${p.node.col ?? 1}`)
      case 'string': case 'bytes': return known ?? textOf(type, p.path)
      case 'type': return typeName
      case 'object': return objects.get(type.name)?.size ?? 0
      case 'dyn': return deepOf(p, false)
      default: return known ?? 0
    }
  }

  // the strings a list of the host holds where a decimal, a timestamp or a duration is declared, which reading it
  // as its type is charged
  function hostStrings(type, path) {
    switch (type.kind) {
      case 'list': return (hint(path) ?? 0) * hostStrings(type.elem, path === null ? null : `${path}[]`)
      case 'optional': return hostStrings(type.of, path)
      case 'decimal': case 'timestamp': case 'duration': return hint(path) ?? stringSize
      default: return 0
    }
  }

  // a value of the host read as its declared type: a string by its length, a list whole as deep as it goes
  const converted = (type, path) => type.kind === 'list' ? deep(type, path, undefined, null, false) + hostStrings(type, path) : hint(path) ?? stringSize
  const adapting = (node, path) => node.adapt === undefined ? 0 : converted(node.adapt, path)

  // the path a node's value is at, where it is one, as walk() finds it, without charging anything
  function pathOf(node, scope) {
    switch (node.type) {
      case 'Ident': return scope.has(node.name) ? scope.get(node.name) : constants.has(node.name) ? null : node.name
      case 'Select':
      case 'OptSelect': { const p = pathOf(node.object, scope); return p === null ? null : `${p}.${node.field}` }
      default: return null
    }
  }

  // { node, path, cost, size, each, items }: the path the node's value is at, what evaluating it costs beyond the
  // straight-line instructions a loop's body is charged for, the most its value holds where known without hints, its
  // elements' path where it was built of them, and a literal list's elements
  function walk(node, scope) {
    const out = walkNode(node, scope)
    out.node = node
    out.cost += adapting(node, out.path)
    costs.set(node, Math.max(costs.get(node) ?? 0, out.cost))
    return out
  }

  function walkNode(node, scope) {
    switch (node.type) {
      case 'StringLit':
      case 'BytesLit': return { path: null, cost: 0, size: node.value.length }
      case 'Ident': return { path: pathOf(node, scope), cost: 0, size: undefined }
      case 'Select':
      case 'OptSelect': {
        const object = walk(node.object, scope)
        return { path: object.path === null ? null : `${object.path}.${node.field}`, cost: object.cost, size: undefined }
      }
      case 'Index':
      case 'OptIndex': {
        const object = walk(node.object, scope)
        const index = walk(node.index, scope)
        const step = node.index.type === 'StringLit' ? (IDENT_LIKE.test(node.index.value) ? `.${node.index.value}` : `[${JSON.stringify(node.index.value)}]`)
          : node.index.type === 'IntLit' || node.index.type === 'UintLit' ? `[${node.index.value}]` : '[]'
        // an index by a string key, or into a string, is charged the length of what it indexes and of the key
        const keyed = ['string', 'dyn'].includes(node.object.ctype?.kind) || ['string', 'bytes', 'dyn'].includes(node.index.ctype?.kind)
        const read = keyed ? top(object) : 0
        const key = keyed ? deepOf(index, false) : 0
        const path = object.path === null ? elementOf(object, node) : `${object.path}${step}`
        return { path, cost: object.cost + index.cost + read + key, size: undefined }
      }
      case 'List': {
        const items = node.elements.map(e => walk(e.type === 'OptElement' ? e.expr : e, scope))
        return { path: null, cost: sum(items.map(p => p.cost)), size: node.elements.length, items }
      }
      case 'Map': {
        const parts = node.entries.flatMap(e => [walk(e.key, scope), walk(e.value, scope)])
        return { path: null, cost: sum(parts.map(p => p.cost)), size: node.entries.length }
      }
      case 'Comprehension': {
        const inner = new Map(scope)
        if (node.iterRange.type === 'List' && node.iterRange.elements.length === 0) {
          const init = walk(node.accuInit, scope)
          inner.set(node.accuVar, init.path)
          const result = walk(node.result, inner)
          return { path: result.path, cost: init.cost + result.cost, size: result.size, each: result.each }
        }
        const before = unbounded.size
        const range = walk(node.iterRange, scope)
        const n = range.items !== undefined ? range.items.length : hint(range.path) ?? range.size ?? unknown(range.path ?? `the list at ${node.line ?? 1}:${node.col ?? 1}`)
        const init = walk(node.accuInit, scope)
        // reduce's accumulator, which an expression names, may grow with each pass: read whole, it has no size
        const named = node.accuVar.startsWith('@') ? null : `the accumulator ${node.accuVar} of reduce at ${node.line ?? 1}:${node.col ?? 1}`
        if (named !== null) growing.add(named)
        inner.set(node.accuVar, named)
        // one variable over a map takes its keys, which no path leads to; a list a loop built has elements as large as
        // the value its step appended
        const keys = node.iterVar2 === undefined && node.iterRange.ctype?.kind === 'map'
        const element = keys ? null : range.path === null ? elementOf(range, node.iterRange) : `${range.path}[]`
        if (node.iterVar2 !== undefined) { inner.set(node.iterVar, null); inner.set(node.iterVar2, element) } else inner.set(node.iterVar, element)
        // a read of reduce's accumulator that is not down to a value of a fixed size may grow with each pass
        if (named !== null && readsWhole(node.loopStep, node.accuVar)) unknown(named)
        const condition = walk(node.loopCondition, inner)
        const step = walk(node.loopStep, inner)
        const result = walk(node.result, inner)
        const body = loopBodies.get(node) ?? 0
        const accumulates = node.accuInit.type === 'AccumList' || node.accuInit.type === 'AccumMap'
        // a map's value of a declared type is read as it each pass
        const converting = node.adaptValue === undefined ? 0 : converted(node.adaptValue, element)
        // every pass and the one that ends the loop are charged the body; a map lists its keys, and its values for two
        // variables, as the loop begins
        const listed = node.iterRange.ctype?.kind === 'list' ? 0 : (node.iterVar2 !== undefined ? 2 : 1) * n
        const loop = (n + 1) * (1 + body) + n * (condition.cost + step.cost + converting + (accumulates ? 1 : 0)) + listed
        // a list map builds holds what its step appends: its elements are at that path
        // a list map builds holds what its step appends: its elements are at that path, or are as large as that value
        const appended = accumulates ? appendedOf(node.loopStep) : null
        const each = appended === null ? undefined : pathOf(appended, inner) ?? undefined
        const elem = appended !== null && each === undefined ? walk(appended, inner) : undefined
        const cost = range.cost + init.cost + loop + result.cost
        if (unbounded.size > before && unboundedAt === null) {
          unboundedAt = node
          unboundedFirst = [...unbounded][before]
        }
        // reduce gives its accumulator, of no size to count where read whole
        return { path: named, cost, size: accumulates ? n : undefined, each, elem }
      }
      case 'Call':
      case 'RCall': {
        const nodes = node.type === 'RCall' ? [node.receiver, ...node.args] : node.args
        const parts = nodes.map(a => walk(a, scope))
        const name = node.type === 'Call' ? node.name : node.method
        // size() reads a string whole, and a map's or an object's keys, and only the length of a list
        if (name === 'size' && nodes.length === 1) {
          const kind = typeOf(parts[0])?.kind
          const read = kind === 'list' ? 0 : ['string', 'bytes'].includes(kind) ? deepOf(parts[0], false) : (parts[0].items?.length ?? hint(parts[0].path) ?? parts[0].size ?? (kind === 'map' || kind === 'dyn' ? unknown(parts[0].path ?? `the value at ${node.line ?? 1}:${node.col ?? 1}`) : stringSize))
          return { path: null, cost: parts[0].cost + read, size: undefined }
        }
        // a call is charged the length of each argument and of its result
        const sized = parts.map(top)
        const [a = 0, b = 0, c = 0] = sized
        // dyn() gives its argument as it is, which keeps its type and size
        if (name === 'dyn' && parts.length === 1) return { ...parts[0], typed: typeOf(parts[0]), cost: parts[0].cost + 2 * a }
        let size
        let split
        let working = 0
        const element = (p) => typeOf(p)?.kind === 'list' ? deep(typeOf(p).elem, p.each ?? (p.path === null ? null : `${p.path}[]`), undefined, null, false) : 1
        switch (name) {
          case 'lists.range': size = node.args[0]?.type === 'IntLit' ? Number(node.args[0].value) : undefined; working = 2 * (size ?? 0); break
          // each comparison may read the strings it compares: the keys, for sortBy
          case 'sort': size = a; working = deepOf(parts[0], false) * Math.ceil(Math.log2(a + 1)); break
          case '@sortByKeys': size = a; working = deepOf(parts[1], false) * Math.ceil(Math.log2(b + 1)); break
          case 'reverse': case 'slice': size = a; break
          case 'distinct': size = a; working = a + a * a * (1 + element(parts[0])); break
          case 'split': size = a + 1; split = a; break
          // a string made of another is as long, at most, as these make it
          case 'lowerAscii': case 'upperAscii': case 'toLowerCase': case 'toUpperCase': case 'trim': case 'substring': size = a; break
          case 'charAt': size = 2; break
          case 'string': size = ['string', 'bytes'].includes(typeOf(parts[0])?.kind) ? a : 48; break
          case 'bytes': size = 3 * a; break
          case 'base64.encode': case 'base64.encodeUrl': size = 4 * Math.ceil(a / 3); break
          case 'base64.decode': case 'base64.decodeUrl': size = a; break
          case 'strings.quote': size = 2 + 4 * a; break
          case 'join': size = deepOf(parts[0], false) + a * b; working = size; break
          case 'flatten': working = deepOf(parts[0], false); size = working; break
          case 'sets.contains': case 'sets.intersects': case 'hasAll': case 'hasAny': case 'hasOnly': working = a * b * (1 + element(parts[0])); break
          case 'sets.equivalent': case 'hasExactly': working = 2 * a * b * (1 + element(parts[0])); break
          case 'optional.unwrap': case 'unwrapOpt': size = a; break
          // each piece is charged as it is made, and the string of them again
          case 'format': size = sum(parts.map(p => deepOf(p, true))); working = 2 * size; break
          // the search, and the string it builds, as long as an empty string sought between every code point makes it
          case 'replace': size = a + (a + 1) * c; working = sum(sized) * Math.max(1, b) + size; break
          // the call is charged the program, and each code point of the string the threads its step runs and the
          // instructions it visits, each as many as the program's
          case 'matches': { const p = patternSize(nodes[1]); working = p + a * (1 + 2 * p); break }
          // a search from where the last match ended runs each step at most the program, twice, and copies the
          // bounds of each group a save of it reaches; extractAll and replace search again after every match
          case 'regex.extract': { const r = searching(nodes[1]); working = r.program + (a + 2) * r.step; break }
          case 'regex.extractAll': { const r = searching(nodes[1]); working = (a + 1) * (r.program + (a + 2) * r.step); size = a + 1; break }
          case 'regex.replace': {
            const r = searching(nodes[1])
            size = a + (a + 1) * c * Math.max(1, a)
            working = (a + 1) * (r.program + (a + 2) * r.step) + size
            break
          }
        }
        // a custom function is given its arguments converted for the host, each list and map, however deep
        if (node.overloadId !== undefined) working += sum(parts.map(p => ['list', 'map'].includes(p.node.ctype?.kind) ? deepOf(p, false) : 0))
        const zone = zoneOf(node)
        if (zone !== null && !(zone.type === 'StringLit' && FIXED_OFFSET.test(zone.value))) working += 256 + (zone.type === 'StringLit' && builtOnce ? 0 : 4096)
        const kind = node.ctype?.kind
        const result = kind === 'type' ? typeName
          : ['list', 'map', 'string', 'bytes'].includes(kind) ? (size ?? (['string', 'bytes'].includes(kind) ? stringSize : unknown(`the result of ${name} at ${node.line ?? 1}:${node.col ?? 1}`)))
            : kind === 'dyn' ? size ?? 0 : 0
        // a list made of the receiver's elements has elements as large as its
        const same = ['sort', 'reverse', 'slice', 'distinct'].includes(name) && node.type === 'RCall'
        const each = same ? parts[0].each ?? (parts[0].path === null ? undefined : `${parts[0].path}[]`) : undefined
        return { path: null, cost: sum(parts.map(p => p.cost)) + sum(sized) + result + working, size, split, each, elem: same ? parts[0].elem : undefined, items: same ? parts[0].items : undefined }
      }
      case 'Binary': {
        const left = walk(node.left, scope)
        const right = walk(node.right, scope)
        let cost = left.cost + right.cost
        let size
        if (node.op === '==' || node.op === '!=') {
          // a comparison is charged both sides' lengths, and reads them as deep as they go
          cost += 2 * (deepOf(left, false) + deepOf(right, false))
        } else if (node.op === 'in') {
          // each element may be compared as deep as the one sought
          const sought = deepOf(left, false)
          const container = deepOf(right, false)
          const n = right.items?.length ?? hint(right.path) ?? right.size ?? 0
          cost += sought + container + n * sought
        } else if (['<', '<=', '>', '>='].includes(node.op)) {
          // an ordering of strings or bytes reads the left one whole
          if (['string', 'bytes', 'dyn'].includes(typeOf(left)?.kind)) cost += top(left)
        } else if (node.op === '+' && ['list', 'string', 'bytes', 'dyn'].includes(node.ctype?.kind)) {
          size = deepOf(left, false) + deepOf(right, false)
          cost += size
        }
        return { path: null, cost, size }
      }
      case 'HasMacro': return { path: null, cost: walk(node.expr.object, scope).cost, size: undefined }
      // transformMapEntry's step, a call given the map being built and the map to merge into it
      case 'InsertAll': {
        const entries = walk(node.entries, scope)
        return { path: null, cost: entries.cost + top(entries) + 2, size: undefined }
      }
      default: {
        const parts = children(node).map(c => walk(c, scope))
        return { path: null, cost: sum(parts.map(p => p.cost)), size: undefined }
      }
    }
  }

  const { cost } = walk(ast, new Map())
  const max = cost + (builtOnce ? 4096 * zones.size : 0)
  // past the limit, the smallest part whose cost alone passes it, from the whole down: a loop, a call
  let at = unbounded.size > 0 ? unboundedAt : null
  if (unbounded.size === 0 && max > limit) {
    for (let node = ast; node !== null;) {
      if (node.line !== undefined) at = node
      let next = null
      for (const part of partsOf(node)) {
        if ((costs.get(part) ?? 0) > limit && (next === null || costs.get(part) > costs.get(next))) next = part
      }
      node = next
    }
  }
  return {
    max: unbounded.size > 0 ? Infinity : max, unbounded: [...unbounded].sort(),
    line: at?.line ?? 1, col: at?.col ?? 1, subject: unboundedFirst ?? [...unbounded][0],
  }
}

// the kinds of value whose size no pass can grow
const FIXED = new Set(['int', 'uint', 'double', 'bool', 'null_type', 'decimal', 'timestamp', 'duration', 'type'])

// whether `node` reads the variable `name` other than down to a value of a fixed size: a selection or index into it
// is followed to where it ends (the first met, walking down), whose type decides
function readsWhole(node, name) {
  if (node.type === 'Ident') return node.name === name && !FIXED.has(node.ctype?.kind)
  if (NAVIGATING.has(node.type)) {
    let root = node
    const indexes = []
    while (NAVIGATING.has(root.type)) {
      if (root.index !== undefined) indexes.push(root.index)
      root = root.object
    }
    if (root.type === 'Ident' && root.name === name) return !FIXED.has(node.ctype?.kind) || indexes.some(i => readsWhole(i, name))
  }
  return partsOf(node).some(p => readsWhole(p, name))
}

// the nodes a node holds, however it holds them: as a field, in a list, or in a map literal's entries
function partsOf(node) {
  const out = []
  const add = (v) => {
    if (v === null || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const x of v) add(x)
    } else if (typeof v.type === 'string') {
      out.push(v)
    } else if (v.kind === undefined) {
      for (const x of Object.values(v)) add(x)
    }
  }
  for (const [key, v] of Object.entries(node)) if (key !== 'ctype') add(v)
  return out
}

// the value a list-building loop's step appends, where it appends one
function appendedOf(step) {
  if (step.type === 'Append') return step.elem
  if (step.type === 'Ternary') return appendedOf(step.then) ?? appendedOf(step.else)
  return null
}

// what a search of a pattern compiled with its groups charges: its program, and each step's most
function searching(node) {
  let program = MAX_PROGRAM
  let groups = MAX_PROGRAM / 2
  if (node?.type === 'StringLit') {
    try {
      const prog = compilePattern(node.value, true)
      program = prog.length
      groups = prog.groups
    } catch (e) {
      if (!(e instanceof RegexError)) throw e
      return { program: 0, step: 0 }
    }
  }
  return { program, step: 1 + 2 * program + 2 * groups * 2 * (groups + 1) }
}

// the instructions of a pattern's program: a literal's compiled, any other's at most the most a program holds
function patternSize(node) {
  if (node?.type !== 'StringLit') return MAX_PROGRAM
  try {
    return compilePattern(node.value).length
  } catch (e) {
    if (e instanceof RegexError) return 0
    throw e
  }
}

function sum(values) {
  let total = 0
  for (const v of values) total += v
  return total
}
