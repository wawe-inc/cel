# Changelog

All notable changes to this project will be documented in this file.

## [2.0.0] - 2026-12-02

First release as `@wawe-inc/cel`, a fork of cel-vm 1.0.6.

### Added

- **Type checking.** Every expression compiled in an `Environment` is type-checked against its declarations; a call or operator no overload of which takes its arguments throws `CheckError` with the line and column of the node.
- `env.check(src)` returns the type of an expression's result, such as `'bool'` or `'list<Order>'`.
- `env.registerType(name, fields)` declares object types; `registerVariable` takes any CEL type string: `list<Order>`, `map<string, double>`, `optional<int>`.
- `registerFunction` and `registerMethod` take a signature, `'clamp(double, double, double): double'` or `'Order.notional(double): double'`, with type parameters and overloads of one arity; a name may be qualified, as `fin.round2`.
- `limits.maxCost` bounds one evaluation: a loop iteration costs 1, a string, list, bytes or map an operation builds or reads whole costs its size.
- The `library` option narrows the built-in functions, methods and macros expressions may call, by `include` or `exclude`.
- Type identifiers are values: `type(x) == int`.
- `map(x, pred, f)`, the three-argument map macro.
- `optional.value()` and `optional.or()`.
- A plain object of the activation is a map to `[]`, `in`, `size()`, iteration and `==`, not only to field selection.
- `decode()` checks every operand against what it refers to.
- Tests run under Node as well as Bun (`bun run test:node`), and CI runs both.

### Changed

- **Breaking:** an Environment's expressions are type-checked: one that evaluated before may now throw `CheckError`, such as `double * int`. The standalone `compile()`, `program()` and `run()` stay unchecked.
- **Breaking:** `registerVariable` checks its type string; a name that is no built-in type must be registered with `registerType`.
- **Breaking:** an unbound variable is an evaluation error instead of `undefined`.
- **Breaking:** bytecode format version 2; version 1 bytecode does not decode and must be compiled again.
- **Breaking:** only own properties of an object of the activation are read; `toString`, `constructor` or a list's `length` are no fields.
- **Breaking:** Node 20 or later; CI runs the tests on Node 20, 22, 24 and 26 and on Bun.
- `has()` of a field of what is no map or object is an error instead of `false`.
- The compile caches keep the last 1024 expressions instead of every one.
- An expression nested deeper than the call stack throws `ParseError` instead of `RangeError`.
- `ParseError` and `CheckError` take an optional position.

### Fixed

- Nested comprehensions shared one element and one accumulator register, so an inner loop overwrote the variables of an outer one: `[1, 2].map(x, [10, 20].map(y, x + y))` gave `[[20, 40], [20, 40]]`, `cel.bind(a, 1, cel.bind(b, 2, a + b))` gave `4`, and a filter over an inner `exists` crashed.
- The range of a comprehension was compiled inside its own scope: `x.all(x, …)` read the loop variable instead of `x`.
- A comprehension over an error or a value that is no list or map crashed the VM instead of giving the error.
- `a != b` with an error on either side gave `false` instead of the error.
- `math.*`, `strings.quote` and `optional.*` counted as undeclared variables in strict mode.
- A macro's accumulator, `__result__`, could be read and shadowed by an expression.
- `map(x, pred, f)` ignored `f`.
- `x?.f` and `x[?k]` of an error gave `optional.none()` instead of the error.
- 62 more cel-spec conformance tests pass, previously skipped.

## [1.0.0] - 2026-04-09

Initial public release.

### Features

- **Bytecode VM** — compile CEL expressions to bytecode, evaluate ~24x faster on repeated runs
- **Full pipeline** — Lexer, Parser, Checker, Compiler, VM, Bytecode serializer
- **Environment API** — custom functions, constants, variables, and parser limits
- **TypeScript types** — full `.d.ts` declarations with conditional exports
- **Debug mode** — source-mapping debug info via `Environment.debugInfo`
- **CLI** — `cel` command for evaluating expressions from the terminal
- **Base64 serialization** — transport bytecode via JSON, databases, or localStorage
- **Compilation cache** — automatic caching by source string
- **Error classes** — `LexError`, `ParseError`, `CheckError`, `CompileError`, `EvaluationError`, `BytecodeError`, `EnvironmentError`

### CEL Specification Conformance

- 86.9% cel-spec conformance (basic, comparisons, logic, strings, math, timestamps, durations, lists, maps, macros)
- String extensions: `charAt`, `lastIndexOf`, `join`, `lowerAscii`, `upperAscii`, `quote`
- Math extensions: `math.greatest`, `math.least`
- Timezone-aware timestamp accessors
- Unicode code-point semantics for string operations
- `dyn()` identity function and cross-type ordering
- Error short-circuit for `&&`/`||`/`!`
