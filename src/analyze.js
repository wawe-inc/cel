// What a checked expression reads: the variables it names, the paths into them it reads whole, the lists and maps
// whose elements it reads which there are, the functions it calls, and the string literals it compares with a path
// or looks a path up by. A host that knows what changed since an expression last ran can skip it where nothing it
// reads changed.
//
// A path is a variable and the steps into it: `.field` (a field, or a map's key written as one), `[0]` or `["key"]`
// (an index or a key the expression writes), and `[]` (any element of a list or value of a map). A path in `paths`
// is read whole, everything under it; one in `elements` is a list or a map of which a loop, size() or `in` reads
// which elements or keys there are. Both over-approximate: an expression reads nothing outside them.

const NAVIGATING = new Set(['Select', 'OptSelect', 'Index', 'OptIndex'])
const IDENT_LIKE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * @param {object} ast - a checked AST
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
        // size() reads which elements there are, not what they hold
        if (name === 'size' && parts.length === 1) {
          const p = walk(parts[0], scope)
          if (p !== null) elements.add(p)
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
    case 'AccumDone': return [node.expr]
    default: return NAVIGATING.has(node.type) ? [node.object] : []
  }
}

/**
 * What evaluating a checked expression may cost at most, in the units of `limits.maxCost`, given the sizes of the
 * lists, maps and strings it reads by their paths, as analyze() writes them (`orders`, `orders[].lines`). The tree's
 * nodes carry their types (`ctype`). A loop is charged as the VM charges it: each pass, and the one that ends it, the
 * instructions of its body, which `loopBodies` gives, and its accumulation; an operation that reads or builds a value
 * whole is charged its size, and a built-in what it charges as it works. A list or map of no known size, which a
 * loop runs over or an operation reads whole, makes the cost unbounded, its path listed; a string of no known size
 * counts as `stringSize` characters.
 *
 * @param {object} ast - a checked AST whose nodes carry their types
 * @param {Map<string, unknown>} constants
 * @param {Map<object, number>} loopBodies - each loop's node to its body's instructions, as the compiler gave them
 * @param {Record<string, number>} sizes - path → the most elements, entries or characters the value there has
 * @param {number} stringSize
 * @returns {{ max: number, unbounded: string[] }}
 */
export function estimate(ast, constants, loopBodies, sizes, stringSize) {
  const unbounded = new Set()
  const hint = (path) => {
    if (path === null) return undefined
    if (Object.hasOwn(sizes, path)) return sizes[path]
    const anyIndex = path.replace(/\[(\d+|"(?:[^"\\]|\\.)*")\]/g, '[]')
    return Object.hasOwn(sizes, anyIndex) ? sizes[anyIndex] : undefined
  }
  // the most a value holds: a list's or map's elements, a string's or bytes' characters, nothing of a scalar
  const measure = (node, path, derived) => {
    const kind = node.ctype?.kind
    if (kind === 'list' || kind === 'map') {
      const n = hint(path) ?? derived
      if (n !== undefined) return n
      unbounded.add(path ?? `the ${kind} at ${node.line ?? 1}:${node.col ?? 1}`)
      return Infinity
    }
    if (kind === 'string' || kind === 'bytes') return hint(path) ?? derived ?? stringSize
    return hint(path) ?? derived ?? 0
  }
  // what comparing an element of a list with another may cost: two strings or bytes of one length are read whole
  const comparing = (list) => ['string', 'bytes'].includes(list.ctype?.kind === 'list' ? list.ctype.elem.kind : '') ? stringSize : 0

  // a value of the host read as its declared type: a string by its length, a list whole and its strings
  const adapting = (node, path) => {
    if (node.adapt === undefined) return 0
    if (node.adapt.kind === 'list') {
      const n = measure(node, path, undefined)
      return n + n * stringSize
    }
    return hint(path) ?? stringSize
  }

  // { path, cost, size }: the path the node's value is at, what evaluating it costs beyond the straight-line
  // instructions a loop's body is charged for, and the most its value holds where that is known without hints
  function walk(node, scope) {
    const out = walkNode(node, scope)
    out.cost += adapting(node, out.path)
    return out
  }

  function walkNode(node, scope) {
    switch (node.type) {
      case 'StringLit':
      case 'BytesLit': return { path: null, cost: 0, size: node.value.length }
      case 'Ident': {
        const path = scope.has(node.name) ? scope.get(node.name) : constants.has(node.name) ? null : node.name
        return { path, cost: 0, size: undefined }
      }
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
        // an index reads a string it indexes whole, and a string key
        const read = node.object.ctype?.kind === 'string' ? measure(node.object, object.path, object.size) : 0
        return { path: object.path === null ? null : `${object.path}${step}`, cost: object.cost + index.cost + read + measure(node.index, index.path, index.size), size: undefined }
      }
      case 'List': {
        const parts = node.elements.map(e => walk(e.type === 'OptElement' ? e.expr : e, scope))
        return { path: null, cost: sum(parts.map(p => p.cost)), size: node.elements.length }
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
          return { path: result.path, cost: init.cost + result.cost, size: result.size }
        }
        const range = walk(node.iterRange, scope)
        const n = measure(node.iterRange, range.path, range.size)
        const init = walk(node.accuInit, scope)
        inner.set(node.accuVar, null)
        const element = range.path === null ? null : `${range.path}[]`
        if (node.iterVar2 !== undefined) { inner.set(node.iterVar, null); inner.set(node.iterVar2, element) } else inner.set(node.iterVar, element)
        const condition = walk(node.loopCondition, inner)
        const step = walk(node.loopStep, inner)
        const result = walk(node.result, inner)
        const body = loopBodies.get(node) ?? 0
        const accumulates = node.accuInit.type === 'AccumList' || node.accuInit.type === 'AccumMap'
        // a map's value of a declared type is read as it each pass
        const converting = node.adaptValue === undefined ? 0 : hint(element) ?? stringSize
        // every pass and the one that ends the loop are charged the body; a map lists its keys, and its values for two
        // variables, as the loop begins
        const listed = node.iterRange.ctype?.kind === 'list' ? 0 : (node.iterVar2 !== undefined ? 2 : 1) * n
        const loop = (n + 1) * (1 + body) + n * (condition.cost + step.cost + converting + (accumulates ? 1 : 0)) + listed
        return { path: null, cost: range.cost + init.cost + loop + result.cost, size: accumulates ? n : undefined }
      }
      case 'Call':
      case 'RCall': {
        const nodes = node.type === 'RCall' ? [node.receiver, ...node.args] : node.args
        const parts = nodes.map(a => walk(a, scope))
        const name = node.type === 'Call' ? node.name : node.method
        // size() reads a string whole, and only the length of a list or a map
        if (name === 'size' && nodes.length === 1) {
          const read = ['string', 'bytes'].includes(nodes[0].ctype?.kind) ? measure(nodes[0], parts[0].path, parts[0].size) : 0
          return { path: null, cost: parts[0].cost + read, size: undefined }
        }
        const sized = parts.map((p, i) => measure(nodes[i], p.path, p.size))
        const [a = 0, b = 0] = sized
        let size
        let working = 0
        switch (name) {
          case 'lists.range': size = node.args[0]?.type === 'IntLit' ? Number(node.args[0].value) : undefined; working = 2 * (size ?? 0); break
          case 'sort': case 'reverse': case 'slice': case 'distinct': case '@sortByKeys': size = a; break
          case 'split': size = a; break
          case 'join': size = a * stringSize; working = size; break
          case 'flatten': working = a; break
          case 'sets.contains': case 'sets.intersects': working = a * b * (1 + comparing(nodes[0])); break
          case 'sets.equivalent': working = 2 * a * b * (1 + comparing(nodes[0])); break
          case 'format': case 'replace': working = sum(sized); break
        }
        if (name === 'sort' || name === '@sortByKeys') working = a * Math.ceil(Math.log2(a + 1))
        if (name === 'distinct') working = a * a
        // a custom function is given its arguments converted for the host, each list and map its length again
        if (node.overloadId !== undefined) working += sum(sized)
        const result = measure(node, null, size)
        return { path: null, cost: sum(parts.map(p => p.cost)) + sum(sized) + result + working, size }
      }
      case 'Binary': {
        const left = walk(node.left, scope)
        const right = walk(node.right, scope)
        let cost = left.cost + right.cost
        let size
        if (node.op === 'in' || node.op === '==' || node.op === '!=') {
          const l = measure(node.left, left.path, left.size)
          const r = measure(node.right, right.path, right.size)
          // each element compared may be read whole
          cost += l + r + (node.op === 'in' ? r * Math.min(l || stringSize, comparing(node.right)) : Math.min(l, r) * comparing(node.left))
        } else if (node.op === '+' && ['list', 'string', 'bytes'].includes(node.ctype?.kind)) {
          size = measure(node.left, left.path, left.size) + measure(node.right, right.path, right.size)
          cost += size
        }
        return { path: null, cost, size }
      }
      case 'HasMacro': return { path: null, cost: walk(node.expr.object, scope).cost, size: undefined }
      default: {
        const parts = children(node).map(c => walk(c, scope))
        return { path: null, cost: sum(parts.map(p => p.cost)), size: undefined }
      }
    }
  }

  const { cost } = walk(ast, new Map())
  return { max: unbounded.size > 0 ? Infinity : cost, unbounded: [...unbounded].sort() }
}

function sum(values) {
  let total = 0
  for (const v of values) total += v
  return total
}
