// CEL Compiler — checked AST → bytecode program
//
// Input:  checked AST produced by src/checker.js
// Output: program object suitable for encode() from src/bytecode.js
//
//   {
//     consts:    Array<{tag, value}>   — constant pool
//     varTable:  string[]              — external variable names (alphabetical)
//     instrs:    Array<{op, operands}> — instruction list
//     debugInfo: Array<{line, col}> | null
//   }
//
// Comprehension variables (iterVar, accuVar) live in local slots, two a level of nesting:
// LOAD_LOCAL and STORE_LOCAL read and write them, so an inner loop never sees an outer one's.

import { OP, BUILTIN } from './bytecode.js'
import { format } from './types.js'
import { locate, codeOf, COMPILE_CODES } from './errors.js'

// ---------------------------------------------------------------------------
// Const pool tag constants (mirror bytecode.js)
// ---------------------------------------------------------------------------

const TAG_NULL   = 0
const TAG_BOOL   = 1
const TAG_INT64  = 2
const TAG_UINT64 = 3
const TAG_DOUBLE = 4
const TAG_STRING = 5
const TAG_BYTES  = 6

// ---------------------------------------------------------------------------
// Map method names to BUILTIN ids
// ---------------------------------------------------------------------------

const METHOD_BUILTINS = {
  contains:   BUILTIN.STRING_CONTAINS,
  startsWith: BUILTIN.STRING_STARTS_WITH,
  endsWith:   BUILTIN.STRING_ENDS_WITH,
  matches:    BUILTIN.STRING_MATCHES,
  substring:  BUILTIN.STRING_SUBSTRING,
  indexOf:    BUILTIN.STRING_INDEX_OF,
  split:      BUILTIN.STRING_SPLIT,
  lowerAscii: BUILTIN.STRING_LOWER_ASCII,
  upperAscii: BUILTIN.STRING_UPPER_ASCII,
  trim:       BUILTIN.STRING_TRIM,
  replace:    BUILTIN.STRING_REPLACE,
  join:       BUILTIN.STRING_JOIN,
  charAt:     BUILTIN.STRING_CHAR_AT,
  lastIndexOf: BUILTIN.STRING_LAST_INDEX_OF,
  reverse:    BUILTIN.STRING_REVERSE,
  format:     BUILTIN.STRING_FORMAT,
  slice:      BUILTIN.LIST_SLICE,
  sort:       BUILTIN.LIST_SORT,
  distinct:   BUILTIN.LIST_DISTINCT,
  first:      BUILTIN.LIST_FIRST,
  // a list's set relations, as the sets functions have them; hasOnly the receiver within the argument
  hasAll:     BUILTIN.SETS_CONTAINS,
  hasAny:     BUILTIN.SETS_INTERSECTS,
  hasExactly: BUILTIN.SETS_EQUIVALENT,
  hasOnly:    BUILTIN.LIST_HAS_ONLY,
  unwrapOpt:  BUILTIN.OPT_UNWRAP,
  last:       BUILTIN.LIST_LAST,
  flatten:    BUILTIN.LIST_FLATTEN,
  // Timestamp / duration methods
  getFullYear:    BUILTIN.GET_FULL_YEAR,
  getMonth:       BUILTIN.GET_MONTH,
  getDayOfMonth:  BUILTIN.GET_DAY,
  getDate:        BUILTIN.GET_DATE,
  getDayOfWeek:   BUILTIN.GET_DAY_OF_WEEK,
  getDayOfYear:   BUILTIN.GET_DAY_OF_YEAR,
  getMilliseconds: BUILTIN.GET_MILLISECONDS,
  getHours:       BUILTIN.GET_HOURS,
  getMinutes:     BUILTIN.GET_MINUTES,
  getSeconds:     BUILTIN.GET_SECONDS,
  // Optional methods
  value:          BUILTIN.OPT_VALUE,
  or:             BUILTIN.OPT_OR,
}

// ---------------------------------------------------------------------------
// Map global function names to BUILTIN ids
// ---------------------------------------------------------------------------

const CALL_BUILTINS = {
  int:       BUILTIN.TO_INT,
  uint:      BUILTIN.TO_UINT,
  double:    BUILTIN.TO_DOUBLE,
  string:    BUILTIN.TO_STRING,
  bool:      BUILTIN.TO_BOOL,
  bytes:     BUILTIN.TO_BYTES,
  type:      BUILTIN.TYPE_OF,
  timestamp: BUILTIN.TIMESTAMP,
  duration:  BUILTIN.DURATION,
  dyn:       BUILTIN.DYN,
  decimal:   BUILTIN.TO_DECIMAL,
  isDecimal: BUILTIN.IS_DECIMAL,
  matches:   BUILTIN.STRING_MATCHES,
}

// A value the host gives read as the type the checker found: OP.ADAPT of its kind for a decimal, a timestamp or a
// duration, of 3 + the constant of its name for a type that holds them
const ADAPT_KINDS = { decimal: 0, timestamp: 1, duration: 2 }

// math.sum's operand: the kind of number it sums, as the VM reads it
const SUM_KINDS = ['int', 'uint', 'double', 'decimal', 'dyn']

// Qualified functions, as the checker names them
const QUALIFIED_BUILTINS = {
  'strings.quote': BUILTIN.STRINGS_QUOTE,
  'base64.encode': BUILTIN.BASE64_ENCODE,
  'base64.decode': BUILTIN.BASE64_DECODE,
  'base64.encodeUrl': BUILTIN.BASE64_ENCODE_URL,
  'base64.decodeUrl': BUILTIN.BASE64_DECODE_URL,
  'optional.unwrap': BUILTIN.OPT_UNWRAP,
  'regex.replace': BUILTIN.REGEX_REPLACE,
  'regex.extract': BUILTIN.REGEX_EXTRACT,
  'regex.extractAll': BUILTIN.REGEX_EXTRACT_ALL,
  'math.sqrt': BUILTIN.MATH_SQRT,
  'math.sum': BUILTIN.MATH_SUM,
  'lists.range': BUILTIN.LISTS_RANGE,
  'sets.contains': BUILTIN.SETS_CONTAINS,
  'sets.equivalent': BUILTIN.SETS_EQUIVALENT,
  'sets.intersects': BUILTIN.SETS_INTERSECTS,
  // sortBy's expansion; no expression can name it
  '@sortByKeys': BUILTIN.SORT_BY_KEYS,
  'math.abs': BUILTIN.MATH_ABS,
  'math.greatest': BUILTIN.MATH_GREATEST,
  'math.least': BUILTIN.MATH_LEAST,
  'math.ceil': BUILTIN.MATH_CEIL,
  'math.floor': BUILTIN.MATH_FLOOR,
  'math.round': BUILTIN.MATH_ROUND,
  'math.trunc': BUILTIN.MATH_TRUNC,
  'math.sign': BUILTIN.MATH_SIGN,
  'math.isNaN': BUILTIN.MATH_IS_NAN,
  'math.isInf': BUILTIN.MATH_IS_INF,
  'math.isFinite': BUILTIN.MATH_IS_FINITE,
  'math.bitAnd': BUILTIN.MATH_BIT_AND,
  'math.bitOr': BUILTIN.MATH_BIT_OR,
  'math.bitXor': BUILTIN.MATH_BIT_XOR,
  'math.bitNot': BUILTIN.MATH_BIT_NOT,
  'math.bitShiftLeft': BUILTIN.MATH_BIT_SHIFT_LEFT,
  'math.bitShiftRight': BUILTIN.MATH_BIT_SHIFT_RIGHT,
}

// ---------------------------------------------------------------------------
// CompileError
// ---------------------------------------------------------------------------

export class CompileError extends Error {
  constructor(msg, line, col) {
    super(line !== undefined ? `${msg} at ${line}:${col}` : msg)
    this.name = 'CompileError'
    this.code = codeOf(msg, COMPILE_CODES, 'compile')
    locate(this, line, col)
  }
}

// ---------------------------------------------------------------------------
// Compiler state helpers
// ---------------------------------------------------------------------------

/**
 * Collect all external variable names referenced in an AST, excluding
 * comprehension-bound variable names in `boundNames`.
 */
function collectVarNames(node, boundNames, out) {
  if (!node) return
  switch (node.type) {
    case 'Ident': {
      const { name } = node
      if (!boundNames.has(name)) {
        out.add(name)
      }
      break
    }
    case 'Comprehension': {
      // the range and the initial accumulator are of the enclosing scope
      collectVarNames(node.iterRange, boundNames, out)
      collectVarNames(node.accuInit,  boundNames, out)
      const inner = new Set(boundNames)
      inner.add(node.iterVar)
      if (node.iterVar2) inner.add(node.iterVar2)
      inner.add(node.accuVar)
      collectVarNames(node.loopCondition, inner, out)
      collectVarNames(node.loopStep,      inner, out)
      collectVarNames(node.result,        inner, out)
      break
    }
    case 'Binary':
      collectVarNames(node.left,  boundNames, out)
      collectVarNames(node.right, boundNames, out)
      break
    case 'Unary':
      collectVarNames(node.operand, boundNames, out)
      break
    case 'Ternary':
      collectVarNames(node.cond,  boundNames, out)
      collectVarNames(node.then,  boundNames, out)
      collectVarNames(node.else,  boundNames, out)
      break
    case 'Select':
    case 'OptSelect':
      collectVarNames(node.object, boundNames, out)
      break
    case 'Index':
    case 'OptIndex':
      collectVarNames(node.object, boundNames, out)
      collectVarNames(node.index,  boundNames, out)
      break
    case 'OptElement':
      collectVarNames(node.expr, boundNames, out)
      break
    case 'Call':
      for (const a of node.args) collectVarNames(a, boundNames, out)
      break
    case 'RCall':
      collectVarNames(node.receiver, boundNames, out)
      for (const a of node.args) collectVarNames(a, boundNames, out)
      break
    case 'List':
      for (const e of node.elements) collectVarNames(e, boundNames, out)
      break
    case 'Map':
      for (const { key, value } of node.entries) {
        collectVarNames(key,   boundNames, out)
        collectVarNames(value, boundNames, out)
      }
      break
    case 'HasMacro':
    case 'AccumDone':
      collectVarNames(node.expr, boundNames, out)
      break
    case 'Append':
      collectVarNames(node.list, boundNames, out)
      collectVarNames(node.elem, boundNames, out)
      break
    case 'InsertAll':
      collectVarNames(node.map,     boundNames, out)
      collectVarNames(node.entries, boundNames, out)
      break
    case 'Insert':
      collectVarNames(node.map,   boundNames, out)
      collectVarNames(node.key,   boundNames, out)
      collectVarNames(node.value, boundNames, out)
      break
    // Literals have no vars
    default: break
  }
}

// ---------------------------------------------------------------------------
// Main compile() function
// ---------------------------------------------------------------------------

/**
 * Compile a checked AST to a program object.
 *
 * @param {object} ast        - root node from check()
 * @param {object} [options]
 * @param {boolean} [options.debugInfo=false] - include source positions
 * @returns {{ consts, varTable, instrs, debugInfo }}
 */
export function compile(ast, options = {}) {
  // loopBodies, where given, takes each loop's node to the instructions of its body, which a pass is charged
  const { debugInfo: emitDebug = false, env = null, loopBodies = null } = options

  // ── 1. Collect external variables ─────────────────────────────────────────
  const constantNames = env ? env.constants : new Map()
  const varNameSet = new Set()
  collectVarNames(ast, new Set(), varNameSet)
  // Remove constants from var table (they are compile-time substitutions)
  for (const name of constantNames.keys()) varNameSet.delete(name)
  const varTable = Array.from(varNameSet).sort()
  const varIndex = new Map(varTable.map((n, i) => [n, i]))

  // ── 1b. Enforce strict variable declarations if env has declared vars ───
  if (env && env.declaredVars) {
    for (const name of varNameSet) {
      if (!env.declaredVars.has(name) && !env.constants.has(name)) {
        throw new CompileError(`Undeclared variable: '${name}'`)
      }
    }
  }

  // ── 2. Constant pool ───────────────────────────────────────────────────────
  const consts = []
  const constIndex = new Map()   // key → index (deduplication)

  function constKey(tag, value) {
    // Unique key for deduplication
    if (tag === TAG_NULL) return 'null'
    if (tag === TAG_BOOL) return `b:${value ? 1 : 0}`
    if (tag === TAG_INT64)  return `i:${value}`
    if (tag === TAG_UINT64) return `u:${value}`
    if (tag === TAG_DOUBLE) return Object.is(value, -0) ? 'd:-0' : `d:${value}`
    if (tag === TAG_STRING) return `s:${value}`
    if (tag === TAG_BYTES)  return null  // bytes are not deduplicated (rare)
    return null
  }

  function addConst(tag, value) {
    const k = constKey(tag, value)
    if (k !== null && constIndex.has(k)) return constIndex.get(k)
    const idx = consts.length
    consts.push({ tag, value })
    if (k !== null) constIndex.set(k, idx)
    return idx
  }

  // ── 3. Instruction list ────────────────────────────────────────────────────
  const instrs = []
  const debugEntries = []
  let currentLine = 0
  let currentCol = 0

  function emit(op, ...operands) {
    instrs.push({ op, operands })
    if (emitDebug) debugEntries.push({ line: currentLine, col: currentCol })
    return instrs.length - 1  // instruction index
  }

  // Emit a placeholder jump and return its index for later patching
  function emitJump(op) {
    return emit(op, 0)
  }

  // Patch the operand of instruction at idx to be (targetIdx - (idx + 1))
  // i.e., relative to the instruction AFTER the jump
  function patchJump(idx, targetIdx) {
    instrs[idx].operands[0] = targetIdx - (idx + 1)
  }

  // ── 4. Compilation scope for comprehension variables ──────────────────────
  // compScopeStack holds a Map of name → local slot for each enclosing comprehension.
  const compScopeStack = []
  let localCount = 0

  // Numeric result-type cache for specialized arithmetic opcode emission.
  // Keyed by Binary AST node; populated after emission (or constant folding)
  // so parent Binary nodes can chain type inference through nested
  // expressions (e.g. `1 + 2 * 3` — inner '*' folds to an int constant and
  // the outer '+' still sees the sub-expression as 'int').
  // TODO: migrate to checker when type-inference pass lands
  const resultKind = new Map()

  function inferNumericType(node) {
    if (node.type === 'IntLit')   return 'int'
    if (node.type === 'UintLit')  return 'uint'
    if (node.type === 'FloatLit') return 'double'
    if (node.type === 'Binary')   return resultKind.get(node) || null
    if (node.type === 'Unary' && node.op === '-') {
      const inner = inferNumericType(node.operand)
      // Uint negation is an error at runtime, so don't claim a typed result.
      return inner === 'int' || inner === 'double' ? inner : null
    }
    return null  // Ident/Call/etc. — conservative fallback to generic opcode
  }

  function lookupCompVar(name) {
    for (let i = compScopeStack.length - 1; i >= 0; i--) {
      const scope = compScopeStack[i]
      if (scope.has(name)) return scope.get(name)
    }
    return null
  }

  // ── 5. Core compile dispatcher ────────────────────────────────────────────

  function compileNode(node) {
    // Save and restore debug position so parent's position survives child compilation
    const prevLine = currentLine
    const prevCol = currentCol
    if (emitDebug && node.line !== undefined) {
      currentLine = node.line
      currentCol = node.col
    }
    _compileNodeInner(node)
    if (node.adapt !== undefined) emitAdapt(node.adapt)
    if (node.notDecimal) emit(OP.CALL, BUILTIN.NOT_DECIMAL, 1)
    if (emitDebug) {
      currentLine = prevLine
      currentCol = prevCol
    }
  }

  function emitAdapt(type) {
    emit(OP.ADAPT, (type.nullable === true ? undefined : ADAPT_KINDS[type.kind]) ?? 3 + addConst(TAG_STRING, format(type)))
  }

  function _compileNodeInner(node) {
    switch (node.type) {
      case 'NullLit': {
        const idx = addConst(TAG_NULL, null)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'BoolLit': {
        const idx = addConst(TAG_BOOL, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'IntLit': {
        const idx = addConst(TAG_INT64, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'UintLit': {
        const idx = addConst(TAG_UINT64, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'FloatLit': {
        const idx = addConst(TAG_DOUBLE, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'StringLit': {
        const idx = addConst(TAG_STRING, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      case 'BytesLit': {
        const idx = addConst(TAG_BYTES, node.value)
        emit(OP.PUSH_CONST, idx)
        break
      }

      // a type is the name type() gives a value of it
      case 'TypeLit': {
        emit(OP.PUSH_CONST, addConst(TAG_STRING, node.name))
        break
      }

      case 'Ident': {
        const { name } = node
        // Check comprehension scope first
        const slot = lookupCompVar(name)
        if (slot !== null) {
          emit(OP.LOAD_LOCAL, slot)
        } else if (env && env.constants.has(name)) {
          // Compile-time constant substitution
          const { tag, value } = env.constants.get(name)
          const idx = addConst(tag, value)
          emit(OP.PUSH_CONST, idx)
        } else {
          const idx = varIndex.get(name)
          if (idx === undefined) {
            throw new CompileError(`Unknown variable: '${name}'`)
          }
          // a type's name is the type where the activation binds no variable of it, which type() names alike
          emit(node.orType !== undefined ? OP.LOAD_VAR_OR_TYPE : OP.LOAD_VAR, idx)
        }
        break
      }

      case 'Unary': {
        const { op, operand } = node
        if (node.overloadId !== undefined) {
          compileNode(operand)
          emit(OP.CALL, node.overloadId, 1)
          break
        }
        if (op === '!') {
          // Constant fold: !BoolLit
          if (operand.type === 'BoolLit') {
            const idx = addConst(TAG_BOOL, !operand.value)
            emit(OP.PUSH_CONST, idx)
            break
          }
          compileNode(operand)
          emit(OP.NOT)
        } else if (op === '-') {
          // Constant fold: unary minus on literal (skip if result overflows int64)
          if (operand.type === 'IntLit') {
            const neg = -operand.value
            if (neg >= -(2n ** 63n) && neg <= 2n ** 63n - 1n) {
              const idx = addConst(TAG_INT64, neg)
              emit(OP.PUSH_CONST, idx)
              break
            }
            // overflow — fall through to emit NEG opcode so VM can report the error
          }
          if (operand.type === 'FloatLit') {
            const idx = addConst(TAG_DOUBLE, -operand.value)
            emit(OP.PUSH_CONST, idx)
            break
          }
          compileNode(operand)
          emit(OP.NEG)
        } else {
          throw new CompileError(`Unknown unary op: '${op}'`)
        }
        break
      }

      case 'Binary': {
        compileBinary(node)
        break
      }

      case 'Ternary': {
        compileTernary(node)
        break
      }

      case 'Select': {
        compileNode(node.object)
        const nameIdx = addConst(TAG_STRING, node.field)
        emit(OP.SELECT, nameIdx)
        break
      }

      case 'OptSelect': {
        compileNode(node.object)
        const nameIdx = addConst(TAG_STRING, node.field)
        emit(OP.OPT_SELECT, nameIdx)
        if (node.unsetNull) emit(OP.CALL, BUILTIN.OPT_UNSET_NULL, 1)
        break
      }

      case 'OptIndex': {
        compileNode(node.object)
        compileNode(node.index)
        emit(OP.OPT_INDEX)
        break
      }

      case 'OptElement': {
        compileNode(node.expr)
        // marks the optional as an element to unwrap, which BUILD_LIST and BUILD_MAP drop where it is none
        emit(OP.OPT_ELEMENT)
        break
      }

      case 'Index': {
        compileNode(node.object)
        compileNode(node.index)
        emit(OP.INDEX)
        break
      }

      case 'List': {
        const n = node.elements.length
        for (const elem of node.elements) compileNode(elem)
        emit(OP.BUILD_LIST, n)
        break
      }

      case 'Map': {
        const n = node.entries.length
        for (const { key, value } of node.entries) {
          compileNode(key)
          compileNode(value)
        }
        emit(OP.BUILD_MAP, n)
        break
      }

      case 'Call': {
        compileCall(node)
        break
      }

      case 'RCall': {
        compileRCall(node)
        break
      }

      case 'HasMacro': {
        // has(obj.field) — check field existence
        const select = node.expr  // Select node
        compileNode(select.object)
        const nameIdx = addConst(TAG_STRING, select.field)
        // a field the host gave as null is unset where null is no value of its type: has() reads it as .? would
        if (node.unsetNull) {
          emit(OP.OPT_SELECT, nameIdx)
          emit(OP.CALL, BUILTIN.OPT_UNSET_NULL, 1)
          emit(OP.OPT_HAS_VALUE)
        } else {
          emit(OP.HAS_FIELD, nameIdx)
        }
        break
      }

      case 'Comprehension': {
        compileComprehension(node)
        break
      }

      // the list filter and map build: made fresh by the VM, appended to in place, then read as a list
      case 'AccumList': {
        emit(OP.ACCUM_LIST)
        break
      }
      case 'Append': {
        compileNode(node.list)
        compileNode(node.elem)
        emit(OP.APPEND)
        break
      }
      case 'AccumDone': {
        compileNode(node.expr)
        emit(OP.ACCUM_DONE)
        break
      }
      case 'AccumMap': {
        emit(OP.ACCUM_MAP)
        break
      }
      case 'Insert': {
        compileNode(node.map)
        compileNode(node.key)
        compileNode(node.value)
        emit(OP.INSERT)
        break
      }
      // transformMapEntry's step: every entry of the map its expression gives
      case 'InsertAll': {
        compileNode(node.map)
        compileNode(node.entries)
        emit(OP.CALL, BUILTIN.MAP_INSERT_ALL, 2)
        break
      }

      default:
        throw new CompileError(`Unknown AST node type: '${node.type}'`)
    }
  }

  // ── Binary expression compilation ─────────────────────────────────────────

  function compileBinary(node) {
    const { op, left, right } = node

    // an operator registered for these operands calls its implementation
    if (node.overloadId !== undefined) {
      compileNode(left)
      compileNode(right)
      emit(OP.CALL, node.overloadId, 2)
      return
    }

    // Short-circuit: &&
    // Use JUMP_IF_FALSE_K (peek/keep) so 'false' stays on stack as result when jumping.
    // When LHS is error or true, fall through: evaluate RHS, then LOGICAL_AND combines
    // both values with CEL's commutative error semantics.
    if (op === '&&') {
      compileNode(left)
      const jumpFalse = emitJump(OP.JUMP_IF_FALSE_K)
      compileNode(right)
      emit(OP.LOGICAL_AND)
      patchJump(jumpFalse, instrs.length)
      return
    }

    // Short-circuit: ||
    // Use JUMP_IF_TRUE_K (peek/keep) so 'true' stays on stack as result when jumping.
    // When LHS is error or false, fall through: evaluate RHS, then LOGICAL_OR combines
    // both values with CEL's commutative error semantics.
    if (op === '||') {
      compileNode(left)
      const jumpTrue = emitJump(OP.JUMP_IF_TRUE_K)
      compileNode(right)
      emit(OP.LOGICAL_OR)
      patchJump(jumpTrue, instrs.length)
      return
    }

    // Constant folding for two numeric or bool literals
    const folded = tryFoldBinary(op, left, right)
    if (folded !== null) {
      emitFoldedConst(folded)
      // Record result kind so parent Binary can propagate typed-opcode emission
      // across folded sub-expressions (e.g. `1 + 2 * 3` where the inner mul folds).
      if (folded.tag === TAG_INT64)       resultKind.set(node, 'int')
      else if (folded.tag === TAG_UINT64) resultKind.set(node, 'uint')
      else if (folded.tag === TAG_DOUBLE) resultKind.set(node, 'double')
      return
    }

    // arithmetic the checker found to be of uints
    if (node.uint) {
      compileNode(left)
      compileNode(right)
      emit({ '+': OP.ADD_UINT, '-': OP.SUB_UINT, '*': OP.MUL_UINT, '/': OP.DIV_UINT, '%': OP.MOD_UINT }[op])
      return
    }

    // General binary: compile both operands then emit opcode.
    // When both operand numeric types are statically known, emit a typed
    // opcode that inlines the single relevant arithmetic branch in the VM,
    // eliminating the typeof-chain in celAdd/celMul.
    compileNode(left)
    compileNode(right)

    const lk = inferNumericType(left)
    const rk = inferNumericType(right)
    if (lk !== null && lk === rk) {
      if (op === '+' && lk === 'double') { emit(OP.ADD_DOUBLE); resultKind.set(node, 'double'); return }
      if (op === '*' && lk === 'double') { emit(OP.MUL_DOUBLE); resultKind.set(node, 'double'); return }
      if (op === '+' && lk === 'int')    { emit(OP.ADD_INT);    resultKind.set(node, 'int');    return }
    }

    emitBinaryOp(op)
  }

  function emitBinaryOp(op) {
    switch (op) {
      case '+':  emit(OP.ADD); break
      case '-':  emit(OP.SUB); break
      case '*':  emit(OP.MUL); break
      case '/':  emit(OP.DIV); break
      case '%':  emit(OP.MOD); break
      case '==': emit(OP.EQ);  break
      case '!=': emit(OP.NEQ); break
      case '<':  emit(OP.LT);  break
      case '<=': emit(OP.LE);  break
      case '>':  emit(OP.GT);  break
      case '>=': emit(OP.GE);  break
      case 'in': emit(OP.IN);  break
      default:
        throw new CompileError(`Unknown binary op: '${op}'`)
    }
  }

  // Try to fold two literal operands at compile time.
  // Returns a const-pool entry {tag, value} or null if not foldable.
  function tryFoldBinary(op, left, right) {
    // Both must be literals of compatible types
    const lv = litValue(left)
    const rv = litValue(right)
    if (lv === null || rv === null) return null

    // Only fold same-typed numerics (int op int, float op float) and comparisons/equality
    const lk = lv.tag
    const rk = rv.tag

    // Bool ops (== != only)
    if (lk === TAG_BOOL && rk === TAG_BOOL) {
      if (op === '==') return { tag: TAG_BOOL, value: lv.value === rv.value }
      if (op === '!=') return { tag: TAG_BOOL, value: lv.value !== rv.value }
      return null
    }

    // Null ops
    if (lk === TAG_NULL && rk === TAG_NULL) {
      if (op === '==') return { tag: TAG_BOOL, value: true }
      if (op === '!=') return { tag: TAG_BOOL, value: false }
      return null
    }

    // Int64 ops — defer to runtime if result overflows int64 range
    const INT64_MIN = -(2n ** 63n)
    const INT64_MAX = 2n ** 63n - 1n
    function foldInt(v) {
      if (v < INT64_MIN || v > INT64_MAX) return null  // overflow → defer to runtime
      return { tag: TAG_INT64, value: v }
    }

    if (lk === TAG_INT64 && rk === TAG_INT64) {
      const l = lv.value, r = rv.value
      switch (op) {
        case '+':  return foldInt(l + r)
        case '-':  return foldInt(l - r)
        case '*':  return foldInt(l * r)
        case '/': {
          if (r === 0n) return null // division by zero - let runtime handle
          return foldInt(l / r)
        }
        case '%': {
          if (r === 0n) return null
          return { tag: TAG_INT64, value: l % r }  // mod can't overflow if inputs are in range
        }
        case '==': return { tag: TAG_BOOL, value: l === r }
        case '!=': return { tag: TAG_BOOL, value: l !== r }
        case '<':  return { tag: TAG_BOOL, value: l < r }
        case '<=': return { tag: TAG_BOOL, value: l <= r }
        case '>':  return { tag: TAG_BOOL, value: l > r }
        case '>=': return { tag: TAG_BOOL, value: l >= r }
        default:   return null
      }
    }

    // Double ops
    if (lk === TAG_DOUBLE && rk === TAG_DOUBLE) {
      const l = lv.value, r = rv.value
      switch (op) {
        case '+':  return { tag: TAG_DOUBLE, value: l + r }
        case '-':  return { tag: TAG_DOUBLE, value: l - r }
        case '*':  return { tag: TAG_DOUBLE, value: l * r }
        case '/':  return { tag: TAG_DOUBLE, value: l / r }
        case '==': return { tag: TAG_BOOL, value: l === r }
        case '!=': return { tag: TAG_BOOL, value: l !== r }
        case '<':  return { tag: TAG_BOOL, value: l < r }
        case '<=': return { tag: TAG_BOOL, value: l <= r }
        case '>':  return { tag: TAG_BOOL, value: l > r }
        case '>=': return { tag: TAG_BOOL, value: l >= r }
        default:   return null
      }
    }

    // String equality; ordering is by code point, which the VM has
    if (lk === TAG_STRING && rk === TAG_STRING) {
      if (op === '==') return { tag: TAG_BOOL, value: lv.value === rv.value }
      if (op === '!=') return { tag: TAG_BOOL, value: lv.value !== rv.value }
      return null
    }

    return null
  }

  // Extract literal value from AST node (returns {tag, value} or null)
  function litValue(node) {
    switch (node.type) {
      case 'NullLit':   return { tag: TAG_NULL,   value: null }
      case 'BoolLit':   return { tag: TAG_BOOL,   value: node.value }
      case 'IntLit':    return { tag: TAG_INT64,  value: node.value }
      case 'UintLit':   return { tag: TAG_UINT64, value: node.value }
      case 'FloatLit':  return { tag: TAG_DOUBLE, value: node.value }
      case 'StringLit': return { tag: TAG_STRING, value: node.value }
      default:          return null
    }
  }

  function emitFoldedConst({ tag, value }) {
    const idx = addConst(tag, value)
    emit(OP.PUSH_CONST, idx)
  }

  // ── Ternary expression compilation ────────────────────────────────────────

  // A condition that is neither true nor false (an error, or no bool) takes neither branch: it is the result.
  //   cond; JUMP_IF_TRUE_K then; JUMP_IF_FALSE_K else; JUMP end   [the error stays]
  //   then: POP; <then>; JUMP end
  //   else: POP; <else>
  //   end:
  function compileTernary(node) {
    compileNode(node.cond)
    const jumpTrue = emitJump(OP.JUMP_IF_TRUE_K)
    const jumpFalse = emitJump(OP.JUMP_IF_FALSE_K)
    const jumpError = emitJump(OP.JUMP)
    patchJump(jumpTrue, instrs.length)
    emit(OP.POP)
    compileNode(node.then)
    const jumpEnd = emitJump(OP.JUMP)
    patchJump(jumpFalse, instrs.length)
    emit(OP.POP)
    compileNode(node.else)
    patchJump(jumpEnd, instrs.length)
    patchJump(jumpError, instrs.length)
  }

  // ── Global function call compilation ──────────────────────────────────────
  // The checker names a call: a qualified one by its whole name, a custom one by the id of its overload.

  function compileCall(node) {
    const { name, args } = node

    if (node.overloadId !== undefined) {
      for (const a of args) compileNode(a)
      emit(OP.CALL, node.overloadId, args.length)
      return
    }

    // size(x) → SIZE opcode
    if (name === 'size' && args.length === 1) {
      compileNode(args[0])
      emit(OP.SIZE)
      return
    }

    if (name === 'optional.none' && args.length === 0) {
      emit(OP.OPT_NONE)
      return
    }
    if (name === 'optional.of' && args.length === 1) {
      compileNode(args[0])
      emit(OP.OPT_OF)
      return
    }
    if ((name === 'optional.ofNonZero' || name === 'optional.ofNonZeroValue') && args.length === 1) {
      compileNode(args[0])
      emit(OP.OPT_OF_NON_ZERO)
      return
    }

    const builtinId = CALL_BUILTINS[name] ?? QUALIFIED_BUILTINS[name]
    if (builtinId === BUILTIN.MATH_SUM) {
      // the kind of number the checker found the list to hold, whose zero an empty list sums to
      compileNode(args[0])
      emit(OP.PUSH_CONST, addConst(TAG_INT64, BigInt(SUM_KINDS.indexOf(node.sumOf ?? 'dyn'))))
      emit(OP.CALL, builtinId, 2)
      if (node.asUint) emit(OP.AS_UINT)
      return
    }
    if (builtinId !== undefined) {
      for (const a of args) compileNode(a)
      // type() of a uint reads the mark on its argument; a bit function's uint result is marked after it
      if (node.asUint && name === 'type') emit(OP.AS_UINT)
      emit(OP.CALL, node.ofType ? BUILTIN.TYPE_OF_TYPE : builtinId, args.length)
      if (node.asUint && name !== 'type') emit(OP.AS_UINT)
      return
    }

    throw new CompileError(`Unknown function: '${name}'`)
  }

  // ── Method call compilation ────────────────────────────────────────────────

  function compileRCall(node) {
    const { receiver, method, args } = node

    if (node.overloadId !== undefined) {
      compileNode(receiver)
      for (const a of args) compileNode(a)
      emit(OP.CALL, node.overloadId, args.length + 1)
      return
    }

    // size() as method: list.size() / string.size() / map.size()
    if (method === 'size' && args.length === 0) {
      compileNode(receiver)
      emit(OP.SIZE)
      return
    }

    // x.hasValue() — optional has-value check
    if (method === 'hasValue' && args.length === 0) {
      compileNode(receiver)
      emit(OP.OPT_HAS_VALUE)
      return
    }

    // x.orValue(default) — optional unwrap
    if (method === 'orValue' && args.length === 1) {
      compileNode(receiver)
      compileNode(args[0])
      emit(OP.OPT_OR_VALUE)
      return
    }

    const builtinId = METHOD_BUILTINS[method]
    if (builtinId !== undefined) {
      compileNode(receiver)
      for (const a of args) compileNode(a)
      emit(OP.CALL, builtinId, args.length + 1)
      return
    }

    throw new CompileError(`Unknown method: '${method}'`)
  }

  // ── Comprehension compilation ──────────────────────────────────────────────
  //
  //   compile(iterRange)          [enclosing scope]
  //   ITER_INIT   end             [a range that is no list or map jumps to end as the result]
  //   compile(accuInit)           [enclosing scope]
  //   STORE_LOCAL accu
  //   loop:
  //   ITER_NEXT   done            [pushes the next element]
  //   STORE_LOCAL iter
  //   compile(loopCondition)      [none for `true`; `!x` is x and JUMP_IF_TRUE_K]
  //   JUMP_IF_FALSE_K exit
  //   POP
  //   compile(loopStep)           [a step `c ? x : accu` jumps to loop for false]
  //   STORE_LOCAL accu
  //   JUMP loop
  //   exit:
  //   POP                         [the kept false]
  //   done:
  //   ITER_POP
  //   compile(result)
  //   end:
  //
  // all and exists, a condition `accu` or `!accu` with a step `accu && x` or `accu || x` from a start it passes,
  // test the step's value in its place, which no longer short-circuits: `accu && x`, JUMP_IF_FALSE_K to an exit
  // that stores it. A loop over an empty list literal, which cel.bind is, runs no pass: it binds its accumulator
  // and no more.

  function compileComprehension(node) {
    const { iterVar, iterVar2, iterRange, accuVar, accuInit, loopCondition, loopStep, result } = node
    const passes = !(iterRange.type === 'List' && iterRange.elements.length === 0)

    let iterInit
    if (passes) {
      compileNode(iterRange)
      iterInit = emitJump(iterVar2 ? OP.ITER_INIT2 : OP.ITER_INIT)
    }
    compileNode(accuInit)

    // three slots a nesting level: the variable, the accumulator, and the second variable of a two-variable loop
    const iterSlot = compScopeStack.length * 3
    const accuSlot = iterSlot + 1
    const iter2Slot = iterSlot + 2
    const used = (iterVar2 ? iter2Slot : accuSlot) + 1
    if (used > localCount) localCount = used
    // the accumulator binds last, so a loop whose variable shares its name reads the accumulator
    const scope = new Map(iterVar2 ? [[iterVar, iterSlot], [iterVar2, iter2Slot]] : [[iterVar, iterSlot]])
    scope.set(accuVar, accuSlot)
    compScopeStack.push(scope)

    emit(OP.STORE_LOCAL, accuSlot)
    if (passes) {
      const loopStart = instrs.length
      const iterNext = emitJump(iterVar2 ? OP.ITER_NEXT2 : OP.ITER_NEXT)
      if (node.adaptValue !== undefined) emitAdapt(node.adaptValue)
      if (iterVar2) emit(OP.STORE_LOCAL, iter2Slot)
      emit(OP.STORE_LOCAL, iterSlot)
      const isAccu = (n) => n.type === 'Ident' && n.name === accuVar
      const negated = loopCondition.type === 'Unary' && loopCondition.op === '!'
      const and = loopStep.op === '&&'
      const decides = loopStep.type === 'Binary' && (and || loopStep.op === '||') && isAccu(loopStep.left) &&
        (and ? isAccu(loopCondition) : negated && isAccu(loopCondition.operand)) &&
        accuInit.type === 'BoolLit' && accuInit.value === and
      if (decides) {
        compileNode(loopStep.left)
        compileNode(loopStep.right)
        emit(and ? OP.LOGICAL_AND : OP.LOGICAL_OR)
        const jumpExit = emitJump(and ? OP.JUMP_IF_FALSE_K : OP.JUMP_IF_TRUE_K)
        emit(OP.STORE_LOCAL, accuSlot)
        patchJump(emitJump(OP.JUMP), loopStart)
        patchJump(jumpExit, instrs.length)
        emit(OP.STORE_LOCAL, accuSlot)
      } else {
        let jumpExit = -1
        if (loopCondition.type !== 'BoolLit' || loopCondition.value !== true) {
          compileNode(negated ? loopCondition.operand : loopCondition)
          jumpExit = emitJump(negated ? OP.JUMP_IF_TRUE_K : OP.JUMP_IF_FALSE_K)
          emit(OP.POP)
        }
        if (loopStep.type === 'Ternary' && isAccu(loopStep.else)) {
          compileNode(loopStep.cond)
          const jumpTrue = emitJump(OP.JUMP_IF_TRUE_K)
          const jumpFalse = emitJump(OP.JUMP_IF_FALSE_K)
          const jumpError = emitJump(OP.JUMP)
          patchJump(jumpTrue, instrs.length)
          emit(OP.POP)
          compileNode(loopStep.then)
          patchJump(jumpError, instrs.length)
          emit(OP.STORE_LOCAL, accuSlot)
          patchJump(emitJump(OP.JUMP), loopStart)
          patchJump(jumpFalse, instrs.length)
          emit(OP.POP)
        } else {
          compileNode(loopStep)
          emit(OP.STORE_LOCAL, accuSlot)
        }
        patchJump(emitJump(OP.JUMP), loopStart)
        if (jumpExit >= 0) {
          patchJump(jumpExit, instrs.length)
          emit(OP.POP)
        }
      }
      patchJump(iterNext, instrs.length)
      if (loopBodies !== null) loopBodies.set(node, instrs[iterNext].operands[0])
      emit(OP.ITER_POP)
    }
    compileNode(result)
    if (passes) patchJump(iterInit, instrs.length)

    compScopeStack.pop()
  }

  // ── 6. Compile root node + emit RETURN ────────────────────────────────────

  compileNode(ast)
  emit(OP.RETURN)

  // every operand must fit its width in the bytecode, or it would wrap there: a call of 256 arguments, a list
  // literal of 65,536 elements, a constant pool past 65,536 or a jump across 32,768 instructions
  for (const { op, operands } of instrs) {
    if (op === OP.CALL) {
      if (operands[1] > 0xFF) throw new CompileError(`a call takes 255 arguments at most, got ${operands[1]}`)
    } else if (operands.length > 0) {
      const v = operands[0]
      const signed = op === OP.JUMP || op === OP.JUMP_IF_FALSE || op === OP.JUMP_IF_TRUE ||
        op === OP.JUMP_IF_FALSE_K || op === OP.JUMP_IF_TRUE_K || op === OP.ITER_INIT ||
        op === OP.ITER_NEXT || op === OP.ITER_INIT2 || op === OP.ITER_NEXT2 || op === OP.OPT_CHAIN
      if (signed ? v < -0x8000 || v > 0x7FFF : v < 0 || v > 0xFFFF) {
        throw new CompileError('expression too large for bytecode: an operand does not fit its width')
      }
    }
  }

  return {
    consts,
    varTable,
    localCount,
    instrs,
    debugInfo: emitDebug ? debugEntries : null,
  }
}
