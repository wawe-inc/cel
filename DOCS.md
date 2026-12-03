# @wawe-inc/cel API Reference

## Core API

### `compile(src, options?)`

Compile a CEL source string to bytecode.

```js
import { compile } from '@wawe-inc/cel'

const bytecode = compile('x > 0 && y < 100')
```

**Parameters:**
- `src` — CEL expression string
- `options.debugInfo` — include line/column debug info (default: `false`)
- `options.cache` — use compilation cache (default: `true`)
- `options.env` — environment config from `env.toConfig()` (for custom functions/constants)

**Returns:** `Uint8Array` — encoded bytecode

### `evaluate(bytecode, activation?, customFunctionTable?)`

Evaluate compiled bytecode against an activation map.

```js
import { compile, evaluate } from '@wawe-inc/cel'

const bytecode = compile('x + y')
evaluate(bytecode, { x: 10n, y: 5n })  // → 15n
```

**Parameters:**
- `bytecode` — output of `compile()`
- `activation` — variable bindings `{ name: value }`
- `customFunctionTable` — array of custom function implementations (from `env.toConfig().functionTable`)

### `program(src, options?)`

Compile a CEL expression and return a callable function. The returned function accepts an activation object and evaluates the expression. Compiles and decodes once at call time — subsequent invocations of the returned function run the VM directly with no decode overhead. **This is the recommended API for repeated evaluation** (e.g. evaluating the same expression in a loop against different activations).

```js
import { program } from '@wawe-inc/cel'

const check = program('age >= 18')
check({ age: 25n })  // → true
check({ age: 12n })  // → false
```

**Parameters:**
- `src` — CEL expression string
- `options` — same options as `compile()`

**Returns:** `(activation?: object) => *` — callable that evaluates the compiled expression

### `run(src, activation?, options?)`

Convenience: compile + evaluate in one call, with caching.

```js
import { run } from '@wawe-inc/cel'

run('age >= 18', { age: 25n })  // → true
```

**Parameters:**
- `src` — CEL expression string
- `activation` — variable bindings `{ name: value }`
- `options` — same as `compile()` options (`debugInfo`, `cache`, `env`). When `options.env` is provided, its `functionTable` is automatically passed to evaluate.

### `toBase64(bytecode)` / `fromBase64(base64)`

Serialise bytecode to Base64 and deserialise it back.

```js
import { compile, toBase64, fromBase64, evaluate } from '@wawe-inc/cel'

const b64 = toBase64(compile('x > 10'))
const bytecode = fromBase64(b64)
evaluate(bytecode, { x: 42n })  // → true
```

---

## Environment API

An `Environment` holds the declarations expressions are checked and evaluated against: variables, object types, constants, custom functions and methods, the part of the standard library expressions may call, and the limits of parsing and evaluation.

Every expression compiled in an environment is **type-checked**. The standalone `compile()`, `program()` and `run()` are not: they leave types to evaluation, and refuse only a call with a number of arguments none of its overloads takes.

### Creating an Environment

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({
  limits: {
    maxAstNodes: 1_000,       // max AST nodes (default: no limit)
    maxDepth: 32,             // max nesting of parentheses, lists and maps (default: no limit)
    maxListElements: 100,     // max elements in a list literal (default: no limit)
    maxMapEntries: 100,       // max entries in a map literal (default: no limit)
    maxCallArguments: 8,      // max function call arguments (default: no limit)
    maxCost: 1_000_000,       // max cost of one evaluation, a few milliseconds of work (default: no limit)
  },
  library: { exclude: ['matches'] },  // or { include: [...] }
  homogeneousAggregateLiterals: true, // refuse [1, "a"] (default: false)
})
```

The parse limits are enforced at **parse time** and throw `ParseError`. `maxCost` is enforced at evaluation and throws `EvaluationError` (see [Limits](#limits-and-untrusted-expressions)).

`homogeneousAggregateLiterals`, as cel-go's option of that name, refuses a list or map literal whose elements, keys or values are of more than one type: `[stock.sku, stock.qty]` is a `CheckError` rather than a `list<dyn>`. `dyn` and an empty literal fit any type.

### `env.registerVariable(name, type)`

The name is an identifier or a dotted name, `a.b`: an expression that selects `a.b.c` reads the variable `a.b.c` where one is declared, else the field `c` of a variable `a.b`, else the fields of `a`, the longest declared name winning as cel-spec has it. A loop or `cel.bind` variable `a` hides them all.

Declare a variable of a type. Calling this at least once enables **strict mode**: a reference to an undeclared variable throws `CompileError`, with where it is and the declared name it may misspell.

```js
env.registerVariable('credit', 'double')
env.registerVariable('orders', 'list<Order>')
env.registerVariable('counters', 'map<string, double>')
env.registerVariable('anything', 'dyn')
```

A type is written as a string (see [Types](#types)). An expression may only do with a variable what its type allows: `credit * 2.0` checks, `credit * 2` and `credit.contains("1")` throw `CheckError`. Values are not checked against their declared types at evaluation: a value of another type makes the operations on it fail there.

`int` and `uint` are both `BigInt` at runtime. In an environment, arithmetic the checker finds to be of uints, `type()` of a uint and the uint results of the `math.bit*` functions run as uint wherever the values come from; without one, only uint literals and `uint()` results are tracked. A `dyn` holding a `BigInt` takes whichever of the two the call it meets needs: `math.max(d, 1)` with `d` of 2^64−1 is typed `int` though it is no int64. Declare such values with their type rather than `dyn` where it matters.

If no variable is declared (permissive mode), any name is accepted and has type `dyn`.

### `env.registerType(name, fields)`

Register an object type: a value of the activation (a plain object or a `Map`) with these fields, each of the type its string names.

```js
env
  .registerType('Order', { id: 'string', qty: 'double', status: 'string', lines: 'list<Line>' })
  .registerType('Line', { price: 'double' })
  .registerVariable('orders', 'list<Order>')

env.check('orders.exists(o, o.lines[0].price > 1.0)')  // → 'bool'
env.check('orders[0].qtty')                            // throws CheckError: no field 'qtty' on Order
```

A field may name a type registered later, or the type itself. A type no declaration names may be left unregistered until a compile needs it; a declaration that names an unregistered type throws `EnvironmentError` at compile time. `int`, `list` and the other built-in names cannot be registered, nor a single capital letter, which names a type parameter.

### `env.registerFunction(signature, impl)`

Register a custom function typed by its signature: `name(params): result`, or `receiver.name(params): result` for a method.

```js
env.registerFunction('clamp(double, double, double): double', (v, lo, hi) => Math.min(Math.max(v, lo), hi))
env.registerFunction('Order.total(double): double', (order, price) => order.qty * price)
env.registerFunction('fin.round2(double): double', (v) => Math.round(v * 100) / 100)
env.registerFunction('firstOr(list<A>, A): A', (list, fallback) => (list.length ? list[0] : fallback))
```

- A name may be qualified, as `fin.round2`, and is called that way: `fin.round2(x)`.
- What stands before the last dot is a receiver only where it is a type, so register an object type before the methods it receives.
- A single capital letter is a type parameter: `firstOr([1, 2], 0)` is an `int`, `firstOr([1], "a")` throws `CheckError`.
- Several overloads may share a name if their parameters differ. The checker picks the one the arguments take; where arguments of `dyn` leave several, the call throws `CheckError`, and converting the arguments picks one.
- A custom function of a built-in's name extends it: its overloads are tried first, the built-in's after.
- A method's implementation takes its receiver first.

### `env.registerFunction(name, arity, impl)`

Register a custom global function whose arguments and result are `dyn`. Functions can be overloaded by arity.

```js
env.registerFunction('isAdult', 1, (age) => age >= 18n)
env.registerFunction('fmt', 1, (s) => `[${s}]`)
env.registerFunction('fmt', 2, (s, n) => `[${s}:${n}]`)
```

### `env.registerMethod(signature, impl)` / `env.registerMethod(name, arity, impl)`

Register a custom method, typed by its signature as above (`'string.title(): string'`), or by name and arity, on a receiver of any type with arguments and a result of `dyn`.

```js
env.registerMethod('reverse', 0, (receiver) => [...receiver].reverse().join(''))
env.registerMethod('string.shout(): string', (s) => s.toUpperCase() + '!')
```

### `env.analyze(src)`

What an expression reads, so a host that knows what changed since it last ran can skip it where nothing it reads did. CEL has no such call; cel-go gives the checked AST, which this walks.

```js
env.analyze('orders.exists(o, o.qty > 1 && o.status == "NEW") && prices.base > 0')
// {
//   variables: ['orders', 'prices'],
//   paths: ['orders[].qty', 'orders[].status', 'prices.base'],   // each read whole
//   elements: ['orders'],                                           // which elements there are, read by the loop
//   functions: [],
//   literals: [{ value: 'NEW', path: 'orders[].status', line: 1, col: 39 }],
// }
```

A path is a variable and the steps into it: `.field` (a field, or a map's key written as one), `[0]` or `["key"]` (an index or a key written in the expression), and `[]` (any element of a list or value of a map, as a loop variable or a computed key reads). A path in `paths` is read whole, everything under it; one in `elements` is a list or a map of which a loop, `size()` or `in` reads which elements or keys there are. A loop variable, a `cel.bind` and a map's value are followed into the paths they read; a list passed whole to a function (`sort()`, a custom function) is read whole. Both over-approximate: an expression reads nothing outside them. `literals` are the string literals a path is compared with (`==`, `!=`, `in`) or looked up by (`m["key"]`, `"key" in m`), for checks of a host's own, as "this key is one of the document's ids". It throws what `check()` throws.

### `env.validate(src, options?)`

Every issue of an expression, without throwing, as cel-go's `Compile` reports them, for an editor or a validator to show them all where they are. The checker goes on past an error it can, taking the node as `dyn`; a syntax error, or one it cannot go past (a macro given the wrong arguments), is the last issue. `options.type`, a type or a list of them, holds the result to them (`dyn` fits any).

```js
env.validate('orders.exists(o, o.qtty > 1) && sizee(orders) > 1', { type: 'bool' })
// {
//   type: null,
//   issues: [
//     { code: 'unknown_field', message: "no field 'qtty' on Order (did you mean 'qty'?)", line: 1, col: 19, subject: 'qtty' },
//     { code: 'unknown_function', message: "unknown function 'sizee' (did you mean 'size'?)", line: 1, col: 33, subject: 'sizee' },
//   ],
// }
env.validate('order.total', { type: ['int', 'uint', 'double', 'decimal'] })  // { type: 'decimal', issues: [] }
```

### `env.extend()`

A child environment, as cel-go's `Extend` makes one: it holds the parent's declarations, options and functions, and what it registers is its own, so a declaration of one document's values (an enum of its ids) is cheap to add. Its compile cache starts empty, as its declarations may change what an expression means.

```js
const base = new Environment().registerType('Order', { id: 'string' }).registerVariable('orders', 'list<Order>')
const forDocument = base.extend().registerEnum('OrderId', document.orderIds).registerVariable('pick', 'OrderId')
```

### `env.registerEnum(name, values)`

Register an enum: a type of string that holds one of a fixed set of values. CEL has enums only as protobuf's, whose values are ints; this one's values are the host's strings, read as they are.

```js
env.registerEnum('Status', ['NEW', 'SHIPPED', 'DELIVERED'])
  .registerType('Order', { id: 'string', status: 'Status' })

env.check('o.status == "SHIPED"')       // throws CheckError: 'SHIPED' is no value of Status (NEW, SHIPPED, DELIVERED)
env.check('o.status == Status.SHIPPED')  // → 'bool'
```

An enum keys a map as a string does (`map<Status, int>`), and a string literal key is held to its values: `stock["LOST"]` is a `CheckError`, while `stock[order.status]` takes any string. A value of an enum is a string wherever one is taken (`o.status.startsWith("S")`, `type(o.status) == string`), and beside another string it is one (`[o.status, "x"]` is a `list<string>`). The checker refuses a string literal of none of its values compared with it (`==`, `!=`), looked up among values of it (`in`) or passed for a parameter of it; `Status.SHIPPED` is the value `"SHIPPED"`, as a protobuf enum's constant is, unless `Status` names a variable. A value the host gives is not checked against the set at evaluation.

### `env.registerOperator(signature, impl)`

Overload an operator for types the standard library leaves it out for, as cel-js's `registerOperator` does. The signature is `Left op Right` or `op Operand`, with `: Result` if the result is not the left operand's type; a comparison gives a `bool`.

```js
env.registerType('Vec', { x: 'double', y: 'double' })
  .registerOperator('Vec + Vec', (a, b) => ({ x: a.x + b.x, y: a.y + b.y }))
  .registerOperator('Vec * double', (v, k) => ({ x: v.x * k, y: v.y * k }))
  .registerOperator('Vec < Vec', (a, b) => Math.hypot(a.x, a.y) < Math.hypot(b.x, b.y))
  .registerOperator('-Vec', (v) => ({ x: -v.x, y: -v.y }))
  .registerOperator('string * int', (s, n) => s.repeat(Number(n)))
```

It takes `+ - * / %`, `< <= > >=`, and `-` and `!` of one operand; `==`, `!=` and `in` stay CEL's. An operator the standard library has for the operands (`int + int`, `list<Vec> + list<Vec>`) is refused, so an overload never changes what a built-in expression means. It applies where the checker knows its operands to be of those types: a value of an object type is a plain object, which does not say which type it was declared, so an operand of `dyn` takes the built-in operator. The implementation is called as a custom function is, and its result read as the type it gives.

### `env.registerConstant(name, type, value)`

Register a compile-time constant. Constants are substituted directly into bytecode — zero runtime cost.

```js
env.registerConstant('maxRetries', 'int', 3n)
env.registerConstant('apiUrl', 'string', 'https://api.example.com')
```

**Supported types:** `int`, `uint`, `double`, `string`, `bool`, `bytes`, `null`. Constants take precedence over activation variables with the same name.

### `env.toJSON()` / `Environment.fromJSON(json, implementations?)`

An environment's declarations as plain JSON, as cel-go's environment config: its options, object types, enums, variables, constants, and its functions, methods and operators by their signatures, without their implementations. `Environment.fromJSON()` makes an environment of it that checks and compiles alike, so a browser can check what a server will evaluate, and the JSON documents what expressions may read.

```js
const json = env.toJSON()   // JSON.stringify(env) gives it as well
// {
//   options: { limits: { maxCost: 1000000 }, library: { exclude: ['matches'] } },
//   types: { Order: { id: 'string', status: 'Status' } },
//   enums: { Status: ['NEW', 'SHIPPED'] },
//   variables: { orders: 'list<Order>' },
//   constants: { maxItems: { type: 'int', value: '10' } },
//   functions: ['clamp(double, double, double): double'], methods: [], operators: [],
// }

const copy = Environment.fromJSON(json, {
  'clamp(double, double, double): double': (v, lo, hi) => Math.min(Math.max(v, lo), hi),
})
```

Each type is written as `check()` writes one, and an int or uint constant as its digits, bytes as base64. A function, method or operator takes its implementation by its signature as `toJSON()` writes it; one given none is declared, so expressions that call it check and compile, and an evaluation that calls it throws `EnvironmentError`.

### `env.check(src)`

Check an expression and return the type of its result as a string: `'bool'`, `'double'`, `'list<Order>'`, or `'dyn'` where the checker cannot know it. Throws what `env.compile()` throws. The compiled bytecode is cached with the type, so a later `env.compile()` of the same source is free.

```js
env.check('orders.filter(o, o.qty > 1.0)')  // → 'list<Order>'
env.check('size(orders) > 0')                // → 'bool'
```

### `env.compile(src, options?)`

Compile a CEL expression within this environment.

```js
const bytecode = env.compile('isAdult(user.age)')
```

**Options:**
- `options.debugInfo` — include line/column debug info (default: `false`)
- `options.cache` — use compilation cache (default: `true`). The cache keeps the last 1024 expressions and is cleared when any registration method is called.

### `env.evaluate(bytecode, activation?, options?)`

Evaluate bytecode compiled within this environment, within its cost limit. `options.budget` runs it within a [budget](#budgets) as well, and charges the budget what it spent; `env.run` and a program's function take the same options.

```js
const result = env.evaluate(bytecode, { user: { age: 25n } })
```

### `env.program(src, options?)`

Compile a CEL expression within this environment and return a callable function. Decodes the bytecode once — subsequent invocations run the VM directly. **Recommended for repeated evaluation.**

```js
const check = env.program('user.age >= minAge')
check({ user: { age: 25n } })  // → true
```

### `env.run(src, activation?, options?)`

Convenience: compile + evaluate in one call.

```js
env.run('clamp(score, 0.0, 100.0)', { score: 150 })  // → 100
```

### `env.enableDebug()`

Enable debug source mapping. When enabled, `env.compile()` emits source position debug info, and `env.evaluate()` enriches `EvaluationError` instances with `{line, col}` from the original CEL expression. Returns `this` for chaining.

```js
const env = new Environment().enableDebug()

try {
  env.run('a / b + c', { a: 1n, b: 0n, c: 3n })
} catch (e) {
  console.log(e.line)     // 1
  console.log(e.col)      // 3  (position of '/')
  console.log(e.message)  // "division by zero at 1:3"
}
```

Debug mode is off by default with zero runtime cost when disabled.

### `env.toConfig()`

Produce a plain config object for low-level use with `compile()` and `evaluate()`. Throws `EnvironmentError` where a declaration names an unregistered type.

```js
const config = env.toConfig()
const bytecode = compile('myFn(x)', { env: config })   // checked against config
const result = evaluate(bytecode, { x: 1n }, config.functionTable)
```

`evaluate()` with a function table applies no cost limit; `env.evaluate()` does.

### Complete Example

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({ limits: { maxAstNodes: 500, maxCost: 1_000_000 }, library: { exclude: ['matches'] } })
  .registerType('Order', { id: 'string', type: 'string', status: 'string', qty: 'double', placedAt: 'double' })
  .registerVariable('orders', 'list<Order>')
  .registerVariable('start', 'double')

env.check('orders.exists(o, o.placedAt >= start && o.type == "GIFT")')  // → 'bool'

const placedSince = env.program('orders.filter(o, o.placedAt >= start).size()')
placedSince({
  start: 100,
  orders: [{ id: 'a', type: 'GIFT', status: 'NEW', qty: 1, placedAt: 120 }],
})  // → 1n
```

### Bytecode Portability

Bytecode compiled with custom functions references function IDs that only make sense with the same environment. Use `env.evaluate()` or pass `config.functionTable` to `evaluate()`. Bytecode of version 1 (cel-vm 1.x) does not decode: compile the source again.

---

## Types

A type is written as a string:

| Type | Values |
|------|--------|
| `int`, `uint` | `BigInt` |
| `double` | `number` |
| `decimal` | a decimal as decimal.js has it, at 34 significant digits (see [Decimals](#decimals)); the host gets its string |
| `bool`, `string` | `boolean`, `string` |
| `bytes` | `Uint8Array` |
| `null_type` | `null` |
| `timestamp`, `duration` | values of `timestamp()` and `duration()`, to the nanosecond |
| `list<T>` | `Array` of T; `list` alone is `list<dyn>` |
| `map<K, V>` | `Map`, or a plain object for string keys; `map` alone is `map<dyn, dyn>` |
| `optional<T>` | values of `optional.of()` and the `?.` / `[?…]` operators |
| `T?` | a `T` or `null`, as `decimal?`: compares with `null`, as cel-go's wrapper types |
| `type` | a type, as `int` or `type(x)`: the host gets its name, `'int'`; a timestamp's is `google.protobuf.Timestamp`, a duration's `google.protobuf.Duration` and an optional's `optional_type`, each also an identifier |
| `dyn` | anything: what is done with it is checked at evaluation |
| `Order` | an object type registered with `registerType()` |

The checker follows CEL's standard overloads:

- Arithmetic takes two operands of one numeric type: `double * int` is refused, `double * 2.0` is not. Comparisons take any two numbers: `credit > 3` checks. A decimal takes an int or a uint as well, exactly, and a double as a double: `qty * 2` of a decimal `qty` is a decimal, `qty * 1.5` a double.
- The two branches of `?:` are of one type; `null` stands for an object, an optional or `dyn`.
- A list or map literal of mixed elements is a `list<dyn>` or `map<…, dyn>`, or a `CheckError` with `homogeneousAggregateLiterals`.
- A map's key, in a declared type as in a literal, is an `int`, `uint`, `bool` or `string`: `registerVariable('m', 'map<decimal, int>')` throws `EnvironmentError`.
- `has(x.f)` takes a field of a map, an object type (which must have the field) or `dyn`.
- A macro's loop variable takes the element type of a list, or the key type of a map.
- Type names are values: `type(x) == double`. In permissive mode, a variable of the activation of a type's name (`list`, `map`, `int`…) is read where it is bound.

A `CheckError` names the node it is about: `err.line` and `err.col`, and the message ends with `at line:col`.

---

## Limits and untrusted expressions

An expression written by someone else may try to take the process down. Three things bound what it can do:

1. **Parse limits** (`maxAstNodes`, `maxDepth`, `maxListElements`, `maxMapEntries`, `maxCallArguments`) bound its size. An expression nested deeper than the call stack throws `ParseError` with or without them.
2. **`maxCost`** bounds one evaluation. A pass of a loop costs the instructions of its body, and a string, list, bytes, map or object an operation builds or reads whole costs its length: a concatenation its operands, a call its arguments and its result, `in` the container, and `==`, `!=` and `in` every element and entry they compare, however deep. Code that does not loop runs once and is not counted. Once an evaluation has made a decimal, a custom function's arguments are converted for the host, each list and map charged its length. A result that can outgrow its arguments (`join`, `replace`, `format`) is charged before it is built, and `filter` and `map` append to their result in place, one unit an element. Exceeding the limit throws `EvaluationError` (`cost limit exceeded`) at once, so nested loops, values doubled in a loop, and comparisons of structures that share their parts stop within the limit, whatever they would have reached. A named time zone costs 256 a call, and building its formatter 4,096 more (a fixed offset such as `"+05:30"` needs neither). A unit is a few nanoseconds of work: `orders.exists(o, o.qty > 98.0)` over 100 orders costs about 1,200, two loops nested over them about 100,000, and 1,000,000 bounds an evaluation to a few milliseconds. A [budget](#budgets) bounds several evaluations together.
3. **`library`** narrows what it may call. `libraryNames`, exported, lists every name it takes, sorted: a test that holds an allow-list to it fails when a later version adds a name, rather than the name being allowed. Every built-in is bounded by `maxCost`: `matches` runs RE2's syntax on an engine of this library's own, which finds a match in time linear in the string, whatever the pattern, and is charged as it goes. `dyn` lets an expression past the checker.

```js
new Environment({
  limits: { maxAstNodes: 1_000, maxDepth: 32, maxCost: 1_000_000 },
  library: { exclude: ['dyn'] },
})
```

The library names: the functions (`size`, `int`, `uint`, `double`, `string`, `bool`, `bytes`, `type`, `dyn`, `timestamp`, `duration`, `decimal`, `isDecimal`, `math.*`, `strings.quote`, `base64.encode`, `base64.decode`, `math.sum`, `lists.range`, `sets.contains`, `sets.equivalent`, `sets.intersects`, `optional.of`, `optional.ofNonZeroValue`, `optional.ofNonZero`, `optional.none`), the methods (`contains`, `startsWith`, `endsWith`, `matches`, `substring`, `indexOf`, `lastIndexOf`, `split`, `lowerAscii`, `upperAscii`, `toLowerCase`, `toUpperCase`, `trim`, `replace`, `charAt`, `reverse`, `format`, `join`, `slice`, `sort`, `distinct`, `flatten`, `first`, `last`, the timestamp and duration getters, `hasValue`, `value`, `orValue`, `or`) and the macros (`has`, `all`, `exists`, `exists_one`, `existsOne`, `filter`, `map`, `transformList`, `transformMap`, `sortBy`, `optMap`, `optFlatMap`, `cel.bind`). Operators are always there, and so are custom functions.

Only own properties of the activation and of its objects are read: nothing of a prototype (`toString`, `constructor`, `__proto__`, a list's `length`) is reachable from an expression, even as a variable's name. A timestamp or a duration forged in data (`{"__celTimestamp": true, "ms": …}`) is taken only within the range the VM makes them in.

### Estimating the cost

`env.estimateCost(src, { sizes })` gives the most an evaluation may spend, in `maxCost`'s units, before any runs, as cel-go's `EstimateCost` does with size hints, so an expression that can never finish within the limit is refused where it is written rather than failing each time it runs:

```js
env.estimateCost('orders.all(o, o.lines.all(l, l.price > 0))', { sizes: { orders: 100, 'orders[].lines': 20 } })
// { max: 94128, unbounded: [] }
env.estimateCost('orders.all(o, o.lines.all(l, l.price > 0))', { sizes: { orders: 100 } })
// { max: Infinity, unbounded: ['orders[].lines'] }
```

`sizes` gives the most elements, entries or characters the lists, maps and strings at those paths hold, written as `analyze()` writes paths (`[]` any element). A loop is charged as the VM charges it, from the compiled program: each pass the instructions of its body. An operation that reads or builds a value whole is charged the size of what it reads, and a built-in what it charges as it works. A loop over, or an operation on, a list or map of no given size makes the estimate unbounded, naming it; a string of no given size counts as `stringSize` characters, 32 where unset, and a value declared `dyn` as the size given for its path, or unbounded without one. Over data within the sizes given, an evaluation spends no more than the estimate: it assumes every loop runs to its end and every string its longest.

### Budgets

`maxCost` bounds one evaluation. A `Budget` bounds what several spend together, and tells what one cost, as cel-go's evaluation details report an evaluation's actual cost:

```js
import { Budget } from '@wawe-inc/cel'

const budget = new Budget(5_000_000)
for (const step of steps) {
  for (const rule of rules) rule(step, { budget })  // each runs within what is left, and is charged what it spent
}
budget.spent       // what they spent together
budget.remaining   // what is left

const one = new Budget()
env.run('orders.exists(o, o.qty > 98.0)', { orders }, { budget: one })
one.spent          // what that evaluation cost
```

An evaluation given a budget runs within the less of its environment's `maxCost` and what the budget has left, and is charged what it spent however it ends: its cost where it returns or ends in an error, its limit where it runs past it (`cost limit exceeded`), and what it had spent where a custom function throws. A budget's units are `maxCost`'s, so code that does not loop costs nothing: a budget bounds the loops and the large values of the evaluations it is given, not how many there are.

**Bytecode** is checked as it decodes: every operand against what it refers to, every path for a stack that never runs below where it starts and that meets other paths at one depth, and every jump back for landing on a loop's head from inside the body that head exits over (only `JUMP` may go back), so every pass is charged for what it runs. ITER_NEXT takes only an iterator the program made, APPEND only a list the program is building, and a built-in only as many arguments as one of its overloads. A program that still breaks the VM fails with `EvaluationError` (`malformed program`). Every pass of a loop is charged, so bytecode from a source you do not trust should be evaluated with a cost limit: without one, a hand-written loop can run for ever.

---

## Error Types

```js
import {
  LexError,           // tokenization failures
  ParseError,         // syntax errors
  CheckError,         // type errors, unknown functions, misused macros
  CompileError,       // compilation errors (undeclared vars, unknown functions)
  EvaluationError,    // runtime errors
  EnvironmentError,   // environment configuration errors (duplicate registrations, invalid types)
  BytecodeError,      // bytecode encode/decode errors (corrupt data, bad magic, checksum mismatch)
} from '@wawe-inc/cel'
```

All errors extend `Error` and set `err.name` to their class name. `LexError`, `ParseError`, `CheckError` and `CompileError` include `.line` and `.col` for source location (a `ParseError` for an expression nested too deeply has none). `EvaluationError` includes `.instrIndex` (internal) and, when debug mode is enabled, `.line` and `.col`; it is also what the cost limit throws. An error a custom function throws reaches the caller as it is, not as an `EvaluationError`.

Each error of an expression carries a stable `code`, as Node's errors do (CEL's carry none), so a host tells "the cost limit was hit" from "there is no order yet" without reading messages:

| Class | `code` |
|-------|--------|
| `LexError`, `ParseError` | `syntax`, `too_large` (past a parse limit) |
| `CheckError` | `unknown_field`, `unknown_function`, `unknown_type`, `enum_value`, `no_such_overload`, `not_allowed` (left out of the library), `whole_comparison`, `mixed_literal`, `out_of_range`, `reserved_word`, `invalid` |
| `CompileError` | `unknown_variable`, `unknown_function`, `compile` |
| `EvaluationError` | `cost_exceeded`, `division_by_zero`, `no_such_field`, `no_such_key`, `index_out_of_bounds`, `overflow`, `null_value` (an operation on a null), `no_such_overload`, `no_such_variable`, `malformed_program`, `too_deep`, `invalid_argument` |

An unknown field, variable, function, method or enum value names what it is about (`err.subject`) and what it may misspell: `no field 'qtty' on Order (did you mean 'qty'?)`. A call no overload takes gives its arguments' types (`err.args`).

An evaluation error is a value inside the expression, as CEL's are: `x || true` is `true` whatever `x` is, an unbound variable included. Only an error that reaches the result is thrown. A condition of `?:` that is an error, or no bool, takes neither branch: it is the result, so `user.role == "admin" ? "allow" : "deny"` without a `role` throws rather than allowing. `&&` and `||` take bools: a right side of another kind is an error even where the left side would let it through. `optional.of()` of an error is the error.

`check()` and `compile()` throw `LexError`, `ParseError`, `CheckError`, `CompileError` or `EnvironmentError`; with `maxAstNodes` set, a source of more tokens than `maxAstNodes × (8 + 2 × maxDepth) + 64` could hold (`maxDepth` 64 where unset) is a `LexError` before it is parsed. A call of more than 255 arguments, or an expression whose bytecode operands would not fit their widths (a list literal of 65,536 elements, say), is a `CompileError`. An integer literal outside int64 (or a `u` literal outside uint64) is a `CheckError`.

---

## Activation Values

Pass variables as a plain object. Use the correct JavaScript types:

| CEL type | JavaScript type | Example |
|----------|----------------|---------|
| `int` / `uint` | `BigInt` | `42n` |
| `double` | `number` | `3.14` |
| `decimal` | a string of its digits, a `BigInt`, a `number`, or an object of a decimal library (decimal.js, Prisma's `Decimal`, big.js, bignumber.js), read by its `toString()` | `'5000.25'` |
| `string` | `string` | `'hello'` |
| `bool` | `boolean` | `true` |
| `bytes` | `Uint8Array` | `new Uint8Array([0x48])` |
| `null` | `null` | `null` |
| `timestamp` | a `Date`, an RFC 3339 string, nanoseconds since the Unix epoch as a `BigInt` or a string of digits, or `{ __celTimestamp: true, ms, ns? }` | `'1751378410000000001'` |
| `duration` | a duration string, nanoseconds as a `BigInt` or a string of digits, or `{ __celDuration: true, ms, ns? }` | `'1.5s'` |
| `list` | `Array` | `[1n, 2n, 3n]` |
| `map` | `Map` or plain object | `new Map([['a', 1n]])` |
| object type | plain object or `Map` | `{ qty: 1.5 }` |

A plain object is read by its own properties only, and is a map to `[]`, `in`, `size()`, iteration and `==` alike. A `Map` is read by its own `has()` and `get()`, so a subclass may give keys it does not hold a value. A variable missing from the activation (`undefined`) is an error where it is read.

In an environment, a field of an object type that the host gives as `null` is unset, as one it leaves out, as an unset protobuf field is in cel-go: `has(stats.ratio)` is `false` and `stats.?ratio` is none, so `has(stats.ratio) && stats.ratio > 0.4` tests a value that may not be measured yet. A map keeps `null` as a value: its `has()` tells whether it holds the key, as cel-spec has it.

A type written with a `?`, as `decimal?`, `int?` or `timestamp?`, may be `null` as well, as cel-go's wrapper types (`google.protobuf.DoubleValue`) may: it compares with `null` (`stats.ratio != null && stats.ratio > 0.4`), and arithmetic or a comparison on a `null` is an error at evaluation. Comparing a field of a type without the `?` with `null` is a `CheckError` that points to `has()` and the `?`. A field of an object type compares with `null` as it is.

In an environment, a value declared `decimal`, `timestamp` or `duration` may be in any of the forms above: it is read as one where an expression reads it, so the host passes its data as JSON or a database gives it. A variable or field is converted as it is read, a list whole (it is charged its length), a map's values and an object's fields one by one, so a `Map` subclass keeps what it gives for a key it does not hold. A value that is none is an error where it is read: `not a decimal: 'many'`. Without declarations nothing is converted: a string stays a string. An `int` stays a `BigInt`: converting every read of one would slow a typed expression by a tenth to a fifth.

What the VM gives back is in its own forms: a decimal as its string (in a list, a map or an optional as well), a timestamp as `{ __celTimestamp: true, ms, ns }` and a duration as `{ __celDuration: true, ms, ns }`, `ms` the whole milliseconds, floored, and `ns` the nanoseconds past them. A custom function is given a decimal as its string, and what it returns of a declared `decimal` is read as one.

---

## Built-in Functions

### Type Conversions

| Function | Description |
|----------|-------------|
| `int(x)` | Convert to int (from uint, double, decimal toward zero, a string of decimal digits, timestamp → Unix seconds rounded down); out of range is an error |
| `uint(x)` | Convert to uint (from int, double, decimal toward zero, a string of decimal digits); out of range or a negative decimal is an error |
| `double(x)` | Convert to double (from int, uint, the nearest of a decimal, or a string as Go's `ParseFloat` reads it: `"1e3"`, `"1_000"`, `"0x1p3"`, `"-Inf"`, `"NaN"`; no spaces) |
| `decimal(x)` | Convert to decimal, exactly (from a string of digits with a point or an exponent, `"-12.5"`, `"1e3"`, 100 significant digits at most; from int and uint; from a double as its shortest decimal, `0.1` → `0.1`) |
| `isDecimal(s)` | Whether `decimal(s)` would read the string |
| `string(x)` | Convert to string: a double as cel-go writes it (`"1.5"`, `"1.234567e+06"`), a decimal as decimal.js writes it (`"5000.25"`, `"1e+21"`), a timestamp as RFC 3339 in UTC without trailing zeros (`"2024-01-01T00:00:00.000000001Z"`), a duration in seconds (`"5400s"`, `"1.000000001s"`) |
| `bool(x)` | Convert to bool (from `"true"`, `"TRUE"`, `"True"`, `"t"`, `"1"` and the same for false) |
| `bytes(x)` | Convert to bytes (from string → UTF-8 encoded) |
| `type(x)` | Returns the type of `x`, which equals a type name: `type(1) == int`, `type(optional.none()) == optional_type`. A type is its name at runtime: in an environment, `type(int)` is `type`; without one, `string` |
| `dyn(x)` | Dynamic type wrapper — passes value through unchanged |

### Constructors

| Function | Description |
|----------|-------------|
| `timestamp(s)` | Parse an RFC 3339 string as Go does: `"2024-01-01T09:30:00Z"`, an upper-case `T` and `Z`, a fraction of any length (read to the nanosecond), `Z` or `±HH:MM`; a day, hour or offset out of range is an error |
| `duration(s)` | Parse a Go-style duration string (`"1h30m"`, `"300s"`, `"1.5ns"` cut to `"1ns"`; 64 characters at most), to the nanosecond, within ±315,576,000,000.999999999 seconds |
| `size(x)` | Returns length of string (code points), bytes, list, or map |

### Optional Types

| Function/Method | Description |
|----------------|-------------|
| `optional.of(x)` | Wrap a value in an optional (an error stays one) |
| `optional.none()` | Create an empty optional |
| `optional.ofNonZero(x)` / `optional.ofNonZeroValue(x)` | Wrap value if non-zero/non-empty, else `optional.none()` |
| `.hasValue()` | Returns `true` if the optional contains a value |
| `.value()` | Returns the value; an error for `optional.none()` |
| `.orValue(default)` | Returns the value if present, otherwise `default` |
| `.or(other)` | Returns the optional if it has a value, otherwise `other` |
| `[?x, …]` | A list element of an optional: its value where it has one, nothing where it is none |
| `{?k: x, …}` | A map entry of an optional: there where it has a value, left out where it is none |
| `x.?f` / `x[?k]` | The field or entry if present, else `optional.none()` |
| `o.optMap(v, expr)` | `expr` of the value as `v`, wrapped, if `o` has one; else none |
| `o.optFlatMap(v, expr)` | The same with an `expr` that is itself optional, not wrapped again |

`hasValue`, `value`, `orValue` and `or` take an optional; `null` is none. `[optional.of(1)]` is a list holding an optional; only an element marked `?` is unwrapped.

Selecting from an optional is optional selection: `order.?lines[0].qty` is none if the order has no lines, and so is `m.?a.b` if `a` has no `b`. Selecting a field of an optional that holds no map or object is an error, as is `value()` of none. `has(o.f)` of an optional is `false` for none.

---

## String Methods

| Method | Description |
|--------|-------------|
| `s.contains(sub)` | Returns `true` if `s` contains `sub` |
| `s.startsWith(prefix)` | Returns `true` if `s` starts with `prefix` |
| `s.endsWith(suffix)` | Returns `true` if `s` ends with `suffix` |
| `s.matches(regex)` | Returns `true` if the RE2 pattern matches anywhere in `s`, as cel-spec has it: `(?i)`, `(?m)`, `(?s)`, named groups, `\A`, `\z`, `\b`, `\Q…\E`, POSIX (`[[:alpha:]]`) and Unicode (`\p{Greek}`) classes. In time linear in the string, whatever the pattern, and charged its steps; a backreference or lookaround, which RE2 does not take, is an error |
| `s.size()` | Returns string length in Unicode code points |
| `s.toLowerCase()` / `s.lowerAscii()` | Returns the string with ASCII `A`–`Z` lowered; other letters stay |
| `s.toUpperCase()` / `s.upperAscii()` | Returns the string with ASCII `a`–`z` raised; other letters stay |
| `s.trim()` | Returns the string without the Unicode white space at either end (as Go's `TrimSpace`: `\u0085` and `\u00a0` are space, `\ufeff` is not) |
| `s.split(sep)` / `s.split(sep, n)` | Splits `s` at `sep`; with `n`, into `n` parts at most, the last holding the rest (`0` gives `[]`, a negative `n` all of them). An empty `sep` splits into code points |
| `s.substring(start)` / `s.substring(start, end)` | Returns substring by code-point indices |
| `s.indexOf(sub)` / `s.indexOf(sub, offset)` | Returns the first code-point index of `sub` at or after `offset`, or `-1`; an offset outside 0 to the size is an error |
| `s.lastIndexOf(sub)` / `s.lastIndexOf(sub, offset)` | Returns the last code-point index of `sub` starting at or before `offset`, or `-1` |
| `s.charAt(i)` | Returns the character at code-point index `i`, `""` at the size |
| `s.reverse()` | Returns the code points in reverse order |
| `s.replace(old, new)` / `s.replace(old, new, limit)` | Replaces occurrences. `limit`: `-1` = all (default), `0` = none, `n` = first n. An empty `old` matches before each code point and at the end |
| `list.join()` / `list.join(sep)` | Joins a list of strings into a string. Without separator, uses empty string |
| `s.format(list)` | Substitutes the list's values for clauses in turn, as below |

All string indexing uses Unicode code-point semantics per cel-spec (not UTF-16 code units), and strings order by code point.

`format` takes the clauses of cel-spec's strings extension:

| Clause | Takes | Writes |
|--------|-------|--------|
| `%s` | any value but an optional | a string as it is; a double in decimal digits; a list as `[a, b]` and a map as `{k: v}`, keys sorted; a decimal, a timestamp and a duration as `string()` writes them |
| `%d` | int, uint, double, a whole decimal | decimal digits |
| `%f` / `%.Nf` | int, uint, double, decimal | fixed point, `N` digits after the point (6 by default, 100 at most), ties to even; a decimal exactly, half up, as decimal.js's `toFixed` |
| `%e` / `%.Ne` | int, uint, double | scientific, `1.052033e+03` |
| `%b` | int, uint, bool | binary |
| `%o` | int, uint | octal |
| `%x` / `%X` | int, uint, string, bytes | hexadecimal, a string or bytes byte by byte |
| `%%` | | `%` |

`NaN` and `±Infinity` are written `NaN`, `Infinity` and `-Infinity`. A nested value is charged as it is written.

A field whose name is no identifier is quoted in backticks: ``headers.`content-type` ``, ``has(files.`report.csv`)``.

---

## Macros

| Macro | Description |
|-------|-------------|
| `list.exists(x, pred)` | Returns `true` if any element satisfies `pred` (short-circuits) |
| `list.all(x, pred)` | Returns `true` if all elements satisfy `pred` (short-circuits) |
| `list.filter(x, pred)` | Returns a new list with elements satisfying `pred` |
| `list.map(x, expr)` | Returns a new list with `expr` applied to each element |
| `list.map(x, pred, expr)` | The same, for the elements satisfying `pred` only |
| `list.exists_one(x, pred)` / `list.existsOne(x, pred)` | Returns `true` if exactly one element satisfies `pred` |
| `e.all(i, v, pred)`, `e.exists(i, v, pred)`, `e.existsOne(i, v, pred)` | The same with two variables: a list's index and element, or a map's key and value |
| `e.transformList(i, v, expr)` / `e.transformList(i, v, pred, expr)` | A list of `expr` for each index and element, or key and value, that satisfies `pred` |
| `e.transformMap(k, v, expr)` / `e.transformMap(k, v, pred, expr)` | A map from each key (a list's index) to `expr`, for those that satisfy `pred` |
| `has(obj.field)` | Returns `true` if the field exists (no error on missing) |
| `list.sortBy(x, key)` | The list sorted by `key` of each element, a comparable value; equal keys keep their order |
| `opt.optMap(x, expr)` / `opt.optFlatMap(x, expr)` | See [Optional Types](#optional-types) |
| `cel.bind(x, val, body)` | Binds `x` to `val` and evaluates `body` |

A macro of one variable over a map iterates its keys; one of two takes each key with its value, as `counters.all(k, v, v >= 0.0)`. Loops nest freely: an inner loop's variable never hides an outer one's except by name.

---

## List and Set Functions

cel-go's lists and sets extensions.

| Function | Description |
|----------|-------------|
| `list.sort()` | The list in ascending order; its elements must be of one comparable kind (int, uint, double, bool, string, bytes, timestamp, duration), a NaN last |
| `list.sortBy(x, key)` | See [Macros](#macros) |
| `list.slice(start, end)` | The elements from `start` up to `end`; `0 <= start <= end <= size` |
| `list.reverse()` | The elements in reverse order |
| `list.distinct()` | The elements without those equal to one before them: `[1, 1.0, 1u, 2].distinct()` is `[1, 2]` |
| `list.first()`, `list.last()` | The first or the last element as an optional, none of an empty list, as cel-go has them: `orders.last().orValue(fallback)` |
| `list.flatten()` / `list.flatten(depth)` | The elements of nested lists in place of the lists, one level deep or `depth` levels |
| `lists.range(n)` | `[0, 1, …, n - 1]`, for an `n` of 1,000,000 at most |
| `sets.contains(a, b)` | Whether every element of `b` equals one of `a` |
| `sets.equivalent(a, b)` | Whether each contains the other |
| `sets.intersects(a, b)` | Whether an element of `b` equals one of `a` |

A sort is charged for its comparisons, a set function for every pair it may compare, and `lists.range` and `flatten` for every element they make, before they run.

---

## Timestamp Methods

All timestamp methods accept an optional timezone string argument. Without it, they return UTC values.

```js
run('ts.getHours()', { ts: { __celTimestamp: true, ms: Date.now() } })
run('ts.getHours("America/New_York")', { ts: { __celTimestamp: true, ms: Date.now() } })
```

| Method | Description |
|--------|-------------|
| `ts.getFullYear(tz?)` | 4-digit year |
| `ts.getMonth(tz?)` | Month (0–11) |
| `ts.getDayOfMonth(tz?)` / `ts.getDate(tz?)` | Day of month (1–31) |
| `ts.getDayOfWeek(tz?)` | Day of week (0 = Sunday, 6 = Saturday) |
| `ts.getDayOfYear(tz?)` | Day of year (1–366) |
| `ts.getHours(tz?)` | Hours (0–23) |
| `ts.getMinutes(tz?)` | Minutes (0–59) |
| `ts.getSeconds(tz?)` | Seconds (0–59) |
| `ts.getMilliseconds(tz?)` | Milliseconds (0–999) |

**Supported timezone formats:** IANA names (`"America/New_York"`), fixed UTC offsets of two-digit hours and minutes (`"+05:30"`, `"-02:30"`), and bare offsets (`"02:00"` normalised to `"+02:00"`). Anything else, such as `"+0530"` or `"Local"`, is an error.

**Type conversions:** `int(timestamp)` → Unix seconds, `string(timestamp)` → RFC 3339 in UTC.

Timestamps hold nanoseconds, from `0001-01-01T00:00:00Z` to `9999-12-31T23:59:59.999999999Z`, and durations reach ±315,576,000,000.999999999 seconds, as protobuf's `Timestamp` and `Duration` do and cel-spec has them: the difference of any two timestamps is a duration.

---

## Duration Methods

Duration accessors return **total** values per cel-spec (not modular): `duration("3730s").getMinutes()` returns `62`, not `2`. `getMilliseconds()` is the exception, as cel-spec's tests have it: the milliseconds within the second.

| Method | Description |
|--------|-------------|
| `d.getHours()` | Total hours |
| `d.getMinutes()` | Total minutes |
| `d.getSeconds()` | Total seconds |
| `d.getMilliseconds()` | Milliseconds within the second, with the duration's sign: `duration("1.5s")` gives `500`, `duration("-1.5s")` `-500` |
| `-d` | The duration negated |

Duration accessors do not accept timezone arguments.

**Type conversion:** `string(duration)` → seconds (`"3730s"`, `"1.25s"`, `"-0.000000001s"`). Each getter takes the whole duration in nanoseconds toward zero.

---

## Math Extensions

All `math.*` functions are namespace-qualified. They are resolved at compile time.

### Aggregation

| Function | Description |
|----------|-------------|
| `math.greatest(a, b, ...)` | Returns the greatest number (int, uint, double, decimal). Accepts 1–N numbers or a single list of them; a NaN among them is an error |
| `math.least(a, b, ...)` | Returns the least number. Accepts 1–N numbers or a single list of them; a NaN among them is an error |
| `math.max(a, b)` | Returns the maximum of two values of one type, or of a list |
| `math.min(a, b)` | Returns the minimum of two values of one type, or of a list |

### Rounding

| Function | Description |
|----------|-------------|
| `math.ceil(x)` | Ceiling (double → double, decimal → decimal) |
| `math.floor(x)` | Floor (double → double, decimal → decimal) |
| `math.round(x)` | Round to nearest, half away from zero (double → double, decimal → decimal) |
| `math.trunc(x)` | Truncate toward zero (double → double, decimal → decimal) |

### Numeric

| Function | Description |
|----------|-------------|
| `math.abs(x)` | Absolute value (int/uint/double/decimal). Note: `math.abs(-2^63)` returns an overflow error |
| `math.sign(x)` | Returns -1, 0, or 1 (same type as input) |
| `math.sqrt(x)` | Square root as a double (int/uint/double/decimal); `NaN` of a negative number |
| `math.sum(list)` | The total of a list of ints, uints, doubles or decimals, of its type; an empty list's is the zero of its type. CEL has no fold to add up a list with, so this library adds it: `math.sum(order.lines.map(l, l.price * l.qty))` |

### Testing

| Function | Description |
|----------|-------------|
| `math.isNaN(x)` | Returns `true` if `x` is NaN (double → bool) |
| `math.isInf(x)` | Returns `true` if `x` is ±Infinity (double → bool) |
| `math.isFinite(x)` | Returns `true` if `x` is finite (double → bool) |

### Bitwise

| Function | Description |
|----------|-------------|
| `math.bitAnd(a, b)` | Bitwise AND (BigInt operands) |
| `math.bitOr(a, b)` | Bitwise OR |
| `math.bitXor(a, b)` | Bitwise XOR |
| `math.bitNot(a)` | Bitwise NOT. Note: on uint values, returns a signed result |
| `math.bitShiftLeft(a, n)` | Left shift of a 64-bit word: `n` of 64 or more gives 0, a negative `n` is an error |
| `math.bitShiftRight(a, n)` | Logical right shift of a 64-bit word, as cel-go's |

---

## Decimals

The decimal extension adds a type, `decimal`, for amounts that must be exact: `0.1 + 0.2` of doubles is not `0.3`, of decimals it is. A decimal behaves as [decimal.js](https://github.com/MikeMcl/decimal.js) has it, the decimal library of JavaScript, configured to 34 significant digits: a value read keeps its digits, and the result of arithmetic is rounded to 34 significant digits, half up (`2 / 3` is `0.6666666666666666666666666666666667`). The test suite checks every operation against decimal.js itself.

```js
const env = new Environment()
  .registerType('Stock', { qty: 'decimal', price: 'decimal' })
  .registerVariable('stock', 'Stock')

env.run('stock.qty * stock.price', { stock: { qty: '3', price: '0.1' } })        // '0.3'
env.run('stock.qty * stock.price == 0.3', { stock: { qty: '3', price: '0.1' } }) // true
```

| Operation | Result |
|-----------|--------|
| decimal `+ - * /` any number | decimal, rounded to 34 significant digits, half up; a double is read by its shortest string, as decimal.js reads a number, so `price * 1.05` is exact |
| decimal `%` any number | the remainder of a truncated division, with the dividend's sign, rounded alike; an error where the quotient would need more than 34 digits |
| `-` decimal, `math.abs`, `math.sign` | decimal, exact |
| `math.ceil`, `math.floor`, `math.round` (half away from zero), `math.trunc` | a whole decimal, exact |
| `math.max`, `math.min`, `math.greatest`, `math.least` | decimal |
| `math.sqrt` | double |
| `math.sum` of a list of decimals | decimal, each sum rounded as `+` rounds it |
| `== != < <= > >=` and `in` with any number | as their values compare, a double as the decimal of its shortest string (`decimal("0.1") == 0.1`), and between the infinities |
| `sort()`, `sortBy`, `distinct()` | by value, `distinct()` against ints and doubles as well |
| `decimal(x)`, `isDecimal(s)`, `double(d)`, `int(d)`, `uint(d)`, `string(d)` | see [Type Conversions](#type-conversions) |
| `type(d)` | `decimal` |

A decimal keeps 100 significant digits at most; a longer one is an error. An exponent past 6144 is an error (`decimal overflow`, where decimal.js gives `Infinity`), and a value below 1e-6176 is zero, as decimal.js's `maxE` and `minE` make them. A decimal is written as decimal.js writes it: in full below 1e21 and down to 1e-30 (`0.00000001`), with an exponent beyond (`1e+21`, `1.5e-31`).

`decimal()` reads digits, a point and an exponent: decimal.js also reads hexadecimal, binary and octal (`"0x10"`), `_` between digits, `Infinity` and `NaN`, in none of which an amount is written, so `isDecimal()` is false of them. Two things decimal.js does are refused, as they would let an expression run long: a remainder whose whole quotient needs more than 34 digits, which General Decimal Arithmetic calls division impossible, and a value of more than 100 digits. Every other operation takes about as long whatever its operands: an operand too small to change a sum stands in as the least value that rounds alike, so `decimal("1e6000") + decimal("1e-6000")` is no slower than `1 + 1`.

No literal is a decimal: `decimal("0.1")` makes one, as a declared field or variable reads one. A decimal is no map key, and has no fields. In an environment, a map or an object the host gave that holds declared decimals, timestamps or durations is not compared whole (`stock == stocks[0]` is a `CheckError`): they would be compared as the host wrote them, `'1.0'` unequal to `'1'`, so compare them one by one. One compares with `null` and `optional.none()`, and what the expression built itself compares whole (`{"a": duration("1s")} == {"a": duration("1000ms")}`). `distinct()` and the `sets` functions over objects, and `format`'s `%s` of a map or an object, take them as the host wrote them.

CEL has no decimal type; the extension is this library's own, and leaves the rest of the language as it is: its overloads apply where an operand is or holds a decimal, so `dyn + 1` is an `int` as before. `library: { exclude: ['decimal', 'isDecimal'] }` leaves its functions out.

---

## String Extensions

| Function | Description |
|----------|-------------|
| `base64.encode(b)` | Standard base64 of bytes |
| `base64.decode(s)` | Bytes of standard base64, with its padding or without, line breaks skipped |
| `strings.quote(s)` | Returns the string in double quotes, `\a \b \f \n \r \t \v \\ \"` escaped and other control characters as `\xHH`, so it prints as it reads |

---

## CLI

The `cel` command-line tool is included when you install the package.

```bash
# Evaluate an expression
cel '1 + 2'
# → 3

# With variables (JSON — integers auto-convert to BigInt)
cel 'name.startsWith("J") && age >= 18' --vars '{"name": "Jane", "age": 25}'
# → true

# Compile to Base64 bytecode
cel compile 'x > 10'
# → Q0UBAAABAgAAAA...

# Evaluate Base64 bytecode
cel eval 'Q0UBAAABAgAAAA...' --vars '{"x": 42}'
# → true
```

**Commands:**
- `cel <expression> [--vars '<json>']` — evaluate a CEL expression
- `cel compile <expression>` — compile to Base64 bytecode
- `cel eval <base64> [--vars '<json>']` — evaluate Base64 bytecode
- `cel --help` — show usage

**Note:** Integer values in `--vars` JSON are automatically coerced to `BigInt`.
