/**
 * CEL-VM bytecode binary encode/decode module.
 *
 * Binary format:
 *   [magic u16][version u8][flags u8]
 *   [const pool: count u16, entries...]
 *   [var table: count u16, entries...]
 *   [instructions: count u32, entries...]
 *   [debug info (optional, flag bit 0): count u32, entries...]
 *   [checksum u32 Adler-32]
 */

export class BytecodeError extends Error {
  constructor(msg) {
    super(msg)
    this.name = 'BytecodeError'
  }
}

// ---------------------------------------------------------------------------
// Opcode table
// ---------------------------------------------------------------------------

export const OP = {
  PUSH_CONST: 0, LOAD_VAR: 1, POP: 2, RETURN: 3,
  JUMP: 4, JUMP_IF_FALSE_K: 7, JUMP_IF_TRUE_K: 8,
  ADD: 9, SUB: 10, MUL: 11, DIV: 12, MOD: 13, NEG: 15,
  EQ: 16, NEQ: 17, LT: 18, LE: 19, GT: 20, GE: 21,
  NOT: 22,
  BUILD_LIST: 24, BUILD_MAP: 25, INDEX: 26, IN: 27,
  SELECT: 28, HAS_FIELD: 29, CALL: 30, SIZE: 31,
  ITER_INIT: 32, ITER_NEXT: 33, ITER_POP: 34, LOAD_LOCAL: 35, STORE_LOCAL: 36,
  OPT_SELECT: 37, OPT_NONE: 38, OPT_OF: 39, OPT_OR_VALUE: 40, OPT_CHAIN: 41,
  LOGICAL_AND: 42, LOGICAL_OR: 43, OPT_INDEX: 44, OPT_HAS_VALUE: 45, OPT_OF_NON_ZERO: 46,
  ADD_DOUBLE: 47, MUL_DOUBLE: 48, ADD_INT: 49,
  LOAD_VAR_OR_TYPE: 50, OPT_ELEMENT: 51,
  ADD_UINT: 52, SUB_UINT: 53, MUL_UINT: 54, DIV_UINT: 55, MOD_UINT: 56, AS_UINT: 57,
  ACCUM_LIST: 58, ACCUM_DONE: 60,
  ITER_INIT2: 61, ITER_NEXT2: 62, ACCUM_MAP: 63, INSERT: 64,
  // a value the host gave, read as the type it was declared: 0 a decimal, 1 a timestamp, 2 a duration, 3 + n a type
  // that holds them, whose name is the string constant n (list<decimal>, optional<timestamp>)
  ADAPT: 65,
  // the ends of a loop's pass, each with the accumulator's slot: LOOP_AND and LOOP_OR take all's and exists's
  // step and leave the loop once it is decided, LOOP_IF passes to the next element unless the test is true,
  // LOOP_STORE and LOOP_APPEND store the step or append it, and each jumps back to ITER_NEXT
  LOOP_AND: 66, LOOP_OR: 67, LOOP_IF: 68, LOOP_STORE: 69, LOOP_APPEND: 70,
};

const MAX_OP = Math.max(...Object.values(OP));
// an opcode no longer made (JUMP_IF_FALSE 5, JUMP_IF_TRUE 6, POW 14, XOR 23, APPEND 59) is no opcode at all
const KNOWN_OPS = new Set(Object.values(OP));

// What each opcode pops and pushes; BUILD_LIST, BUILD_MAP and CALL pop as their operand says, and the
// jumps' targets are reached at the depth their branch leaves (see verifyStack).
const POPS = new Int8Array(MAX_OP + 1);
const PUSHES = new Int8Array(MAX_OP + 1);
for (const [ops, pops, pushes] of [
  [[OP.PUSH_CONST, OP.LOAD_VAR, OP.LOAD_VAR_OR_TYPE, OP.LOAD_LOCAL, OP.OPT_NONE, OP.ACCUM_LIST, OP.ACCUM_MAP], 0, 1],
  [[OP.POP, OP.STORE_LOCAL, OP.ITER_POP, OP.RETURN, OP.LOOP_AND, OP.LOOP_OR, OP.LOOP_IF, OP.LOOP_STORE, OP.LOOP_APPEND], 1, 0],
  [[OP.JUMP], 0, 0],
  [[OP.JUMP_IF_FALSE_K, OP.JUMP_IF_TRUE_K, OP.NEG, OP.NOT, OP.SELECT, OP.HAS_FIELD, OP.SIZE, OP.ITER_INIT, OP.ITER_INIT2,
    OP.OPT_SELECT, OP.OPT_OF, OP.OPT_CHAIN, OP.OPT_HAS_VALUE, OP.OPT_OF_NON_ZERO, OP.OPT_ELEMENT, OP.AS_UINT,
    OP.ACCUM_DONE, OP.ADAPT], 1, 1],
  [[OP.ADD, OP.SUB, OP.MUL, OP.DIV, OP.MOD, OP.EQ, OP.NEQ, OP.LT, OP.LE, OP.GT, OP.GE,
    OP.INDEX, OP.IN, OP.OPT_OR_VALUE, OP.LOGICAL_AND, OP.LOGICAL_OR, OP.OPT_INDEX,
    OP.ADD_DOUBLE, OP.MUL_DOUBLE, OP.ADD_INT,
    OP.ADD_UINT, OP.SUB_UINT, OP.MUL_UINT, OP.DIV_UINT, OP.MOD_UINT], 2, 1],
  [[OP.INSERT], 3, 1],
  [[OP.ITER_NEXT, OP.ITER_NEXT2], 1, 1],
]) {
  for (const op of ops) { POPS[op] = pops; PUSHES[op] = pushes; }
}

/**
 * Walk every path of a program and check that the stack never runs below the depth an evaluation starts at,
 * that two paths meet at one depth, and that every path ends in RETURN. A program that passes reads no slot
 * it did not write, so nothing of an earlier evaluation. Returns the deepest the stack goes.
 */
function verifyStack(opcodes, operands) {
  const n = opcodes.length;
  const depthAt = new Int32Array(n).fill(-1);
  const work = [];
  let deepest = 0;
  const reach = (i, depth) => {
    if (i >= n) throw new BytecodeError('CEL bytecode runs past its end without RETURN');
    if (depthAt[i] === -1) { depthAt[i] = depth; work.push(i); }
    else if (depthAt[i] !== depth) throw new BytecodeError(`Stack depths ${depthAt[i]} and ${depth} meet at instruction ${i}`);
  };
  if (n === 0) throw new BytecodeError('CEL bytecode has no instructions');
  reach(0, 0);
  while (work.length > 0) {
    const i = work.pop();
    const op = opcodes[i];
    const operand = operands[i];
    const depth = depthAt[i];
    let pops = POPS[op];
    let pushes = PUSHES[op];
    if (op === OP.BUILD_LIST) { pops = operand; pushes = 1; }
    else if (op === OP.BUILD_MAP) { pops = operand * 2; pushes = 1; }
    else if (op === OP.CALL) { pops = operand & 0xFFFF; pushes = 1; }
    if (depth < pops) throw new BytecodeError(`Stack underflow at instruction ${i}`);
    const after = depth - pops + pushes;
    if (after > deepest) deepest = after;
    switch (op) {
      case OP.RETURN:
        break;
      case OP.JUMP:
        reach(i + 1 + operand, after);
        break;
      case OP.LOOP_STORE:
      case OP.LOOP_APPEND:
        reach(i + 1 + (operand >> 16), after);
        break;
      default:
        if (SIGNED_OPERAND[op]) reach(i + 1 + (OPERAND_WIDTH[op] === 4 ? operand >> 16 : operand), after);
        reach(i + 1, after);
    }
  }
  return deepest;
}

// ---------------------------------------------------------------------------
// Builtin function IDs
// ---------------------------------------------------------------------------

export const BUILTIN = {
  STRING_CONTAINS: 0, STRING_STARTS_WITH: 1,
  STRING_ENDS_WITH: 2, STRING_SUBSTRING: 3,
  STRING_INDEX_OF: 4, STRING_SPLIT: 5,
  STRING_LOWER_ASCII: 6, STRING_UPPER_ASCII: 7,
  STRING_TRIM: 8, STRING_MATCHES: 9,
  STRING_REPLACE: 10, STRING_JOIN: 11,
  TO_INT: 20, TO_UINT: 21, TO_DOUBLE: 22,
  TO_STRING: 23, TO_BOOL: 24, TO_BYTES: 25,
  TYPE_OF: 26,
  TIMESTAMP: 30, DURATION: 31,
  GET_FULL_YEAR: 32, GET_MONTH: 33, GET_DAY: 34,
  GET_HOURS: 35, GET_MINUTES: 36, GET_SECONDS: 37,
  GET_DATE: 38, GET_DAY_OF_WEEK: 39,
  MATH_ABS: 42,
  GET_DAY_OF_YEAR: 43, GET_MILLISECONDS: 44,
  DYN: 45,
  MATH_GREATEST: 46, MATH_LEAST: 47,
  STRING_CHAR_AT: 48, STRING_LAST_INDEX_OF: 49,
  STRINGS_QUOTE: 50,
  MATH_CEIL: 51, MATH_FLOOR: 52, MATH_ROUND: 53, MATH_TRUNC: 54,
  MATH_SIGN: 55, MATH_IS_NAN: 56, MATH_IS_INF: 57, MATH_IS_FINITE: 58,
  MATH_BIT_AND: 59, MATH_BIT_OR: 60, MATH_BIT_XOR: 61, MATH_BIT_NOT: 62,
  MATH_BIT_SHIFT_LEFT: 63, MATH_BIT_SHIFT_RIGHT: 64,
  STRING_FORMAT: 65,
  OPT_VALUE: 66, OPT_OR: 67, STRING_REVERSE: 68,
  BASE64_ENCODE: 69, BASE64_DECODE: 70,
  MATH_SQRT: 71, LIST_SLICE: 72, LIST_SORT: 73, LIST_DISTINCT: 74, LIST_FLATTEN: 75, LISTS_RANGE: 76,
  SETS_CONTAINS: 77, SETS_EQUIVALENT: 78, SETS_INTERSECTS: 79, SORT_BY_KEYS: 80,
  TO_DECIMAL: 81, IS_DECIMAL: 82, TYPE_OF_TYPE: 83, NOT_DECIMAL: 84, OPT_UNSET_NULL: 85, LIST_FIRST: 86, LIST_LAST: 87, MATH_SUM: 88,
  LIST_HAS_ONLY: 89, OPT_UNWRAP: 90, BASE64_ENCODE_URL: 91, BASE64_DECODE_URL: 92, MAP_INSERT_ALL: 93,
  REGEX_REPLACE: 94, REGEX_EXTRACT: 95, REGEX_EXTRACT_ALL: 96,
};

// The arguments each built-in takes, its receiver counted, at least and at most: no CALL reads below its own
const BUILTIN_ARITY = new Map([
  [BUILTIN.STRING_CONTAINS, [2, 2]], [BUILTIN.STRING_STARTS_WITH, [2, 2]], [BUILTIN.STRING_ENDS_WITH, [2, 2]],
  [BUILTIN.STRING_SUBSTRING, [2, 3]], [BUILTIN.STRING_INDEX_OF, [2, 3]], [BUILTIN.STRING_SPLIT, [2, 3]],
  [BUILTIN.STRING_LOWER_ASCII, [1, 1]], [BUILTIN.STRING_UPPER_ASCII, [1, 1]], [BUILTIN.STRING_TRIM, [1, 1]],
  [BUILTIN.STRING_MATCHES, [2, 2]], [BUILTIN.STRING_REPLACE, [3, 4]], [BUILTIN.STRING_JOIN, [1, 2]],
  [BUILTIN.TO_INT, [1, 1]], [BUILTIN.TO_UINT, [1, 1]], [BUILTIN.TO_DOUBLE, [1, 1]], [BUILTIN.TO_STRING, [1, 1]],
  [BUILTIN.TO_BOOL, [1, 1]], [BUILTIN.TO_BYTES, [1, 1]], [BUILTIN.TYPE_OF, [1, 1]],
  [BUILTIN.TIMESTAMP, [1, 1]], [BUILTIN.DURATION, [1, 1]],
  [BUILTIN.GET_FULL_YEAR, [1, 2]], [BUILTIN.GET_MONTH, [1, 2]], [BUILTIN.GET_DAY, [1, 2]],
  [BUILTIN.GET_HOURS, [1, 2]], [BUILTIN.GET_MINUTES, [1, 2]], [BUILTIN.GET_SECONDS, [1, 2]],
  [BUILTIN.GET_DATE, [1, 2]], [BUILTIN.GET_DAY_OF_WEEK, [1, 2]], [BUILTIN.GET_DAY_OF_YEAR, [1, 2]],
  [BUILTIN.GET_MILLISECONDS, [1, 2]],
  [BUILTIN.MATH_ABS, [1, 1]], [BUILTIN.DYN, [1, 1]],
  [BUILTIN.MATH_GREATEST, [1, 255]], [BUILTIN.MATH_LEAST, [1, 255]],
  [BUILTIN.STRING_CHAR_AT, [2, 2]], [BUILTIN.STRING_LAST_INDEX_OF, [2, 3]], [BUILTIN.STRINGS_QUOTE, [1, 1]],
  [BUILTIN.MATH_CEIL, [1, 1]], [BUILTIN.MATH_FLOOR, [1, 1]], [BUILTIN.MATH_ROUND, [1, 1]], [BUILTIN.MATH_TRUNC, [1, 1]],
  [BUILTIN.MATH_SIGN, [1, 1]], [BUILTIN.MATH_IS_NAN, [1, 1]], [BUILTIN.MATH_IS_INF, [1, 1]], [BUILTIN.MATH_IS_FINITE, [1, 1]],
  [BUILTIN.MATH_BIT_AND, [2, 2]], [BUILTIN.MATH_BIT_OR, [2, 2]], [BUILTIN.MATH_BIT_XOR, [2, 2]], [BUILTIN.MATH_BIT_NOT, [1, 1]],
  [BUILTIN.MATH_BIT_SHIFT_LEFT, [2, 2]], [BUILTIN.MATH_BIT_SHIFT_RIGHT, [2, 2]],
  [BUILTIN.STRING_FORMAT, [2, 2]], [BUILTIN.OPT_VALUE, [1, 1]], [BUILTIN.OPT_OR, [2, 2]], [BUILTIN.STRING_REVERSE, [1, 1]],
  [BUILTIN.BASE64_ENCODE, [1, 1]], [BUILTIN.BASE64_DECODE, [1, 1]],
  [BUILTIN.MATH_SQRT, [1, 1]], [BUILTIN.LIST_SLICE, [3, 3]], [BUILTIN.LIST_SORT, [1, 1]], [BUILTIN.LIST_DISTINCT, [1, 1]],
  [BUILTIN.LIST_FLATTEN, [1, 2]], [BUILTIN.LISTS_RANGE, [1, 1]], [BUILTIN.SETS_CONTAINS, [2, 2]],
  [BUILTIN.SETS_EQUIVALENT, [2, 2]], [BUILTIN.SETS_INTERSECTS, [2, 2]], [BUILTIN.SORT_BY_KEYS, [2, 2]],
  [BUILTIN.TO_DECIMAL, [1, 1]], [BUILTIN.IS_DECIMAL, [1, 1]], [BUILTIN.TYPE_OF_TYPE, [1, 1]], [BUILTIN.NOT_DECIMAL, [1, 1]], [BUILTIN.OPT_UNSET_NULL, [1, 1]], [BUILTIN.LIST_FIRST, [1, 1]], [BUILTIN.LIST_LAST, [1, 1]], [BUILTIN.MATH_SUM, [2, 2]],
  [BUILTIN.LIST_HAS_ONLY, [2, 2]], [BUILTIN.OPT_UNWRAP, [1, 1]], [BUILTIN.BASE64_ENCODE_URL, [1, 1]], [BUILTIN.BASE64_DECODE_URL, [1, 1]], [BUILTIN.MAP_INSERT_ALL, [2, 2]],
  [BUILTIN.REGEX_REPLACE, [3, 4]], [BUILTIN.REGEX_EXTRACT, [2, 2]], [BUILTIN.REGEX_EXTRACT_ALL, [2, 2]],
]);

// ---------------------------------------------------------------------------
// Const tag values
// ---------------------------------------------------------------------------

const TAG_NULL   = 0;
const TAG_BOOL   = 1;
const TAG_INT64  = 2;
const TAG_UINT64 = 3;
const TAG_DOUBLE = 4;
const TAG_STRING = 5;
const TAG_BYTES  = 6;

// ---------------------------------------------------------------------------
// Opcode operand widths (bytes)
//   0 = no operands
//   2 = one u16 or i16 operand
//   3 = u16 + u8 (CALL only)
//   4 = i16 jump + u16 local slot (ITER_NEXT, ITER_NEXT2 and the LOOP_ ends of a pass)
// ---------------------------------------------------------------------------

const OPERAND_WIDTH = new Uint8Array(128);
// 2-byte unsigned operands
for (const op of [
  OP.PUSH_CONST, OP.LOAD_VAR, OP.LOAD_VAR_OR_TYPE, OP.SELECT, OP.HAS_FIELD,
  OP.OPT_SELECT, OP.LOAD_LOCAL, OP.STORE_LOCAL, OP.BUILD_LIST, OP.BUILD_MAP, OP.ADAPT,
]) {
  OPERAND_WIDTH[op] = 2;
}
// 2-byte signed operands
for (const op of [
  OP.JUMP, OP.JUMP_IF_FALSE_K, OP.JUMP_IF_TRUE_K, OP.ITER_INIT, OP.ITER_INIT2, OP.OPT_CHAIN,
]) {
  OPERAND_WIDTH[op] = 2;
}
// 3-byte: CALL (u16 builtin_id + u8 argc)
OPERAND_WIDTH[OP.CALL] = 3;
// 4-byte: one i32 of the jump << 16 | the slot
for (const op of [OP.ITER_NEXT, OP.ITER_NEXT2, OP.LOOP_AND, OP.LOOP_OR, OP.LOOP_IF, OP.LOOP_STORE, OP.LOOP_APPEND]) {
  OPERAND_WIDTH[op] = 4;
}

// ---------------------------------------------------------------------------
// Signed vs unsigned: which 2-byte operands are signed i16
// ---------------------------------------------------------------------------

const SIGNED_OPERAND = new Uint8Array(128);
for (const op of [
  OP.JUMP, OP.JUMP_IF_FALSE_K, OP.JUMP_IF_TRUE_K, OP.ITER_INIT, OP.ITER_NEXT, OP.ITER_INIT2, OP.ITER_NEXT2, OP.OPT_CHAIN,
  OP.LOOP_AND, OP.LOOP_OR, OP.LOOP_IF, OP.LOOP_STORE, OP.LOOP_APPEND,
]) {
  SIGNED_OPERAND[op] = 1;
}

// ---------------------------------------------------------------------------
// Magic / version constants
// ---------------------------------------------------------------------------

const MAGIC   = 0x4345; // "CE"
const VERSION = 3;
const FLAG_DEBUG = 0x01;

// ---------------------------------------------------------------------------
// Adler-32 checksum
// ---------------------------------------------------------------------------

function adler32(bytes) {
  const MOD_ADLER = 65521;
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD_ADLER;
    b = (b + a)        % MOD_ADLER;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Dynamic buffer for encoding
// ---------------------------------------------------------------------------

class ByteWriter {
  constructor() {
    this._chunks = [];
    this._len = 0;
  }

  _reserve(n) {
    const buf = new Uint8Array(n);
    this._chunks.push(buf);
    this._len += n;
    return buf;
  }

  writeU8(v) {
    const b = this._reserve(1);
    b[0] = v & 0xff;
  }

  writeU16(v) {
    const b = this._reserve(2);
    const view = new DataView(b.buffer);
    view.setUint16(0, v, false); // big-endian
  }

  writeI16(v) {
    const b = this._reserve(2);
    const view = new DataView(b.buffer);
    view.setInt16(0, v, false); // big-endian
  }

  writeU32(v) {
    const b = this._reserve(4);
    const view = new DataView(b.buffer);
    view.setUint32(0, v >>> 0, false);
  }

  writeBigInt64(v) {
    const b = this._reserve(8);
    const view = new DataView(b.buffer);
    view.setBigInt64(0, BigInt(v), false);
  }

  writeBigUint64(v) {
    const b = this._reserve(8);
    const view = new DataView(b.buffer);
    view.setBigUint64(0, BigInt(v), false);
  }

  writeF64(v) {
    const b = this._reserve(8);
    const view = new DataView(b.buffer);
    view.setFloat64(0, v, false);
  }

  writeBytes(arr) {
    const b = this._reserve(arr.length);
    b.set(arr);
  }

  toUint8Array() {
    const out = new Uint8Array(this._len);
    let offset = 0;
    for (const chunk of this._chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// encode(program) → Uint8Array
// ---------------------------------------------------------------------------

/**
 * Encode a compiled CEL program to a Uint8Array.
 *
 * @param {object} program
 * @param {Array<{tag: number, value: *}>} program.consts  - constant pool entries
 * @param {string[]}                       program.varTable - variable names in activation order
 * @param {Array<{op: number, operands: number[]}>} program.instrs - instructions
 * @param {Array<{line: number, col: number}>|null} program.debugInfo - optional debug info
 * @returns {Uint8Array}
 */
export function encode(program) {
  const { consts, varTable, instrs, debugInfo } = program;
  const hasDebug = Array.isArray(debugInfo) && debugInfo.length > 0;

  const w = new ByteWriter();

  // --- Header ---
  w.writeU16(MAGIC);
  w.writeU8(VERSION);
  w.writeU8(hasDebug ? FLAG_DEBUG : 0x00);

  // --- Const pool ---
  w.writeU16(consts.length);
  for (const c of consts) {
    w.writeU8(c.tag);
    switch (c.tag) {
      case TAG_NULL:
        // no payload
        break;
      case TAG_BOOL:
        w.writeU8(c.value ? 1 : 0);
        break;
      case TAG_INT64:
        w.writeBigInt64(c.value);
        break;
      case TAG_UINT64:
        w.writeBigUint64(c.value);
        break;
      case TAG_DOUBLE:
        w.writeF64(c.value);
        break;
      case TAG_STRING: {
        const encoded = new TextEncoder().encode(c.value);
        w.writeU32(encoded.length);
        w.writeBytes(encoded);
        break;
      }
      case TAG_BYTES: {
        const bytes = c.value instanceof Uint8Array ? c.value : new Uint8Array(c.value);
        w.writeU32(bytes.length);
        w.writeBytes(bytes);
        break;
      }
      default:
        throw new BytecodeError(`Unknown const tag: ${c.tag}`);
    }
  }

  // --- Var table ---
  w.writeU16(varTable.length);
  for (const name of varTable) {
    const encoded = new TextEncoder().encode(name);
    w.writeU32(encoded.length);
    w.writeBytes(encoded);
  }

  // --- Instructions ---
  w.writeU32(instrs.length);
  for (const instr of instrs) {
    const { op, operands } = instr;
    w.writeU8(op);
    const width = OPERAND_WIDTH[op] ?? 0;
    if (width === 0) {
      // no operands
    } else if (width === 2) {
      if (SIGNED_OPERAND[op]) {
        w.writeI16(operands[0]);
      } else {
        w.writeU16(operands[0]);
      }
    } else if (width === 3) {
      // CALL: u16 builtin_id + u8 argc
      w.writeU16(operands[0]);
      w.writeU8(operands[1]);
    } else if (width === 4) {
      w.writeI16(operands[0]);
      w.writeU16(operands[1]);
    }
  }

  // --- Debug info ---
  if (hasDebug) {
    w.writeU32(debugInfo.length);
    for (const { line, col } of debugInfo) {
      w.writeU16(line);
      w.writeU16(col);
    }
  }

  // --- Checksum ---
  const body = w.toUint8Array();
  const checksum = adler32(body);

  // Append checksum as 4 bytes
  const final = new Uint8Array(body.length + 4);
  final.set(body);
  const view = new DataView(final.buffer);
  view.setUint32(body.length, checksum, false);

  return final;
}

// ---------------------------------------------------------------------------
// decode(bytes) → program
// ---------------------------------------------------------------------------

/**
 * Decode a Uint8Array back to a program object.
 * Every operand is checked against what it refers to, so a program that decodes cannot read past its pools or jump out of itself.
 *
 * @param {Uint8Array} bytes
 * @returns {{ consts: Array, constUintFlags: Uint8Array, hasUintConsts: boolean, varTable: string[], localCount: number, maxStack: number, opcodes: Uint8Array, operands: Int32Array, debugInfo: Array|null, cost: number }}
 */
export function decode(bytes) {
  try {
    return decodeChecked(bytes);
  } catch (e) {
    // a body that ends before its counts say: the DataView reads past it
    if (e instanceof RangeError) throw new BytecodeError(`CEL bytecode is truncated: ${e.message}`);
    throw e;
  }
}

function decodeChecked(bytes) {
  // Verify checksum
  const bodyLen = bytes.length - 4;
  if (bodyLen < 4) throw new BytecodeError('CEL bytecode too short');

  const storedChecksum = new DataView(bytes.buffer, bytes.byteOffset + bodyLen, 4).getUint32(0, false);
  const bodyBytes = bytes.subarray(0, bodyLen);
  const computedChecksum = adler32(bodyBytes);
  if (storedChecksum !== computedChecksum) {
    throw new BytecodeError(`CEL bytecode checksum mismatch: expected 0x${computedChecksum.toString(16)}, got 0x${storedChecksum.toString(16)}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;

  function readU8()  { return view.getUint8(pos++); }
  function readU16() { const v = view.getUint16(pos, false); pos += 2; return v; }
  function readI16() { const v = view.getInt16(pos, false);  pos += 2; return v; }
  function readU32() { const v = view.getUint32(pos, false); pos += 4; return v; }
  function readBigInt64()  { const v = view.getBigInt64(pos, false);  pos += 8; return v; }
  function readBigUint64() { const v = view.getBigUint64(pos, false); pos += 8; return v; }
  function readF64() { const v = view.getFloat64(pos, false); pos += 8; return v; }
  function readBytes(n) {
    const slice = bytes.subarray(pos, pos + n);
    pos += n;
    return slice;
  }

  // --- Header ---
  const magic = readU16();
  if (magic !== MAGIC) throw new BytecodeError(`Invalid CEL magic: 0x${magic.toString(16)}`);
  const version = readU8();
  if (version !== VERSION) throw new BytecodeError(`Unsupported CEL bytecode version: ${version}`);
  const flags = readU8();
  const hasDebug = (flags & FLAG_DEBUG) !== 0;

  // --- Const pool (tagless: raw values + parallel uint-flag Uint8Array) ---
  const constCount = readU16();
  const consts = new Array(constCount);
  const constUintFlags = new Uint8Array(constCount);
  let hasUintConsts = false;
  // a string constant keeps a leading U+FEFF
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  for (let i = 0; i < constCount; i++) {
    const tag = readU8();
    switch (tag) {
      case TAG_NULL:
        consts[i] = null;
        break;
      case TAG_BOOL:
        consts[i] = readU8() !== 0;
        break;
      case TAG_INT64:
        consts[i] = readBigInt64();
        break;
      case TAG_UINT64:
        consts[i] = readBigUint64();
        constUintFlags[i] = 1;
        hasUintConsts = true;
        break;
      case TAG_DOUBLE:
        consts[i] = readF64();
        break;
      case TAG_STRING: {
        const len = readU32();
        const raw = readBytes(len);
        consts[i] = decoder.decode(raw);
        break;
      }
      case TAG_BYTES: {
        const len = readU32();
        const raw = readBytes(len);
        consts[i] = new Uint8Array(raw);
        break;
      }
      default:
        throw new BytecodeError(`Unknown const tag: ${tag} at byte ${pos}`);
    }
  }

  // --- Var table ---
  const varCount = readU16();
  const varTable = [];
  for (let i = 0; i < varCount; i++) {
    const len = readU32();
    const raw = readBytes(len);
    varTable.push(decoder.decode(raw));
  }

  // --- Instructions (flat typed arrays for monomorphic VM dispatch) ---
  const instrCount = readU32();
  // every instruction takes a byte at least: a count past what is left is a lie, not a size to allocate
  if (instrCount > bodyLen - pos) throw new BytecodeError(`CEL bytecode claims ${instrCount} instructions in ${bodyLen - pos} bytes`);
  const opcodes = new Uint8Array(instrCount);
  const instrOperands = new Int32Array(instrCount);
  for (let i = 0; i < instrCount; i++) {
    const op = readU8();
    if (!KNOWN_OPS.has(op)) throw new BytecodeError(`Unknown opcode ${op} at instruction ${i}`);
    opcodes[i] = op;
    const width = OPERAND_WIDTH[op];
    if (width === 2) {
      instrOperands[i] = SIGNED_OPERAND[op] ? readI16() : readU16();
    } else if (width === 3) {
      // CALL: bit-pack builtinId (u16) and argc (u8) into one i32
      instrOperands[i] = (readU16() << 16) | readU8();
    } else if (width === 4) {
      instrOperands[i] = (readI16() << 16) | readU16();
    }
  }

  // --- Debug info ---
  let debugInfo = null;
  if (hasDebug) {
    const debugCount = readU32();
    if (debugCount * 4 > bodyLen - pos) throw new BytecodeError(`CEL bytecode claims ${debugCount} debug entries in ${bodyLen - pos} bytes`);
    debugInfo = [];
    for (let i = 0; i < debugCount; i++) {
      const line = readU16();
      const col  = readU16();
      debugInfo.push({ line, col });
    }
  }

  return assemble(consts, constUintFlags, hasUintConsts, varTable, opcodes, instrOperands, debugInfo);
}

/**
 * The program the VM runs, made of the compiler's output as decode() would make it of its bytes, without writing
 * them: env.program(), env.run() and env.check() need no bytes, and encoding and decoding took a third of a compile.
 *
 * @param {{ consts: Array<{ tag: number, value: * }>, varTable: string[], instrs: Array<{ op: number, operands: number[] }>, debugInfo: Array|null }} compiled
 */
export function link(compiled) {
  const { instrs } = compiled;
  const consts = new Array(compiled.consts.length);
  const constUintFlags = new Uint8Array(consts.length);
  let hasUintConsts = false;
  for (let i = 0; i < consts.length; i++) {
    const { tag, value } = compiled.consts[i];
    if (tag === TAG_UINT64) { constUintFlags[i] = 1; hasUintConsts = true; }
    // as the bytes carry them: a string as UTF-8, its lone surrogates replaced
    consts[i] = tag === TAG_STRING ? (value.isWellFormed() ? value : value.toWellFormed())
      : tag === TAG_BYTES ? new Uint8Array(value)
        : tag === TAG_NULL ? null
          : value;
  }
  const opcodes = new Uint8Array(instrs.length);
  const operands = new Int32Array(instrs.length);
  for (let i = 0; i < instrs.length; i++) {
    const { op, operands: o } = instrs[i];
    opcodes[i] = op;
    const width = OPERAND_WIDTH[op];
    if (width === 2) operands[i] = o[0];
    else if (width >= 3) operands[i] = (o[0] << 16) | o[1];
  }
  const debugInfo = Array.isArray(compiled.debugInfo) && compiled.debugInfo.length > 0 ? compiled.debugInfo : null;
  return assemble(consts, constUintFlags, hasUintConsts, [...compiled.varTable], opcodes, operands, debugInfo);
}

// Every operand checked against what it refers to, the stack measured, and the locals counted: a program that
// assembles cannot read past its pools or jump out of itself
function assemble(consts, constUintFlags, hasUintConsts, varTable, opcodes, instrOperands, debugInfo) {
  const constCount = consts.length;
  const varCount = varTable.length;
  const instrCount = opcodes.length;
  let localCount = 0;
  const backJumps = [];
  for (let i = 0; i < instrCount; i++) {
    const op = opcodes[i];
    const operand = instrOperands[i];
    switch (op) {
      case OP.PUSH_CONST:
        if (operand >= constCount) throw new BytecodeError(`Constant ${operand} out of range at instruction ${i}`);
        break;
      case OP.SELECT: case OP.HAS_FIELD: case OP.OPT_SELECT:
        if (operand >= constCount || typeof consts[operand] !== 'string') {
          throw new BytecodeError(`Field name ${operand} is no string constant at instruction ${i}`);
        }
        break;
      case OP.LOAD_VAR: case OP.LOAD_VAR_OR_TYPE:
        if (operand >= varCount) throw new BytecodeError(`Variable ${operand} out of range at instruction ${i}`);
        break;
      case OP.LOAD_LOCAL: case OP.STORE_LOCAL:
        if (operand + 1 > localCount) localCount = operand + 1;
        break;
      case OP.ITER_NEXT: case OP.ITER_NEXT2: case OP.LOOP_AND: case OP.LOOP_OR: case OP.LOOP_IF:
      case OP.LOOP_STORE: case OP.LOOP_APPEND: {
        // ITER_NEXT2 stores the index or key in its slot and the value in the next
        const used = (operand & 0xFFFF) + (op === OP.ITER_NEXT2 ? 2 : 1);
        if (used > localCount) localCount = used;
        const target = i + 1 + (operand >> 16);
        if (target < 0 || target > instrCount) throw new BytecodeError(`Jump out of the program at instruction ${i}`);
        if (target <= i) {
          if (op === OP.ITER_NEXT || op === OP.ITER_NEXT2) throw new BytecodeError(`Jump back to no loop at instruction ${i}`);
          backJumps.push([i, target]);
        }
        break;
      }
      case OP.ADAPT:
        if (operand > 2 && (operand - 3 >= constCount || typeof consts[operand - 3] !== 'string')) {
          throw new BytecodeError(`ADAPT of no kind ${operand} at instruction ${i}`);
        }
        break;
      case OP.CALL: {
        const id = operand >>> 16;
        const argc = operand & 0xFFFF;
        const arity = BUILTIN_ARITY.get(id);
        if (id < 128 && (arity === undefined || argc < arity[0] || argc > arity[1])) {
          throw new BytecodeError(`Built-in ${id} cannot take ${argc} arguments at instruction ${i}`);
        }
        if (id === BUILTIN.TO_UINT) hasUintConsts = true;
        break;
      }
      case OP.ADD_UINT: case OP.SUB_UINT: case OP.MUL_UINT: case OP.DIV_UINT: case OP.MOD_UINT: case OP.AS_UINT:
        hasUintConsts = true;
        break;
      default:
        if (SIGNED_OPERAND[op]) {
          const target = i + 1 + operand;
          if (target < 0 || target > instrCount) throw new BytecodeError(`Jump out of the program at instruction ${i}`);
          if (target <= i) {
            if (op !== OP.JUMP) throw new BytecodeError(`Jump back to no loop at instruction ${i}`);
            backJumps.push([i, target]);
          }
        }
    }
  }
  // the only loop the compiler makes jumps back to an ITER_NEXT from inside the body that ITER_NEXT exits over,
  // and each pass is charged the length of that body: a jump from outside it would run more than it is charged
  for (const [i, target] of backJumps) {
    if (opcodes[target] !== OP.ITER_NEXT && opcodes[target] !== OP.ITER_NEXT2) throw new BytecodeError(`Jump back to no loop at instruction ${i}`);
    if (i >= target + 1 + (instrOperands[target] >> 16)) throw new BytecodeError(`Jump back from outside its loop at instruction ${i}`);
  }
  const maxStack = verifyStack(opcodes, instrOperands);

  return { consts, constUintFlags, hasUintConsts, varTable, localCount, maxStack, opcodes, operands: instrOperands, debugInfo, cost: 0, patterns: null };
}

// ---------------------------------------------------------------------------
// Base64 helpers
// ---------------------------------------------------------------------------

/**
 * Encode a Uint8Array to a Base64 string.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64(bytes) {
  // Handle large arrays in chunks to avoid stack overflow from spread
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * Decode a Base64 string to a Uint8Array.
 * @param {string} b64
 * @returns {Uint8Array}
 */
export function fromBase64(b64) {
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}
