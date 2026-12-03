// CEL standard library as the checker sees it: a signature for every overload the VM implements.
//
// Operators go by internal names (`_+_`, `_[_]`, `@in`): they are always there. Functions, methods
// and macros go by the names an expression calls them by, and an environment may narrow them to a
// subset (see Environment `library`).

import { parseSignature, INT, UINT, DOUBLE } from './types.js'

const NUMERIC = ['int', 'uint', 'double']
const ORDERED = [...NUMERIC, 'decimal', 'string', 'bytes', 'bool', 'timestamp', 'duration']

function each(types, make) {
  return types.map(make)
}

function crossNumeric(make) {
  const out = []
  for (const a of NUMERIC) for (const b of NUMERIC) if (a !== b) out.push(make(a, b))
  return out
}

// the decimal extension's overloads of an operator, of a decimal with a decimal or any other number, as decimal.js has it: a double is read by its shortest string
function decimalArithmetic(op) {
  const out = [`${op}(decimal, decimal): decimal`]
  for (const t of ['int', 'uint', 'double']) out.push(`${op}(decimal, ${t}): decimal`, `${op}(${t}, decimal): decimal`)
  return out
}

// how a decimal compares with, equals or is found among the other numbers
function decimalAgainst(make) {
  return NUMERIC.flatMap(t => [make('decimal', t), make(t, 'decimal')])
}

const OPERATORS = [
  ...each(NUMERIC, t => `_+_(${t}, ${t}): ${t}`),
  ...decimalArithmetic('_+_'), ...decimalArithmetic('_-_'), ...decimalArithmetic('_*_'), ...decimalArithmetic('_/_'),
  ...decimalArithmetic('_%_'),
  '-_(decimal): decimal',
  '_+_(string, string): string',
  '_+_(bytes, bytes): bytes',
  '_+_(list<A>, list<A>): list<A>',
  '_+_(timestamp, duration): timestamp',
  '_+_(duration, timestamp): timestamp',
  '_+_(duration, duration): duration',
  ...each(NUMERIC, t => `_-_(${t}, ${t}): ${t}`),
  '_-_(timestamp, timestamp): duration',
  '_-_(timestamp, duration): timestamp',
  '_-_(duration, duration): duration',
  ...each(NUMERIC, t => `_*_(${t}, ${t}): ${t}`),
  ...each(NUMERIC, t => `_/_(${t}, ${t}): ${t}`),
  '_%_(int, int): int',
  '_%_(uint, uint): uint',
  '-_(int): int',
  '-_(double): double',
  '-_(duration): duration',
  '!_(bool): bool',
  '_&&_(bool, bool): bool',
  '_||_(bool, bool): bool',
  '_?_:_(bool, A, A): A',
  '_==_(A, A): bool',
  ...crossNumeric((a, b) => `_==_(${a}, ${b}): bool`),
  ...decimalAgainst((a, b) => `_==_(${a}, ${b}): bool`),
  '_!=_(A, A): bool',
  ...crossNumeric((a, b) => `_!=_(${a}, ${b}): bool`),
  ...decimalAgainst((a, b) => `_!=_(${a}, ${b}): bool`),
  ...['_<_', '_<=_', '_>_', '_>=_'].flatMap(op => [
    ...each(ORDERED, t => `${op}(${t}, ${t}): bool`),
    ...crossNumeric((a, b) => `${op}(${a}, ${b}): bool`),
    ...decimalAgainst((a, b) => `${op}(${a}, ${b}): bool`),
  ]),
  '@in(A, list<A>): bool',
  '@in(A, map<A, B>): bool',
  ...crossNumeric((a, b) => `@in(${a}, list<${b}>): bool`),
  ...decimalAgainst((a, b) => `@in(${a}, list<${b}>): bool`),
  ...crossNumeric((a, b) => `@in(${a}, map<${b}, B>): bool`),
  '_[_](list<A>, int): A',
  '_[_](list<A>, uint): A',
  '_[_](map<A, B>, A): B',
  ...crossNumeric((a, b) => `_[_](map<${a}, B>, ${b}): B`),
]

const FUNCTIONS = [
  'size(string): int', 'size(bytes): int', 'size(list<A>): int', 'size(map<A, B>): int',
  'string.size(): int', 'bytes.size(): int', 'list<A>.size(): int', 'map<A, B>.size(): int',

  'int(int): int', 'int(uint): int', 'int(double): int', 'int(string): int', 'int(timestamp): int', 'int(duration): int',
  'int(decimal): int',
  'uint(uint): uint', 'uint(int): uint', 'uint(double): uint', 'uint(string): uint', 'uint(decimal): uint',
  'double(double): double', 'double(int): double', 'double(uint): double', 'double(string): double',
  'double(decimal): double',
  ...each(['string', 'int', 'uint', 'double', 'bool', 'bytes', 'timestamp', 'duration', 'null_type', 'decimal'], t => `string(${t}): string`),
  'bool(bool): bool', 'bool(string): bool',
  'bytes(bytes): bytes', 'bytes(string): bytes',
  'type(A): type',
  'dyn(A): dyn',
  'timestamp(string): timestamp', 'timestamp(int): timestamp', 'timestamp(timestamp): timestamp',
  'duration(string): duration', 'duration(duration): duration',

  // the decimal extension
  'decimal(decimal): decimal', 'decimal(string): decimal', 'decimal(int): decimal', 'decimal(uint): decimal',
  'decimal(double): decimal', 'isDecimal(string): bool',

  'string.contains(string): bool',
  'string.startsWith(string): bool',
  'string.endsWith(string): bool',
  'string.matches(string): bool', 'matches(string, string): bool',
  'string.substring(int): string', 'string.substring(int, int): string',
  'string.indexOf(string): int', 'string.indexOf(string, int): int',
  'string.lastIndexOf(string): int', 'string.lastIndexOf(string, int): int',
  'string.reverse(): string',

  // cel-go's lists extension; sortBy is a macro over the internal @sortByKeys
  'list<A>.reverse(): list<A>', 'list<A>.slice(int, int): list<A>', 'list<A>.sort(): list<A>',
  'list<A>.distinct(): list<A>', 'list<A>.flatten(): list<dyn>', 'list<A>.flatten(int): list<dyn>',
  'list<A>.first(): optional<A>', 'list<A>.last(): optional<A>',
  'list<A>.hasAll(list<A>): bool', 'list<A>.hasAny(list<A>): bool', 'list<A>.hasExactly(list<A>): bool', 'list<A>.hasOnly(list<A>): bool',
  'optional.unwrap(list<optional<A>>): list<A>', 'list<optional<A>>.unwrapOpt(): list<A>',
  'lists.range(int): list<int>',
  'sets.contains(list<A>, list<A>): bool', 'sets.equivalent(list<A>, list<A>): bool',
  'sets.intersects(list<A>, list<A>): bool',
  'string.split(string): list<string>', 'string.split(string, int): list<string>',
  'string.lowerAscii(): string', 'string.upperAscii(): string',
  'string.trim(): string',
  'string.replace(string, string): string', 'string.replace(string, string, int): string',
  'string.charAt(int): string',
  'string.format(list<A>): string',
  'list<string>.join(): string', 'list<string>.join(string): string',
  'strings.quote(string): string',
  'base64.encode(bytes): string', 'base64.decode(string): bytes',
  'base64.encodeUrl(bytes): string', 'base64.decodeUrl(string): bytes',
  // cel-go's regex extension
  'regex.replace(string, string, string): string', 'regex.replace(string, string, string, int): string',
  'regex.extract(string, string): optional<string>', 'regex.extractAll(string, string): list<string>',

  ...['getFullYear', 'getMonth', 'getDayOfMonth', 'getDate', 'getDayOfWeek', 'getDayOfYear'].flatMap(m => [
    `timestamp.${m}(): int`, `timestamp.${m}(string): int`,
  ]),
  ...['getHours', 'getMinutes', 'getSeconds', 'getMilliseconds'].flatMap(m => [
    `timestamp.${m}(): int`, `timestamp.${m}(string): int`, `duration.${m}(): int`,
  ]),

  ...each([...NUMERIC, 'decimal'], t => `math.abs(${t}): ${t}`),
  ...each([...NUMERIC, 'decimal'], t => `math.sign(${t}): ${t}`),
  ...['math.ceil', 'math.floor', 'math.round', 'math.trunc'].flatMap(f => [`${f}(double): double`, `${f}(decimal): decimal`]),
  'math.isNaN(double): bool', 'math.isInf(double): bool', 'math.isFinite(double): bool',
  ...each([...NUMERIC, 'decimal'], t => `math.sqrt(${t}): double`),
  // the total of a list of numbers or durations, which CEL has no fold to make: an extension of this library's
  ...each([...NUMERIC, 'decimal', 'duration'], t => `math.sum(list<${t}>): ${t}`),
  'math.bitAnd(int, int): int', 'math.bitAnd(uint, uint): uint',
  'math.bitOr(int, int): int', 'math.bitOr(uint, uint): uint',
  'math.bitXor(int, int): int', 'math.bitXor(uint, uint): uint',
  'math.bitNot(int): int', 'math.bitNot(uint): uint',
  'math.bitShiftLeft(int, int): int', 'math.bitShiftLeft(uint, int): uint',
  'math.bitShiftRight(int, int): int', 'math.bitShiftRight(uint, int): uint',

  'optional.of(A): optional<A>',
  'optional.ofNonZeroValue(A): optional<A>',
  'optional.none(): optional<dyn>',
  'optional<A>.hasValue(): bool',
  'optional<A>.value(): A',
  'optional<A>.orValue(A): A',
  'optional<A>.or(optional<A>): optional<A>',
]

/** Functions of any number of numeric arguments, or of one list of them: their result is what they were given, `dyn` where it differs. */
export const VARIADIC_NUMERIC = new Set(['math.greatest', 'math.least'])

/** Macros, by the name an expression calls them by. */
export const MACROS = new Set([
  'has', 'all', 'exists', 'exists_one', 'existsOne', 'filter', 'map', 'transformList', 'transformMap', 'transformMapEntry',
  'sortBy', 'optMap', 'optFlatMap', 'cel.bind', 'reduce',
])

function group(signatures, operator = false) {
  const functions = new Map()
  const methods = new Map()
  for (const src of signatures) {
    const sig = parseSignature(src, undefined, operator)
    const into = sig.receiver ? methods : functions
    if (!into.has(sig.name)) into.set(sig.name, [])
    into.get(sig.name).push(sig)
  }
  return { functions, methods }
}

const operators = group(OPERATORS, true).functions
const { functions, methods } = group(FUNCTIONS)
// the operators as they are without the decimal extension: what decides that arithmetic of an operand of dyn and
// a uint runs as uint arithmetic, as it did before decimals could take it too
const plainOperators = group(OPERATORS.filter(sig => !sig.includes('decimal')), true).functions

export const LIBRARY = { operators, plainOperators, functions, methods }

/** Every name an environment's `library` may include or exclude. */
export const LIBRARY_NAMES = new Set([...functions.keys(), ...methods.keys(), ...VARIADIC_NUMERIC, ...MACROS])

export const NUMERIC_TYPES = [INT, UINT, DOUBLE]
