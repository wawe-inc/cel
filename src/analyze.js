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
