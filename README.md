![GitHub License](https://img.shields.io/github/license/wawe-inc/cel) ![NPM Version](https://img.shields.io/npm/v/%40wawe-inc%2Fcel)

# @wawe-inc/cel

[API Reference](DOCS.md) · [Architecture](IMPLEMENTATION.md) · [Changelog](CHANGELOG.md) · [License](LICENSE) · [Notices](NOTICES)

[Common Expression Language](https://github.com/google/cel-spec) (CEL) for JavaScript, built to run expressions written by someone else: a static type checker, a bytecode VM with a cost limit, and a standard library you can narrow to what expressions may call. No runtime dependencies.

It is a fork of [cel-vm](https://github.com/marvec/cel-vm) by Martin Večeřa, whose bytecode VM it keeps: an expression compiles once to bytecode that evaluates in a tight dispatch loop, and can be stored as Base64 and loaded without re-parsing.

What the fork adds:

- **Type checking.** Declare variables, object types, enums, nullable fields (`decimal?`) and functions with CEL types; every expression compiled in an `Environment` is checked against them, and `env.check()` gives the type of its result. A misspelt field (`did you mean 'qty'?`), `double * int`, a status no enum has or a method on the wrong receiver is refused before anything runs, wherever it hides in the expression; `env.validate()` gives every issue at once, with where each is and a stable code.
- **A cost limit.** `limits.maxCost` bounds one evaluation: a loop's pass costs its body's instructions and a value built or read whole its size, so nested loops, doubled values, deep comparisons and regular expressions stop within milliseconds. A `Budget` bounds many evaluations together and tells what each spent, and `env.estimateCost()` bounds one before it runs, given the sizes of what it reads.
- **A library subset.** `library: { include }` or `{ exclude }` narrows the functions, methods and macros expressions may call; `libraryNames` lists them, to pin an allow-list to.
- **Linear-time regular expressions.** `matches` takes RE2's syntax, as cel-spec has it, on an engine of its own that finds a match in time linear in the string, whatever the pattern, where JavaScript's `RegExp` can backtrack for minutes.
- **What an expression reads.** `env.analyze()` gives the variables, paths and literals an expression reads, followed through loops, so a host can skip one nothing it reads changed for.
- **Sealed objects.** An expression reads only own properties of the objects it is given: nothing of a prototype is reachable.
- **Exact decimals.** An extension type, `decimal`, behaves as decimal.js does at 34 significant digits, rounded half up: `stock.qty * stock.price == 0.3` holds where doubles would miss it, and a declared decimal reads the host's string (`'5000.25'`) or its decimal.js or Prisma `Decimal` as it is.
- **Values in the host's forms.** A value declared `decimal`, `timestamp` or `duration` may be a string as JSON or a database gives it (`'1.5s'`, an RFC 3339 string, nanoseconds since the epoch), a `Date` or a `BigInt`: it is read as one where an expression reads it.
- **The rest of CEL.** Nanosecond timestamps and durations, optional chaining (`order.?lines[0].qty`), `optMap` and `optFlatMap`, `{?key: value}` entries, two-variable comprehensions (`counters.all(k, v, v >= 0.0)`, `transformMap`), cel-go's lists and sets extensions (`orders.sortBy(o, o.at).slice(0, 3)`, `first()`, `last()`), `math.sqrt`, `math.sum`, every `format` clause, base64, quoted field names, and cel-spec's precedence and string order, and cel-go's `homogeneousAggregateLiterals` option.
- **Fixes.** Nested comprehensions read the right variables, `filter` and `map` run in linear time, type names are values (`type(x) == int`), and unbound variables are errors: 1,919 of the 2,068 ported conformance tests pass, where cel-vm passed 911 of its 1,060.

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
env.check('customer.credt > 1.0')      // throws CheckError: no field 'credt' on Customer at 1:9
env.check('customer.credit * 2 > 1.0') // throws CheckError: no such overload: double * int at 1:17

const giftsSince = env.program('orders.filter(o, o.placedAt >= start && o.type == "GIFT").size()')
giftsSince({
  customer: { credit: 10_000, spent: 5_000 },
  orders: [{ id: 'a', type: 'GIFT', status: 'NEW', qty: 1, placedAt: 120 }],
  start: 100,
})  // → 1n
```

## API

### Environment — checked expressions

An `Environment` holds the declarations expressions are checked and evaluated against.

| Method | |
|--------|---|
| `registerVariable(name, type)` | a variable of a type: `'double'`, `'list<Order>'`, `'map<string, double>'`, `'dyn'` |
| `registerType(name, fields)` | an object type: `{ qty: 'double', lines: 'list<Line>' }` |
| `registerFunction(signature, impl)` | a typed function: `'clamp(double, double, double): double'`, or a method: `'Order.total(double): double'` |
| `registerFunction(name, arity, impl)` | a function of `dyn` arguments |
| `registerMethod(…)` | a method, by signature or by name and arity |
| `extend()` | a child environment that holds the parent's declarations and adds its own |
| `registerEnum(name, values)` | a string of a fixed set: a literal of none of them compared with one fails the check |
| `registerOperator(signature, impl)` | an operator for types the standard library leaves it out for: `'Vec + Vec'`, `'Money * int: Money'` |
| `registerConstant(name, type, value)` | a constant substituted at compile time |
| `check(src)` | the type of the expression's result |
| `estimateCost(src, { sizes })` | the most an evaluation may cost, given the sizes of what it reads |
| `analyze(src)` | the variables, paths, functions and literals an expression reads |
| `validate(src, { type })` | every issue, with where each is, without throwing |
| `toJSON()` / `Environment.fromJSON(json)` | the declarations as JSON, and an environment of them that checks alike |
| `run(src, activation, { budget })` | an evaluation within a `Budget` that several share, charged what it spent |
| `compile(src)` / `program(src)` / `run(src, activation)` | compile, compile to a callable, or evaluate once |

See [DOCS.md](DOCS.md#environment-api) for the full reference, [types](DOCS.md#types) and [limits](DOCS.md#limits-and-untrusted-expressions).

### Standalone functions — unchecked expressions

```js
import { run, program, compile, evaluate, toBase64, fromBase64 } from '@wawe-inc/cel'

run('1 + 2 * 3')                              // → 7n
run('name.startsWith("J")', { name: 'Jane' }) // → true

const positive = program('x > 0 && y < 100')
positive({ x: 10n, y: 5n })                   // → true

const bytecode = compile('score > 90')
evaluate(fromBase64(toBase64(bytecode)), { score: 95n })  // → true
```

The standalone functions leave types to evaluation, as cel-vm did, refusing only a call with a number of arguments none of its overloads takes, and apply no cost limit.

### Activation values

| CEL type | JavaScript type | Example |
|----------|----------------|---------|
| `int` / `uint` | `BigInt` | `42n` |
| `double` | `number` | `3.14` |
| `decimal` | a string of its digits, a `BigInt`, a `number`, or a decimal library's object (decimal.js, Prisma's `Decimal`) | `'5000.25'` |
| `string` | `string` | `'hello'` |
| `bool` | `boolean` | `true` |
| `null` | `null` | `null` |
| `timestamp` | `Date`, RFC 3339 string, or nanoseconds since the epoch as a `BigInt` or a string of digits | `'1751378410000000001'` |
| `duration` | duration string, or nanoseconds as a `BigInt` or a string of digits | `'1.5s'` |
| `list` | `Array` | `[1n, 2n, 3n]` |
| `map` | `Map` or plain object | `new Map([['a', 1n]])` |
| object type | plain object or `Map` | `{ qty: 1.5 }` |
| `bytes` | `Uint8Array` | `new Uint8Array([0x48])` |

A `decimal`, `timestamp` or `duration` is read from these forms where it is declared, in an environment. An `int` is a `BigInt` and a `double` a `number`, and CEL does not mix them in arithmetic: write `2.0` where a double is meant, or declare amounts as `decimal`, which takes an int exactly (`qty * 2`). A decimal comes back as its string. See [DOCS.md](DOCS.md#activation-values).

### Errors

```js
import { LexError, ParseError, CheckError, CompileError, EvaluationError, EnvironmentError, BytecodeError } from '@wawe-inc/cel'
```

`LexError`, `ParseError` and `CheckError` carry `line` and `col`. `EvaluationError` is also what the cost limit throws. See [DOCS.md](DOCS.md#error-types).

## CLI

```bash
cel '1 + 2'                                                      # → 3
cel 'name.startsWith("J") && age >= 18' --vars '{"name": "Jane", "age": 25}'  # → true
cel compile 'x > 10'                                             # → Base64 bytecode
cel eval '<base64>' --vars '{"x": 42}'                           # → true
```

## Supported features

- **Types:** `int` (64-bit via BigInt), `uint`, `double`, `decimal`, `bool`, `string`, `bytes`, `null`, `list`, `map`, `optional`, `timestamp`, `duration` (to the nanosecond), `type`, and object types declared on an environment
- **Operators:** `+ - * / % **`, unary `-`, `== != < <= > >=`, `&& || !`, `in`, `?:`, `.`, `.?`, `[]`, `[?]`
- **Functions:** `size`, `int`, `uint`, `double`, `decimal`, `isDecimal`, `string`, `bool`, `bytes`, `type`, `dyn`, `timestamp`, `duration`
- **String methods:** `contains`, `startsWith`, `endsWith`, `matches`, `size`, `lowerAscii`/`toLowerCase`, `upperAscii`/`toUpperCase`, `trim`, `split`, `substring`, `indexOf`, `lastIndexOf`, `charAt`, `reverse`, `replace`, `join`, `format` (`%s %d %f %e %b %o %x %X`), `strings.quote`, `base64.encode`, `base64.decode`
- **Lists and sets:** `sort`, `sortBy`, `slice`, `reverse`, `distinct`, `flatten`, `lists.range`, `sets.contains`, `sets.equivalent`, `sets.intersects`
- **Macros:** `all`, `exists`, `exists_one`/`existsOne`, `filter`, `map` (two or three arguments), `has`, `optMap`, `optFlatMap`, `cel.bind`, and the two-variable `all`, `exists`, `existsOne`, `transformList`, `transformMap` (`counters.all(k, v, v >= 0.0)`)
- **Optionals:** `optional.of`, `optional.ofNonZeroValue`, `optional.none`, `hasValue`, `value`, `orValue`, `or`, `[?x]` and `{?k: x}` entries, chaining through `.?` and `[?]`
- **Field names:** an identifier, or any name in backticks: ``headers.`content-type` ``
- **Timestamps and durations:** arithmetic, comparisons, `getFullYear`, `getMonth`, `getDayOfMonth`, `getDate`, `getDayOfWeek`, `getDayOfYear`, `getHours`, `getMinutes`, `getSeconds`, `getMilliseconds`, with time zones
- **Math:** `math.greatest`, `math.least`, `math.max`, `math.min`, `math.abs`, `math.sign`, `math.ceil`, `math.floor`, `math.round`, `math.trunc`, `math.isNaN`, `math.isInf`, `math.isFinite`, `math.sqrt`, `math.bit*`

See [DOCS.md](DOCS.md#built-in-functions) for every signature.

## Benchmarks

Evaluation of an expression compiled once, against [marcbachmann/cel-js](https://github.com/marcbachmann/cel-js) 8.0 evaluating the expression it parsed once. Measured with `bun run bench` on an Apple M-series machine (Bun 1.4.5): the median of 5 runs of 1,000,000 iterations, the lowest of three `bun run bench` runs.

| Expression | ns/op | cel-js ns/op |
|------------|------:|-------------:|
| `1 + 2 * 3` | 37 | 41 |
| `(x + y) * z` | 66 | 97 |
| `x > 100 && y < 50` | 57 | 89 |
| `s.contains("world")` | 57 | 84 |
| `x > 0 ? "pos" : "neg"` | 49 | 56 |
| `5u + 3u` | 46 | 48 |
| `[1, 2, 3, 4, 5]` | 71 | 45 |
| `l[2]` | 51 | 50 |
| `m.x` | 52 | 39 |
| `l.exists(v, v > 3)` | 372 | 211 |
| `l.filter(v, v % 2 == 0)` | 561 | 438 |
| `l.map(v, v * 2)` | 503 | 347 |
| `x > 0 && y > 0 && x + y < 100` | 171 | 204 |

Arithmetic, comparisons, a call such as `contains`, the ternary and the `&&` chain run 1.1–1.6× faster than cel-js, and uint arithmetic and an index level with it. A list literal and a field are 1.3–1.6× slower. The comprehension macros are 1.3–1.8× slower here, after the other cases; run one to a process, `filter` and `map` are 5–7% faster than cel-js and `exists` 10% slower, as JavaScriptCore optimises the dispatch loop for what ran before. The last `&&` chain varies from 170 to 300 ns from run to run.

Against cel-vm 1.0.6 on the same expressions in one process, arithmetic, field access and uint arithmetic are level; comparisons, the ternary, the list literal and an index are 9–21% faster, `exists` 15% and `filter` 27%, and `map` takes about a third of the time. `filter` and `map` append to their result in place, where cel-vm copied it each pass, and a pass runs fewer instructions. A call such as `contains` is up to 20% slower, which is counting its arguments against the cost limit, and the last `&&` chain about 9%. Compiling in an environment costs a type-checking pass on top of parsing.

## cel-spec conformance

1,919 of the 2,068 conformance tests ported pass (from cel-expr/cel-conformance, where cel-spec's moved), and all 325 marcbachmann/cel-js compatibility tests. Of the 149 left, 128 need protobuf messages, 17 want an unknown method to fail at evaluation rather than at compile time, 2 a container to resolve names in, and 2 `type()` of a type without an environment (see below). The test suite also holds the checker to the values expressions evaluate to: wherever it accepts an expression, the value must be of the type it gave.

### Divergences

| Area | @wawe-inc/cel | cel-spec | Reason |
|------|--------|----------|--------|
| **Proto messages / enums** | Plain JS objects, typed by `registerType` | Proto schema types | No protobuf schema in JS runtimes |
| **uint at runtime** | `uint` and `int` are both `BigInt`. In an environment the checker's types make uint arithmetic run as uint; without one, only uint literals and `uint()` results are tracked | Distinct | A `BigInt` does not say which it is |
| **Regex** | RE2's syntax, matched in time linear in the string by this library's own engine, and charged to the cost limit; Unicode classes (`\p{Greek}`) as JavaScript's tables have them, by the names RE2 takes, where Go's regexp also takes `\p{Letter}` and names in any case | RE2 | No native RE2 in JS, and JavaScript's own `RegExp` backtracks without bound |
| **Type values** | `type()` gives the type's name as a string, equal to the type identifier | First-class type values | `type(x) == int` holds; in an environment `type(int)` is `type`, without one `string` |
| **Equality of mixed types** | `false` at runtime | Error unless checked | In an environment the checker refuses most of them first |
| **Qualified names** | In an environment, `a.b.c` resolves to the longest variable declared of its prefixes, as cel-spec has it; without one, it is `a`'s field `b`'s field `c`. No container | A container resolves names within it | Containers serve protobuf packages |
| **Extensions** | A string indexes by code point (`"abc"[1]`); `int`, `uint` and `double` take a bool | Neither | Kept from cel-vm |
| **Decimals** | A `decimal` type as decimal.js has it at 34 digits, its operators and `decimal()`, `isDecimal()`; a remainder of a quotient past 34 digits and a value past 100 digits are refused, and `decimal()` reads decimal digits only, not decimal.js's `0x`, `_`, `Infinity` or `NaN` | No decimal type | Exact amounts; an extension, as cel-go's are, that leaves the rest as it is: its overloads apply only where an operand is a decimal |
| **Declared values** | A declared `decimal`, `timestamp` or `duration` is read from a string, a `Date` or a `BigInt` of the host | Values of the type | How a JS host passes them is the binding's to say |
| **`strings.quote`** | Control characters other than `\a \b \f \n \r \t \v` as `\xHH` | cel-go writes them as they are | The result prints as it reads |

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
src/analyze.js     — what a checked expression reads
src/regex.js       — RE2 for matches(), in linear time
src/errors.js      — error codes, locations and "did you mean"
src/pipeline.js    — source to bytecode, shared by compile() and Environment
src/environment.js — Environment: declarations, library subset, limits
src/index.js       — public API
```

See [IMPLEMENTATION.md](IMPLEMENTATION.md) for detailed design decisions.

## Contributing

```bash
bun test                 # all tests
bun run test:node        # the same tests under Node
bun run typecheck        # the TypeScript declarations
bun run bench            # benchmark against cel-js
```

Tests are written with Node's built-in `node:test`. No test framework dependencies.

## License

MIT. Copyright Martin Večeřa and Wawe Inc.; see [LICENSE](LICENSE) and, for the works it derives from, [NOTICES](NOTICES).
