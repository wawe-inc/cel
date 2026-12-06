![GitHub License](https://img.shields.io/github/license/wawe-inc/cel) ![NPM Version](https://img.shields.io/npm/v/%40wawe-inc%2Fcel)

# @wawe-inc/cel

[API Reference](DOCS.md) · [Architecture](IMPLEMENTATION.md) · [Changelog](CHANGELOG.md) · [License](LICENSE) · [Notices](NOTICES)

[Common Expression Language](https://github.com/google/cel-spec) (CEL) for JavaScript, built to run expressions that someone else wrote. It has a static type checker, a bytecode VM with a cost limit, and a standard library you can narrow. No runtime dependencies.

It is a fork of [cel-vm](https://github.com/marvec/cel-vm) by Martin Večeřa and keeps its bytecode VM: an expression compiles once to bytecode, runs in a tight dispatch loop, and can be stored as Base64.

What the fork adds:

- **Type checking.** Declare variables, object types, enums, nullable types (`decimal?`) and functions. Every expression compiled in an `Environment` is checked against them before it runs. A typo in a field name (`did you mean 'qty'?`), `double * int`, a status the enum does not have, or a literal that cannot be read (a pattern RE2 refuses, `timestamp("2024-13-01")`) is an error, with its position and a stable code. `env.validate()` reports every problem at once.
- **A cost limit.** `limits.maxCost` bounds the work of one evaluation: each loop pass and each large value counts. Nested loops, values that double in size at each step and deep comparisons stop within milliseconds. A `Budget` bounds many evaluations together, and `env.estimateCost()` bounds one before it runs.
- **A library subset.** `library: { include }` or `{ exclude }` limits the functions, methods and macros expressions may call. `libraryNames` lists them all.
- **Linear-time regular expressions.** `matches` uses RE2 syntax, as cel-spec requires, on an engine of its own. It finds a match in time linear in the string for any pattern, where JavaScript's `RegExp` can backtrack for minutes.
- **What an expression reads.** `env.analyze()` lists the variables, paths and literals an expression reads, so a host can skip expressions whose inputs did not change.
- **Sealed objects.** An expression reads only own properties. Nothing on a prototype is reachable.
- **Exact decimals.** A `decimal` type that behaves like decimal.js at 34 significant digits: `stock.qty * stock.price == 0.3` holds where doubles would miss. It reads the host's string (`'5000.25'`) or its decimal.js or Prisma `Decimal`.
- **Values in the host's forms.** A declared `decimal`, `timestamp` or `duration` can come as a string from JSON or a database, a `Date`, or a `BigInt`.
- **The rest of CEL.** Nanosecond timestamps, optional chaining (`order.?lines[0].qty`), `optMap`, `{?key: value}`, two-variable comprehensions with `transformMapEntry`, cel-go's lists, sets and regex extensions, `optional.unwrap`, base64url, `math.sqrt`, `math.sum`, every `format` clause, base64, quoted field names, and cel-go's `homogeneousAggregateLiterals` option.
- **Fixes.** Nested comprehensions read the right variables, `filter` and `map` run in linear time, type names are values (`type(x) == int`), and unbound variables are errors. 1,919 of 2,068 ported conformance tests pass, and all 1,913 that the comparison with other libraries runs, of which cel-vm 1.0.6 passes 1,483 (see [How it compares](#how-it-compares)).

## Install

```bash
npm install @wawe-inc/cel
```

## Example

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({
  limits: { maxAstNodes: 1_000, maxDepth: 32, maxCost: 1_000_000 },
  library: { exclude: ['dyn'] },
})
  .registerType('Order', { id: 'string', type: 'string', status: 'string', qty: 'double', placedAt: 'double' })
  .registerType('Customer', { credit: 'double', spent: 'double' })
  .registerVariable('customer', 'Customer')
  .registerVariable('orders', 'list<Order>')
  .registerVariable('start', 'double')

env.check('orders.exists(o, o.placedAt >= start && o.type == "GIFT")')  // → 'bool'
env.check('customer.credit * 1.05')                                    // → 'double'
env.check('customer.credt > 1.0')      // throws CheckError: no field 'credt' on Customer (did you mean 'credit'?)
env.check('customer.credit * 2 > 1.0') // throws CheckError: no such overload: double * int at 1:17

const giftsSince = env.program('orders.filter(o, o.placedAt >= start && o.type == "GIFT").size()')
giftsSince({
  customer: { credit: 10_000, spent: 5_000 },
  orders: [{ id: 'a', type: 'GIFT', status: 'NEW', qty: 1, placedAt: 120 }],
  start: 100,
})  // → 1n
```

## API

The [documentation](DOCS.md) has a getting-started section, guides for untrusted expressions, money, editors and incremental re-runs, and the full reference.

### Environment: checked expressions

An `Environment` holds what expressions are checked and run against.

| Method | |
|--------|---|
| `registerVariable(name, type)` | a variable: `'double'`, `'list<Order>'`, `'map<string, int>'` |
| `registerType(name, fields)` | an object type: `{ qty: 'int', lines: 'list<Line>' }` |
| `registerEnum(name, values)` | a string with a fixed set of values |
| `registerFunction(signature, impl)` | a typed function, `'clamp(double, double, double): double'`, or method, `'Order.total(): double'` |
| `registerMethod(…)`, `registerOperator(…)`, `registerConstant(…)` | a method, an operator for your types, a constant |
| `extend()` | a child environment with the parent's declarations |
| `check(src)` | the type of the result |
| `validate(src, { type, sizes, maxCost })` | every problem, with positions, without throwing; with sizes or a limit, a cost past the limit too |
| `analyze(src)` | what the expression reads |
| `estimateCost(src, { sizes, stringSize })` | the most an evaluation can cost |
| `program(src)`, `run(src, activation)`, `compile(src)`, `evaluate(bytecode, activation)` | run an expression; `run`, `evaluate` and a program's function take `{ budget }` |
| `toJSON()`, `Environment.fromJSON(json, implementations)` | the declarations as JSON, and back with the functions' implementations |
| `enableDebug()` | source positions (`line`, `col`) in evaluation errors |

`new Environment({ limits, library, homogeneousAggregateLiterals })` takes the cost limit (`maxCost`) and the limits of an expression's size (`maxAstNodes`, `maxDepth`, `maxListElements`, `maxMapEntries`, `maxCallArguments`), the library subset, and cel-go's option of that name. A `Budget` bounds several evaluations together, and `libraryNames` lists every name `library` takes.

### Standalone functions: unchecked expressions

```js
import { run, program, compile, evaluate, toBase64, fromBase64 } from '@wawe-inc/cel'

run('1 + 2 * 3')                              // → 7n
run('name.startsWith("J")', { name: 'Jane' }) // → true

const positive = program('x > 0 && y < 100')
positive({ x: 10n, y: 5n })                   // → true

const bytecode = compile('score > 90')
evaluate(fromBase64(toBase64(bytecode)), { score: 95n })  // → true
```

These do not check types and apply no cost limit, as in cel-vm. Use them for expressions you wrote yourself.

### Values

Integers are `BigInt` (`42n`) and doubles are `number`. CEL does not mix them in arithmetic: write `2.0` for a double, or declare amounts as `decimal`. A decimal comes back as a string. See [values](DOCS.md#values) for every type.

### Errors

```js
import { LexError, ParseError, CheckError, CompileError, EvaluationError, EnvironmentError, BytecodeError } from '@wawe-inc/cel'
```

Each error of an expression has a stable `code` (`cost_exceeded`, `unknown_field`, `division_by_zero`…), and errors found before running have `line` and `col`. See [errors](DOCS.md#errors).

## CLI

```bash
cel '1 + 2'                                                      # → 3
cel 'name.startsWith("J") && age >= 18' --vars '{"name": "Jane", "age": 25}'  # → true
cel compile 'x > 10'                                             # → Base64 bytecode
cel eval '<base64>' --vars '{"x": 42}'                           # → true
```

## Supported features

- **Types:** `int` (64-bit via BigInt), `uint`, `double`, `decimal`, `bool`, `string`, `bytes`, `null`, `list`, `map`, `optional`, `timestamp`, `duration` (to the nanosecond), `type`, the type names `google.protobuf.Timestamp` and `google.protobuf.Duration`, and the object types, enums and nullable types (`int?`) declared on an environment
- **Operators:** `+ - * / %`, unary `-`, `== != < <= > >=`, `&& || !`, `in`, `?:`, `.`, `.?`, `[]`, `[?]`
- **Functions:** `size`, `int`, `uint`, `double`, `decimal`, `isDecimal`, `string`, `bool`, `bytes`, `type`, `dyn`, `timestamp`, `duration`, `matches(s, pattern)`
- **String methods:** `contains`, `startsWith`, `endsWith`, `matches`, `size`, `lowerAscii`, `upperAscii`, `trim`, `split`, `substring`, `indexOf`, `lastIndexOf`, `charAt`, `reverse`, `replace`, `join`, `format` (`%s %d %f %e %b %o %x %X`), `strings.quote`, `base64.encode`, `base64.decode`, `base64.encodeUrl`, `base64.decodeUrl`, `regex.replace`, `regex.extract`, `regex.extractAll`
- **Lists and sets:** `sort`, `sortBy`, `slice`, `reverse`, `distinct`, `flatten`, `first`, `last`, `hasAll`, `hasAny`, `hasExactly`, `hasOnly`, `lists.range`, `sets.contains`, `sets.equivalent`, `sets.intersects`
- **Macros:** `all`, `exists`, `exists_one`/`existsOne`, `filter`, `map` (two or three arguments), `has`, `optMap`, `optFlatMap`, `cel.bind`, `reduce`, and the two-variable `all`, `exists`, `existsOne`, `transformList`, `transformMap`, `transformMapEntry` (`counters.all(k, v, v >= 0.0)`)
- **Optionals:** `optional.of`, `optional.ofNonZeroValue`, `optional.none`, `optional.unwrap`, `unwrapOpt`, `hasValue`, `value`, `orValue`, `or`, `[?x]` and `{?k: x}` entries, chaining through `.?` and `[?]`
- **Field names:** an identifier, or any name in backticks: ``headers.`content-type` ``
- **Timestamps and durations:** arithmetic, comparisons, `getFullYear`, `getMonth`, `getDayOfMonth`, `getDate`, `getDayOfWeek`, `getDayOfYear`, `getHours`, `getMinutes`, `getSeconds`, `getMilliseconds`, with time zones
- **Math:** `math.greatest`, `math.least`, `math.abs`, `math.sign`, `math.ceil`, `math.floor`, `math.round`, `math.trunc`, `math.isNaN`, `math.isInf`, `math.isFinite`, `math.sqrt`, `math.sum`, `math.bit*`

See [the language reference](DOCS.md#language) for every function.

## How it compares

[cel-go](https://github.com/google/cel-go) is CEL's reference implementation, in Go. [@marcbachmann/cel-js](https://github.com/marcbachmann/cel-js) is another CEL for JavaScript, the one the benchmarks run against, and [cel-vm](https://github.com/marvec/cel-vm) the one this library forked.

| | @wawe-inc/cel | cel-go | @marcbachmann/cel-js 8.0 | cel-vm 1.0.6 |
|---|---|---|---|---|
| Type checker | yes | yes | yes | no |
| A cost limit as it evaluates | `maxCost`, and a `Budget` across evaluations | `CostLimit` | no | no |
| The cost, estimated before it runs | `estimateCost` | `EstimateCost` | no | no |
| A narrower standard library | `library` | `StdLibSubset` | no | no |
| `matches` | RE2, in linear time | RE2, in linear time | JavaScript's `RegExp`, which can backtrack | JavaScript's `RegExp` |
| Decimals | `decimal` | no | no | no |
| A fold over a list | `reduce` | no | no | no |
| Custom macros | no | yes | yes | no |
| Asynchronous custom functions | no | — | yes | no |
| A compiled expression to store | bytecode | a checked AST, as protobuf | the source text | bytecode |

The ported conformance tests run against each JavaScript library with `bun run bench/conformance.js`: every test that evaluates an expression without an environment, its value compared in one form for all (an int and a uint as a `BigInt`, a map's keys as strings, a timestamp to the millisecond). cel-js runs with optional types on and mixed literals allowed.

| Tests passed | @wawe-inc/cel | @marcbachmann/cel-js 8.0 | cel-vm 1.0.6 |
|---|---:|---:|---:|
| CEL (1,185) | 1,185 | 1,065 | 1,105 |
| cel-go's extensions (728): strings, math, lists, sets, optionals, two-variable macros, `cel.bind`, base64 | 728 | 167 | 378 |

These are the 1,913 tests the suite runs. The 149 this library fails (see [Conformance](#conformance)) are left out for all three; cel-js passes 2 of them, `type(int)` and `type(type)`.

## Benchmarks

Each row times one evaluation of an expression compiled once; [marcbachmann/cel-js](https://github.com/marcbachmann/cel-js) 8.0 evaluates the same expression, parsed once. Measured with `bun run bench` on an Apple M-series machine (Bun 1.4.5): the median of 5 runs of 1,000,000 iterations, the lowest of three `bun run bench` runs.

| Expression | ns/op | cel-js ns/op |
|------------|------:|-------------:|
| `1 + 2 * 3` | 19 | 39 |
| `(x + y) * z` | 64 | 92 |
| `x > 100 && y < 50` | 53 | 75 |
| `s.contains("world")` | 55 | 79 |
| `x > 0 ? "pos" : "neg"` | 47 | 47 |
| `5u + 3u` | 24 | 39 |
| `[1, 2, 3, 4, 5]` | 51 | 38 |
| `l[2]` | 38 | 40 |
| `m.x` | 44 | 34 |
| `l.exists(v, v > 3)` | 159 | 192 |
| `l.filter(v, v % 2 == 0)` | 345 | 329 |
| `l.map(v, v * 2)` | 220 | 289 |
| `x > 0 && y > 0 && x + y < 100` | 125 | 172 |

Arithmetic, comparisons, `contains` and the `&&` chain run 1.4× faster than cel-js, and an expression of literals, which folds to one constant, 1.6–2.1× as fast. `exists` and `map` are 1.2–1.3× faster, and `filter` is 5% slower. The ternary and indexing are about the same. A list literal and a map's field are 1.3× slower.

In an environment, with the values the host gives as strings, as JSON gives them (cel-js has no decimal type to compare with):

| Expression | ns/op |
|------------|------:|
| `q.bid > 100.5`, `bid` a decimal given as `"101.25"` | 125 |
| `q.ask - q.bid < 0.1` | 271 |
| `q.bid / q.ask > 0.99` | 569 |
| `now > timestamp("2025-07-01T09:30:00Z")`, `now` an RFC 3339 string | 293 |
| `q.at < now`, `at` nanoseconds as a string | 284 |
| `qs[0].bid > 1`, failing on an empty list | 526 |

They run after the cases above, in the same process; alone, each takes 15–45% less.

Compared with cel-vm 1.0.6 in one process, `exists` takes 40% of the time, `filter` half and `map` a third: a loop's pass runs half the instructions, and `filter` and `map` append in place where cel-vm copied the list on each pass. An expression of literals folds whole and takes about half the time. Comparisons, the list literal, indexing, a map's field and the `&&` chain are 10–15% faster, and other arithmetic and the ternary about the same. A call such as `contains` is 9% slower, the price of charging its arguments to the cost limit and of an evaluation's error being thrown once its state is put back. Compiling in an environment adds a type-checking pass to parsing.

## Conformance

1,919 of the 2,068 ported conformance tests pass (from cel-expr/cel-conformance, where cel-spec's tests moved), and all 314 ported marcbachmann/cel-js tests (all but `2 ** 10`: CEL has no `**`). Of the 149 that fail, 128 need protobuf messages, 17 expect an unknown method to fail at evaluation rather than at compile time, 2 need a container to resolve names, and 2 test `type()` of a type without an environment (see below).

The test suite also checks the checker: wherever it accepts an expression, the value the expression evaluates to must have the type it reported. A fuzzer runs 10,000 random expressions in CI against the same promises, and holds 2,000 random trees of literals, which the compiler folds, to what evaluating them gives; the regex engine is held to Go's regexp.

### Divergences

| Area | @wawe-inc/cel | cel-spec | Reason |
|------|--------|----------|--------|
| **Messages** | Plain JS objects, typed by `registerType` | Protobuf messages | No protobuf schema in JS runtimes |
| **Enums** | `registerEnum` declares string values; `Status.SHIPPED` is the string `"SHIPPED"` | Protobuf enums, whose values are ints | A JS host's enum values are strings already |
| **Nullable types** | `T?` for any type, `decimal?` included, compared with `null` as cel-go's wrapper types are | Wrapper types for scalars (`google.protobuf.DoubleValue`) | Wrapper types are protobuf's |
| **uint at runtime** | `uint` and `int` are both `BigInt`. The checker's types decide where it knows them. Where it does not (`dyn`), a uint keeps its kind only through arithmetic and `dyn()`: one bound by `cel.bind` or a loop, held in an optional, a list or a map, or read from the activation without an environment, is an int, and a uint and an int behind `dyn` mix in arithmetic (`dyn(1u) - 2` is `-1`) | Distinct types; cel-go refuses the mix | A `BigInt` does not say which it is |
| **Regex** | RE2 syntax on this library's own linear-time engine, charged to the cost limit. Unicode classes come from JavaScript's tables, by the names RE2 accepts (Go 1.25+ also accepts `\p{Letter}` and lower-case names) | RE2 | No native RE2 in JS, and `RegExp` can backtrack without bound |
| **Type values** | `type()` gives the type's name as a string, equal to the type identifier: `type(x) == int` holds. In an environment that declares its variables `type(int)` is `type`; otherwise `int` may name a variable, and it is `string` | First-class type values | Types as strings need no new value kind |
| **Qualified names** | In an environment, `a.b.c` resolves to the longest declared prefix; without one, to `a`'s field `b`'s field `c`. No containers | A container resolves names | Containers serve protobuf packages |
| **Extensions** | `math.sum` adds up a list, and `list.reduce(acc, x, init, step)` folds one, as cel-go's lead proposed in [cel-spec#143](https://github.com/google/cel-spec/issues/143) | No such functions | CEL has no fold |
| **Decimals** | A `decimal` type as decimal.js has it at 34 digits. A remainder whose quotient needs more than 34 digits and a value of more than 100 significant digits are errors; `decimal()` reads digits only, not `0x`, `_`, `Infinity` or `NaN` | No decimal type | Exact amounts, in bounded time. Its overloads apply only where an operand is a decimal |
| **Declared values** | A declared `decimal`, `timestamp` or `duration` is read from a string, a `Date` or a `BigInt` | Values of the type | How a JS host passes them is up to the binding |
| **Error codes** | Every error of an expression has a stable `code` | Errors have messages only | So hosts need not parse messages |
| **`getMilliseconds()` of a duration** | The milliseconds within the second, as the conformance tests have it; `int(d)` gives the whole in nanoseconds | cel-go gives the whole duration in milliseconds | The conformance tests are the spec's |
| **The zero timestamp** | `optional.ofNonZeroValue()` takes the Unix epoch, protobuf's zero `Timestamp`, as zero | cel-go takes Go's zero time, `0001-01-01T00:00:00Z` | cel-spec's zero is the message's |
| **`strings.quote`** | ASCII control characters other than `\a \b \f \n \r \t \v`, and DEL, are written `\xHH` | cel-go writes them as they are | The result prints as it reads |

## Architecture

The pipeline is strictly sequential: source → Lexer → Parser → Checker → Compiler → Bytecode → VM.

```
src/lexer.js       — hand-written tokeniser
src/parser.js      — recursive-descent, plain-object AST
src/types.js       — type model: parsing, assignability, signatures
src/library.js     — the standard library's overloads
src/checker.js     — macro expansion, name resolution, type inference
src/compiler.js    — AST → bytecode; constant folding, variable pre-resolution
src/bytecode.js    — binary encode/decode with operand checks, Base64 serialisation
src/vm.js          — while/switch dispatch loop with a cost counter
src/decimal.js     — the decimal type's arithmetic, as decimal.js at 34 digits
src/analyze.js     — what a checked expression reads, and the most it can cost
src/regex.js       — RE2 for matches() and the regex extension, in linear time
src/errors.js      — error codes, locations and "did you mean"
src/pipeline.js    — source to bytecode, shared by compile() and Environment
src/environment.js — Environment: declarations, library subset, limits
src/index.js       — public API
```

See [IMPLEMENTATION.md](IMPLEMENTATION.md) for detailed design decisions.

## Contributing

```bash
bun test                      # all tests
bun run test:node             # the same tests under Node
bun run typecheck             # the TypeScript declarations
bun run bench                 # benchmark against cel-js
bun run bench/conformance.js  # the conformance tests against cel-js
```

Tests are written with Node's built-in `node:test`. No test framework dependencies.

## License

MIT. Copyright Martin Večeřa and Wawe Inc.; see [LICENSE](LICENSE) and, for the works it derives from, [NOTICES](NOTICES).
