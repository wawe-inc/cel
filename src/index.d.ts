// Type definitions for @wawe-inc/cel

/** Types a constant may be registered as. */
export type CelConstantType =
  | "int"
  | "uint"
  | "double"
  | "string"
  | "bool"
  | "bytes"
  | "null";

/** @deprecated Use `CelConstantType`; a variable's type is any type string. */
export type CelTypeName = CelConstantType | "map" | "list";

/**
 * A CEL type written as a string: `int`, `uint`, `double`, `decimal`, `bool`, `string`, `bytes`, `null_type`,
 * `timestamp`, `duration`, `type`, `dyn`, `list<T>`, `map<K, V>`, `optional<T>`, or the name of an
 * object type registered with `Environment.registerType()`. `list`, `map` and `optional` alone hold `dyn`.
 *
 * Where an expression reads a value the activation gives, one declared `decimal`, `timestamp` or `duration` may
 * be in a form of the host's: a decimal a string of its digits (`'5000.25'`), a bigint, a number or a decimal library's
 * object (decimal.js, Prisma's `Decimal`), read by its `toString()`; a timestamp
 * a `Date`, an RFC 3339 string or nanoseconds since the Unix epoch as a bigint or a string of digits; a duration
 * a duration string (`'1.5s'`) or nanoseconds. A decimal reaches the host as its string.
 */
export type CelType = string;

/** A timestamp as the VM gives it and takes it: whole milliseconds since the Unix epoch, and the nanoseconds past them (0–999,999). */
export interface CelTimestamp {
  __celTimestamp: true;
  ms: number;
  ns?: number;
}

/** A duration as the VM gives it and takes it: whole milliseconds, floored, and the nanoseconds past them (0–999,999). */
export interface CelDuration {
  __celDuration: true;
  ms: number;
  ns?: number;
}

/** Options for `compile()`. */
export interface CompileOptions {
  /** Include line/column debug info in bytecode (default: `false`). */
  debugInfo?: boolean;
  /** Use compilation cache (default: `true`; not used with `env`). */
  cache?: boolean;
  /** Environment config from `env.toConfig()`. Prefer `Environment.compile()` instead. */
  env?: EnvironmentConfig;
}

/** A single function or method overload entry. */
export interface FunctionOverload {
  id: number;
  impl: Function;
  arity: number;
  name: string;
  /** Whether it was registered by name and arity, every type `dyn`. */
  untyped: boolean;
}

/** Limits of parsing, for DoS protection. */
export interface ParserLimits {
  maxAstNodes?: number;
  maxDepth?: number;
  maxListElements?: number;
  maxMapEntries?: number;
  maxCallArguments?: number;
}

/** Limits of parsing and of evaluation. */
export interface Limits extends ParserLimits {
  /**
   * The most one evaluation may cost: a loop's pass costs the instructions of its body, and a string, list, bytes or
   * map that an operation builds or reads whole costs its length. 1,000,000 is a few milliseconds of work. Exceeding
   * it throws EvaluationError. Unlimited when left out.
   */
  maxCost?: number;
}

/** The part of the standard library an environment's expressions may call, by name: `size`, `matches`, `math.abs`, `exists`, `cel.bind`… */
export type LibrarySubset = { include: string[] } | { exclude: string[] };

export interface EnvironmentOptions {
  limits?: Limits;
  library?: LibrarySubset;
  /** Refuse a list or map literal whose elements, keys or values are of more than one type, `dyn` fitting any, as cel-go's option of that name does (default: `false`). */
  homogeneousAggregateLiterals?: boolean;
}

/** Internal config produced by `Environment.toConfig()`. */
export interface EnvironmentConfig {
  constants: Map<string, { tag: number; value: unknown }>;
  customFunctions: Map<string, FunctionOverload[]>;
  customMethods: Map<string, FunctionOverload[]>;
  customOperators: Map<string, FunctionOverload[]>;
  declaredVars: Map<string, string> | null;
  variables: Map<string, object> | null;
  objects: Map<string, Map<string, object>>;
  /** Each enum's type, by name. */
  enums: Map<string, object>;
  library: Set<string> | null;
  homogeneousAggregateLiterals: boolean;
  functionTable: Function[];
  limits: Limits | null;
}

/**
 * Compile a CEL source string to bytecode. Without `options.env`, nothing is type-checked: types are left
 * to evaluation, and only what no type can excuse is refused: an unknown function or method, a call with a number
 * of arguments none of its overloads takes, a malformed macro, a reserved word, a field such as `__proto__`.
 *
 * @param src - CEL expression
 * @param options - compilation options
 * @returns encoded bytecode
 * @throws {LexError | ParseError | CheckError | CompileError}
 */
export function compile(src: string, options?: CompileOptions): Uint8Array;

/**
 * Evaluate compiled bytecode against an activation map.
 *
 * @param bytecode - output of `compile()`
 * @param activation - variable bindings
 * @returns evaluation result
 * @throws {EvaluationError | BytecodeError}
 */
export function evaluate(
  bytecode: Uint8Array,
  activation?: Record<string, unknown>,
  customFunctionTable?: Function[],
): unknown;

/**
 * Decode bytecode from a Base64 string.
 *
 * @param b64 - Base64-encoded bytecode
 * @returns decoded bytecode
 */
export function fromBase64(b64: string): Uint8Array;

/**
 * Serialise bytecode to Base64.
 *
 * @param bytecode - output of `compile()`
 * @returns Base64 string
 */
export function toBase64(bytecode: Uint8Array): string;

/**
 * Compile a CEL expression and return a callable function.
 * The returned function accepts an activation object and evaluates the expression.
 *
 * @param src - CEL expression
 * @param options - compilation options
 * @returns callable that evaluates the compiled expression
 * @throws {LexError | ParseError | CheckError | CompileError}
 */
export function program(
  src: string,
  options?: CompileOptions,
): (activation?: Record<string, unknown>) => unknown;

/**
 * Convenience: compile + evaluate in one call, with caching.
 *
 * @param src - CEL expression
 * @param activation - variable bindings
 * @returns evaluation result
 * @throws {LexError | ParseError | CheckError | CompileError | EvaluationError}
 */
export function run(
  src: string,
  activation?: Record<string, unknown>,
  options?: CompileOptions,
): unknown;

/**
 * What several evaluations may spend together, in the units of `limits.maxCost`: an evaluation given it runs within
 * what is left of it as well as its environment's limit, and is charged what it spent, however it ends (its limit
 * where it ran past it). One given a single evaluation tells what that evaluation cost.
 */
export class Budget {
  constructor(limit?: number);
  readonly limit: number;
  spent: number;
  readonly remaining: number;
}

export interface EnvironmentJSON {
  options: EnvironmentOptions;
  /** Each object type's fields and their types. */
  types: Record<string, Record<string, string>>;
  /** Each enum's values. */
  enums: Record<string, string[]>;
  /** Each declared variable's type, as `'list<Order>'`. */
  variables: Record<string, string>;
  /** Each constant's type and value: an int or uint as its digits, bytes as base64. */
  constants: Record<string, { type: string; value: unknown }>;
  /** Signatures, as `'clamp(double, double, double): double'`. */
  functions: string[];
  /** Signatures, as `'Order.weight(): double'`. */
  methods: string[];
  /** Signatures, as `'Vec + Vec: Vec'`. */
  operators: string[];
}

export interface EvaluationOptions {
  /** A budget the evaluation runs within and is charged. */
  budget?: Budget;
}

/**
 * Every name the `library` option takes: the built-in functions, methods and macros, sorted. A host that pins an
 * allow-list can hold it to this list, so a name a later version adds fails its test rather than being allowed.
 */
export const libraryNames: readonly string[];

/**
 * Declarations an expression is checked and evaluated against.
 *
 * Every expression compiled in an environment is type-checked against its variables, object types,
 * constants and functions; a call or operator none of whose overloads takes its arguments throws CheckError.
 */
export class Environment {
  constructor(options?: EnvironmentOptions);

  /**
   * Enable debug mode: compile emits source positions, evaluate enriches errors.
   */
  enableDebug(): this;

  /**
   * Register a compile-time constant.
   * Constants are substituted directly into bytecode — zero runtime cost.
   *
   * @param name - constant name
   * @param type - CEL type
   * @param value - constant value
   */
  registerConstant(name: string, type: CelConstantType, value: unknown): this;

  /**
   * Register an object type: a value with these fields, each of the type its string names. Fields may
   * name types registered later; a function taking it as a receiver must be registered after it.
   *
   * @param name - type name, such as `Order`
   * @param fields - field name → type string, such as `{ qty: 'double', lines: 'list<Line>' }`
   */
  registerType(name: string, fields: Record<string, CelType>): this;

  /**
   * Register a custom function typed by its signature: `'clamp(double, double, double): double'`, or
   * `'string.title(): string'` for a method. Overloads of a name must differ in their parameters.
   *
   * @param signature - `[receiver.]name(params): result`, the name possibly qualified
   * @param impl - JavaScript implementation; a method takes its receiver first
   */
  registerFunction(signature: string, impl: (...args: any[]) => unknown): this;
  /**
   * Register a custom global function whose arguments and result are `dyn`.
   *
   * @param name - function name as used in CEL expressions
   * @param arity - number of arguments
   * @param impl - JavaScript implementation
   */
  registerFunction(
    name: string,
    arity: number,
    impl: (...args: any[]) => unknown,
  ): this;

  /**
   * Register a custom method typed by its signature, as `'string.title(): string'`.
   *
   * @param signature - `receiver.name(params): result`
   * @param impl - `(receiver, ...args) => result`
   */
  registerMethod(signature: string, impl: (receiver: any, ...args: any[]) => unknown): this;
  /**
   * Register a custom method on a receiver of any type, whose arguments and result are `dyn`.
   *
   * @param name - method name as used in CEL expressions
   * @param arity - number of arguments excluding the receiver
   * @param impl - `(receiver, ...args) => result`
   */
  registerMethod(
    name: string,
    arity: number,
    impl: (receiver: any, ...args: any[]) => unknown,
  ): this;

  /**
   * What an expression reads, so a host that knows what changed since it last ran can skip it where nothing it reads
   * did. Paths are a variable and the steps into it (`orders[].qty`, `prices.base`, `orders[0].id`; `[]` is any
   * element or value), each read whole; `elements` are the lists and maps of which a loop, size() or `in` reads
   * which elements or keys there are. Both over-approximate: the same values there give the same result, unless a
   * custom function the expression calls (in `functions`) is not pure. Throws what `check()` throws.
   */
  analyze(src: string): {
    variables: string[];
    paths: string[];
    elements: string[];
    functions: string[];
    literals: Array<{ value: string; path: string; line?: number; col?: number }>;
  };

  /**
   * What evaluating an expression may cost at most, in the units of `limits.maxCost`, given the most elements,
   * entries or characters the lists, maps and strings it reads have, by their paths as `analyze()` writes them
   * (`{ orders: 100, 'orders[].lines': 20 }`), as cel-go's EstimateCost takes size hints. A loop over a list or map
   * of no given size makes it unbounded (`max` is Infinity), the list named in `unbounded`; a string of no given
   * size counts as `stringSize` characters (32 where unset), and a value of an enum as its longest value.
   */
  estimateCost(src: string, options?: { sizes?: Record<string, number>; stringSize?: number }): { max: number; unbounded: string[] };

  /**
   * Every issue of an expression, without throwing, as cel-go's Compile reports them. With `options.type`, a type or
   * a list of them, the result must be of one of them (dyn fits any). With `options.sizes` or `options.maxCost`, an
   * expression that may cost more than the limit (`maxCost`, or the environment's) is an issue `too_costly`, as
   * estimateCost() finds it, at the smallest part whose cost alone passes the limit, or at the loop over a list of no
   * given size, named as the subject.
   */
  validate(src: string, options?: { type?: string | string[]; sizes?: Record<string, number>; stringSize?: number; maxCost?: number }): {
    type: string | null;
    issues: Array<{ code: string; message: string; line?: number; col?: number; subject?: string; type?: string; args?: string[] }>;
  };

  /**
   * A child environment, as cel-go's Extend makes one: it holds the parent's declarations, options and functions,
   * and what it registers is its own. Its compile cache starts empty.
   */
  extend(): Environment;

  /**
   * Register an enum: a type of string that holds one of `values`. A value of it is a string at evaluation; the
   * checker refuses to compare it with, look it up among or pass for it a string literal of none of its values, and
   * `Name.VALUE` is that value, as a protobuf enum's constant is in CEL.
   *
   * @param name - such as `'Status'`
   * @param values - such as `['NEW', 'SHIPPED', 'DELIVERED']`
   */
  registerEnum(name: string, values: string[]): this;

  /**
   * Overload an operator for types the standard library leaves it out for: `'Vec + Vec'` (its result the left
   * type), `'Money * int: Money'`, `'Vec < Vec'` (a bool) or `'-Vec'`. It takes `+ - * / %`, `< <= > >=`, and `-`
   * and `!` of one operand, and applies where the checker knows the operands' types: an operand of dyn takes the
   * built-in operator.
   *
   * @param signature - `Left op Right`, or `op Operand`, with `: Result` if it likes
   * @param impl - `(left, right) => result`, or `(operand) => result`
   */
  registerOperator(signature: string, impl: (...operands: any[]) => unknown): this;

  /**
   * Declare a variable of a type. Calling this at least once enables strict mode:
   * the compiler will reject references to undeclared variables.
   *
   * @param name - variable name, an identifier or a dotted name (`a.b`), which an expression selecting `a.b.c` reads
   *   where it is the longest name declared of its prefixes
   * @param type - CEL type, such as `double`, `list<Order>` or `map<string, double>`
   */
  registerVariable(name: string, type: CelType): this;

  /**
   * Check a CEL expression and return the type of its result, such as `bool`, `double` or `list<Order>`;
   * `dyn` where the checker cannot know it.
   *
   * @throws {LexError | ParseError | CheckError | CompileError | EnvironmentError}
   */
  check(src: string): CelType;

  /**
   * Compile a CEL expression within this environment.
   *
   * @param src - CEL expression
   * @param options - compilation options: `debugInfo`, to write source positions (always on with `enableDebug()`,
   *   and only such an environment reports them), and `cache`
   * @throws {LexError | ParseError | CheckError | CompileError | EnvironmentError}
   */
  compile(
    src: string,
    options?: { debugInfo?: boolean; cache?: boolean },
  ): Uint8Array;

  /**
   * Evaluate bytecode compiled within this environment, within its cost limit.
   *
   * @param bytecode - output of `env.compile()`
   * @param activation - variable bindings
   * @throws {EvaluationError | BytecodeError | EnvironmentError}
   */
  evaluate(bytecode: Uint8Array, activation?: Record<string, unknown>, options?: EvaluationOptions): unknown;

  /**
   * Compile a CEL expression and return a function that evaluates it, within the cost limit. The function throws
   * EvaluationError, or EnvironmentError for a budget it cannot use.
   *
   * @throws {LexError | ParseError | CheckError | CompileError | EnvironmentError}
   */
  program(
    src: string,
    options?: { debugInfo?: boolean; cache?: boolean },
  ): (activation?: Record<string, unknown>, options?: EvaluationOptions) => unknown;

  /**
   * Convenience: compile + evaluate in one call.
   *
   * @param src - CEL expression
   * @param activation - variable bindings
   * @throws {LexError | ParseError | CheckError | CompileError | EvaluationError | EnvironmentError}
   */
  run(src: string, activation?: Record<string, unknown>, options?: EvaluationOptions): unknown;

  /**
   * The environment's declarations as plain JSON, as cel-go's environment config: its options, object types, enums,
   * variables, constants, and its functions, methods and operators by their signatures, without implementations.
   */
  toJSON(): EnvironmentJSON;

  /**
   * An environment of what `toJSON()` gave, which checks and compiles alike. A function, method or operator takes
   * its implementation by its signature as written there; one given none throws where an evaluation calls it.
   */
  static fromJSON(json: EnvironmentJSON, implementations?: Record<string, (...args: any[]) => unknown>): Environment;

  /**
   * Produce a plain config object for low-level use with `compile()` and `evaluate()`.
   *
   * @throws {EnvironmentError} where a declaration names a type that is not registered
   */
  toConfig(): EnvironmentConfig;
}

/** Tokenisation error with source location. */
export class LexError extends Error {
  /** `'syntax'`, or `'too_large'` past a parse limit. */
  code: 'syntax' | 'too_large';
  line: number;
  col: number;
  constructor(msg: string, line: number, col: number);
}

/** Parse error with source location, where there is one. */
export class ParseError extends Error {
  /** `'syntax'`, or `'too_large'` past a parse limit. */
  code: 'syntax' | 'too_large';
  line?: number;
  col?: number;
  constructor(msg: string, line?: number, col?: number);
}

/** Type-checking / macro expansion error, with the location of the node it is about. */
export class CheckError extends Error {
  code: 'enum_value' | 'unknown_field' | 'unknown_function' | 'unknown_type' | 'not_allowed' | 'whole_comparison'
    | 'mixed_literal' | 'no_such_overload' | 'out_of_range' | 'reserved_word' | 'invalid_pattern' | 'invalid_literal' | 'invalid';
  /** The name the error is about, where there is one: a field, a function, an enum's value. */
  subject?: string;
  /** The enum an `enum_value` error is about. */
  type?: string;
  /** The types of the arguments of a call no overload takes. */
  args?: string[];
  line?: number;
  col?: number;
  constructor(msg: string, line?: number, col?: number);
}

/** Compilation error (e.g. undeclared variable in strict mode). */
export class CompileError extends Error {
  code: 'unknown_variable' | 'unknown_function' | 'compile';
  /** The undeclared variable's name. */
  subject?: string;
  line?: number;
  col?: number;
  constructor(msg: string, line?: number, col?: number);
}

/** Runtime evaluation error, the cost limit's included. */
export class EvaluationError extends Error {
  code: 'cost_exceeded' | 'division_by_zero' | 'no_such_field' | 'no_such_key' | 'index_out_of_bounds' | 'overflow' | 'invalid_pattern'
    | 'null_value' | 'no_such_overload' | 'no_such_variable' | 'malformed_program' | 'too_deep' | 'invalid_argument';
  /** Internal instruction index where the error occurred. */
  instrIndex?: number;
  /** Source line (only present when debug mode is enabled). */
  line?: number;
  /** Source column (only present when debug mode is enabled). */
  col?: number;
  /** Its name and message, `"EvaluationError: division by zero"`: no frames, which would be the VM's own. */
  stack?: string;
  constructor(msg: string);
}

/** Environment configuration error. */
export class EnvironmentError extends Error {
  constructor(msg: string);
}

/** Bytecode decode/encode error. */
export class BytecodeError extends Error {
  constructor(msg: string);
}
