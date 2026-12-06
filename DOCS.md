# @wawe-inc/cel documentation

- [Getting started](#getting-started)
- Guides
  - [Running expressions someone else wrote](#running-expressions-someone-else-wrote)
  - [Money and other exact amounts](#money-and-other-exact-amounts)
  - [Checking expressions as people type them](#checking-expressions-as-people-type-them)
  - [Re-running only what changed](#re-running-only-what-changed)
- Reference
  - [Environment](#environment): [creating one](#creating-an-environment), [declaring](#declaring), [checking](#checking), [running](#running), [sharing](#sharing)
  - [Standalone functions](#standalone-functions)
  - [Types](#types)
  - [Values](#values)
  - [Limits and cost](#limits-and-cost)
  - [Errors](#errors)
  - [Language](#language): [conversions](#conversions), [optionals](#optionals), [strings](#strings), [macros](#macros), [lists and sets](#lists-and-sets), [timestamps](#timestamps), [durations](#durations), [math](#math), [decimals](#decimals)
  - [TypeScript](#typescript)
  - [CLI](#cli)

---

## Getting started

```bash
npm install @wawe-inc/cel
```

Declare what expressions may read in an `Environment`. The environment checks each expression against those declarations before it runs.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({ limits: { maxCost: 1_000_000 } })
  .registerType('Order', { id: 'string', status: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

env.check('orders.exists(o, o.qty > 10)')   // → 'bool'
env.check('orders.exists(o, o.qtty > 10)')  // throws CheckError: no field 'qtty' on Order (did you mean 'qty'?)

const anyLarge = env.program('orders.exists(o, o.qty > 10)')
anyLarge({ orders: [{ id: 'a', status: 'NEW', qty: 12n }] })  // → true
```

`env.program()` compiles once and returns a function you can call many times. `env.run()` compiles and evaluates in one call. The object of variable values you pass is the *activation*. Integers are `BigInt` (`12n`), doubles are `number`.

The [standalone functions](#standalone-functions) (`run`, `compile`, `evaluate`) work without an environment. They do not check types and apply no cost limit, so use them only for expressions you wrote yourself.

---

## Guides

### Running expressions someone else wrote

An expression from a user can try to use too much time or memory. Three settings bound what it can do, and one rule always holds.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({
  limits: { maxAstNodes: 1_000, maxDepth: 32, maxCost: 1_000_000 },
  library: { exclude: ['dyn'] },
})
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

env.run('orders.all(a, orders.all(b, a.qty <= b.qty))', { orders: Array(2_000).fill({ id: 'a', qty: 1n }) })  // throws EvaluationError: cost limit exceeded
env.check('dyn(orders)')  // throws CheckError: 'dyn' is not available in this environment
```

1. **Parse limits** bound the size of the expression. `maxAstNodes` caps its nodes and `maxDepth` its nesting.
2. **`maxCost`** bounds the work of one evaluation. Each loop pass and each large value counts. When the cost passes the limit, evaluation stops with `cost limit exceeded`. One million units is a few milliseconds of work. See [limits and cost](#limits-and-cost).
3. **`library`** narrows the functions an expression may call. `dyn(x)` turns off type checking for `x`, so leave it out for untrusted input. `libraryNames` lists every name you can include or exclude.
4. **Own properties only.** This rule always holds: an expression reads only the own properties of the objects you pass. Nothing on a prototype (`constructor`, `__proto__`, `toString`) is reachable.

Your custom functions are always available, whatever `library` says. The cost limit counts their arguments and results, but not the work they do, so keep their work bounded.

Two more tools help before and across evaluations:

- `env.estimateCost(src, { sizes })` gives the most an evaluation can cost, before it runs. Use it to refuse an expression that could run past the limit on data of the sizes you expect.
- A `Budget` bounds what many evaluations spend together, and tells you what each one cost.

```js
import { Environment, Budget } from '@wawe-inc/cel'

const env = new Environment({ limits: { maxCost: 1_000_000 } })
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

env.estimateCost('orders.all(o, o.qty > 0)', { sizes: { orders: 100 } }).max  // → 606

const budget = new Budget(10_000)
const orders = Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, qty: 1n }))
env.run('orders.all(o, o.qty > 0)', { orders }, { budget })  // → true
budget.spent  // → 606
```

`matches` is safe to allow: it uses RE2 syntax and finds a match in time linear in the string, whatever the pattern.

### Money and other exact amounts

Doubles cannot hold `0.1` exactly. Declare amounts as `decimal` instead.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Line', { price: 'decimal', qty: 'int' })
  .registerVariable('lines', 'list<Line>')

const lines = [{ price: '0.10', qty: 3n }, { price: '19.99', qty: 1n }]
env.run('math.sum(lines.map(l, l.price * l.qty))', { lines })  // → '20.29'
env.run('lines[0].price * 3 == 0.3', { lines })              // → true
env.run('lines[1].price * 1.05', { lines })                  // → '20.9895'
```

- Pass a decimal as a string (`'0.10'`), a `BigInt`, a `number`, or a decimal library's object such as decimal.js or Prisma's `Decimal`.
- You get a decimal back as a string.
- Arithmetic follows decimal.js at 34 significant digits, rounded half up.
- A decimal mixes with ints and doubles. The result is a decimal, and a double is read by its shortest string, so `price * 1.05` is exact.

See [decimals](#decimals) for every operation.

### Checking expressions as people type them

`env.validate()` reports every problem in an expression at once, with a position and a code, and never throws. Use it to show errors in an editor.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

const result = env.validate('orders.exists(o, o.qtty > 1) && sizee(orders) > 1', { type: 'bool' })
result.issues.map(i => i.message)  // → ["no field 'qtty' on Order (did you mean 'qty'?)", "unknown function 'sizee' (did you mean 'size'?)"]
result.issues.map(i => [i.line, i.col, i.code])  // → [[1, 19, 'unknown_field'], [1, 33, 'unknown_function']]
```

`options.type` holds the result to a type, or to one of a list of types. A literal that could never be read is an issue too: a pattern RE2 refuses (`s.matches("(")`), or a `timestamp()`, `duration()` or `decimal()` of a string it cannot parse, as cel-go's literal validators report them.

To check in a browser what a server will run, send the environment's declarations as JSON. `env.toJSON()` writes them without the function implementations, and `Environment.fromJSON()` builds an environment that checks the same way.

```js
import { Environment } from '@wawe-inc/cel'

const server = new Environment()
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')
  .registerFunction('discount(int): int', (qty) => qty / 10n)

const browser = Environment.fromJSON(JSON.parse(JSON.stringify(server)))
browser.check('discount(orders[0].qty) > 1')  // → 'bool'
```

### Re-running only what changed

`env.analyze()` lists what an expression reads. If you know which data changed, you can skip expressions that read none of it.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { id: 'string', qty: 'int', status: 'string' })
  .registerVariable('orders', 'list<Order>')
  .registerVariable('prices', 'map<string, int>')

const reads = env.analyze('orders.exists(o, o.qty > 1 && o.status == "NEW") && prices.base > 0')
reads.variables  // → ['orders', 'prices']
reads.paths      // → ['orders[].qty', 'orders[].status', 'prices.base']
reads.elements   // → ['orders']
reads.literals   // → [{ value: 'NEW', path: 'orders[].status', line: 1, col: 43 }]
```

A result can be reused for as long as nothing it reads changes: the same values at its `paths`, and the same elements in its `elements`, give the same value or the same error. CEL reads no clock and nothing random. Only a custom function can break this, as the library cannot know yours is pure: `functions` names every function an expression calls. A path through `[]` covers every element, so it changes when its list or map gains or loses one; a path through `[0]` or `["key"]` changes when that element comes, goes or changes. An exception is a `cost_exceeded` error from a shared [`Budget`](#budget) running out, which depends on what ran before: don't reuse it.

See [`env.analyze()`](#envanalyzesrc) for what each list means.

---

## Environment

An `Environment` holds what expressions are checked and run against: variables, object types, enums, constants, functions, the part of the standard library expressions may call, and limits. Every expression compiled in an environment is type-checked.

### Creating an environment

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({
  limits: {
    maxAstNodes: 1_000,      // nodes in an expression
    maxDepth: 32,            // nesting of parentheses, lists and maps
    maxListElements: 100,    // elements in a list literal
    maxMapEntries: 100,      // entries in a map literal
    maxCallArguments: 8,     // arguments of one call
    maxCost: 1_000_000,      // work of one evaluation
  },
  library: { exclude: ['matches'] },   // or { include: [...] }
  homogeneousAggregateLiterals: true,  // refuse [1, "a"]
})
```

Every option is optional and unlimited by default. A parse limit throws `ParseError` when you compile (a `LexError` for a source too long to fit in `maxAstNodes`). `maxCost` throws `EvaluationError` when you evaluate.

`homogeneousAggregateLiterals` works like cel-go's option of that name. It refuses a list or map literal whose elements are of different types: `[order.id, order.qty]` is a `CheckError` instead of a `list<dyn>`. `dyn` and empty literals fit any type.

### Declaring

Each `register…` method returns the environment, so calls chain. A registration clears the environment's compile cache.

#### `env.registerVariable(name, type)`

Declares a variable. Once you declare one, an undeclared name is a `CompileError` that says where it is and which declared name it may be a typo of.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerVariable('credit', 'double')
  .registerVariable('counters', 'map<string, int>')
  .registerVariable('anything', 'dyn')

env.check('credit * 2.0')  // → 'double'
env.check('credit * 2')    // throws CheckError: no such overload: double * int
env.check('credt > 1.0')   // throws CompileError: Undeclared variable: 'credt' (did you mean 'credit'?)
```

- A type is a string; see [types](#types).
- Values are not checked against their types when the expression runs. A value of the wrong type can fail where it is used, or quietly work: a `number` passed for an `int` compares, but fails in arithmetic.
- A name may be dotted, as `a.b`. In `a.b.c`, the longest declared prefix wins: the variable `a.b.c`, else the field `c` of `a.b`, else fields of `a`. A loop or `cel.bind` variable named `a` hides them all.
- Without any declared variable, every name is accepted as `dyn`.

`int` and `uint` are both `BigInt` at runtime. In an environment, the checker's types decide whether arithmetic is int or uint. A `dyn` holding a `BigInt` acts as whichever the call needs, so declare such values with their real type.

#### `env.registerType(name, fields)`

Declares an object type: a plain object or a `Map` with these fields.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { id: 'string', lines: 'list<Line>' })
  .registerType('Line', { price: 'double' })
  .registerVariable('orders', 'list<Order>')

env.check('orders.exists(o, o.lines[0].price > 1.0)')  // → 'bool'
env.check('orders[0].lnes')                            // throws CheckError: no field 'lnes' on Order (did you mean 'lines'?)
```

- A field may name a type registered later, or the type itself.
- A name may be qualified, as `shop.Order`.
- Built-in names (`int`, `list`…) and single capital letters (which name type parameters) cannot be types.
- A declaration that names a type never registered throws `EnvironmentError` at the first compile.

#### `env.registerEnum(name, values)`

Declares a string type with a fixed set of values. The checker refuses a string literal that is not one of the values when you compare it with the enum, look it up in a map keyed by the enum, or pass it where the enum is expected.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerEnum('Status', ['NEW', 'SHIPPED', 'DELIVERED'])
  .registerType('Order', { id: 'string', status: 'Status' })
  .registerVariable('order', 'Order')

env.check('order.status == Status.SHIPPED')  // → 'bool'
env.check('order.status == "SHIPED"')        // throws CheckError: 'SHIPED' is no value of Status (NEW, SHIPPED, DELIVERED)
env.run('order.status.startsWith("SH")', { order: { id: 'a', status: 'SHIPPED' } })  // → true
```

- An enum value is a string everywhere: `type(order.status) == string`.
- `Status.SHIPPED` names a value as it names a protobuf enum constant in CEL; here the value is the string `"SHIPPED"`. A variable named `Status` takes precedence.
- An enum can key a map (`map<Status, int>`). A string literal that looks a key up (`m["SHIPPED"]`, `"SHIPPED" in m`) is then held to its values, and so is a key or value of a list or map literal that stands where the enum's type is expected (`{"SHIPPED": 1} == m`).
- The host's values are not checked against the set at runtime.

CEL has enums only as protobuf integers. This enum is this library's own, for string values a host already has.

#### `env.registerConstant(name, type, value)`

Declares a value that compiles into the bytecode. A constant hides a variable of the same name.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerConstant('maxItems', 'int', 3n)
  .registerConstant('region', 'string', 'eu')

env.run('maxItems * 2')  // → 6n
```

The type is `int`, `uint`, `double`, `string`, `bool`, `bytes` or `null`. The value must be of that type: a `BigInt` or safe integer within range for `int` and `uint`, a `Uint8Array` for `bytes`. Anything else throws `EnvironmentError`.

#### `env.registerFunction(signature, impl)`

Declares a typed function. The signature is `name(params): result`, or `Type.name(params): result` for a method.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { qty: 'int' })
  .registerFunction('clamp(double, double, double): double', (v, lo, hi) => Math.min(Math.max(v, lo), hi))
  .registerFunction('Order.total(): int', (order) => order.qty * 2n)
  .registerFunction('shop.round2(double): double', (v) => Math.round(v * 100) / 100)
  .registerFunction('firstOr(list<A>, A): A', (list, fallback) => (list.length > 0 ? list[0] : fallback))
  .registerVariable('order', 'Order')

env.run('clamp(150.0, 0.0, 100.0)')         // → 100
env.run('order.total()', { order: { qty: 4n } })   // → 8n
env.check('firstOr([1, 2], 0)')             // → 'int'
env.check('firstOr([1], "a")')              // throws CheckError
```

- A qualified name (`shop.round2`) is called with its qualifier.
- What comes before the last dot is a receiver only if it is a type, so register the type first.
- A single capital letter is a type parameter.
- Several overloads may share a name if their parameters differ. The checker picks the one that fits.
- A function with a built-in's name adds overloads to it, and yours are tried first. One with the same signature as a built-in replaces it: `size(string): int` changes what `size("abc")` gives. (`registerOperator` refuses that.)
- A method's implementation receives the receiver as its first argument.
- A function receives values as the VM holds them: a decimal as its string, a timestamp as `{ __celTimestamp, ms, ns }`. Its result is read like a value from the host (see [values](#values)): an `int` must be a `BigInt`, a `timestamp` may be a `Date`, a `decimal` a string.
- If a function throws, evaluation stops at once with that error, even inside `||`.

`env.registerFunction(name, arity, impl)` declares a function whose arguments and result are `dyn`. You can register several arities under one name.

#### `env.registerMethod(signature, impl)`

The same as a method signature in `registerFunction`, for example `'string.shout(): string'`. `env.registerMethod(name, arity, impl)` declares a method of `dyn` types on any receiver.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment().registerMethod('string.shout(): string', (s) => s.toUpperCase() + '!')
env.run('"hi".shout()')  // → 'HI!'
```

#### `env.registerOperator(signature, impl)`

Defines an operator for types the standard library has none for. The signature is `Left op Right` or `op Operand`, with `: Result` when the result is not the left operand's type. A comparison returns a `bool`.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Vec', { x: 'double', y: 'double' })
  .registerOperator('Vec + Vec', (a, b) => ({ x: a.x + b.x, y: a.y + b.y }))
  .registerOperator('Vec * double', (v, k) => ({ x: v.x * k, y: v.y * k }))
  .registerOperator('-Vec', (v) => ({ x: -v.x, y: -v.y }))
  .registerVariable('a', 'Vec')

env.run('(a + a * 2.0).x', { a: { x: 1, y: 2 } })  // → 3
env.registerOperator('int + int', () => 0n)       // throws EnvironmentError: operator 'int + int': the standard library has int + int
```

- It takes `+ - * / %`, `< <= > >=`, and unary `-` and `!`. `==`, `!=` and `in` stay CEL's.
- An operator the standard library already has for those operands is refused, so a built-in expression never changes meaning.
- It applies only where the checker knows the operand types. An operand of type `dyn` uses the built-in operator.

#### `env.extend()`

Returns a child environment, like cel-go's `Extend`. The child has the parent's declarations, options and functions. What you register on it stays in the child. Use it to add per-document declarations cheaply.

```js
import { Environment } from '@wawe-inc/cel'

const base = new Environment().registerType('Order', { id: 'string' }).registerVariable('orders', 'list<Order>')
const forDocument = base.extend().registerEnum('OrderId', ['a1', 'b2']).registerVariable('pick', 'OrderId')

forDocument.check('pick == "a1"')  // → 'bool'
base.check('pick == "a1"')         // throws CompileError
```

### Checking

#### `env.check(src)`

Returns the type of the expression's result as a string: `'bool'`, `'double'`, `'list<Order>'`, or `'dyn'` where the checker cannot know. It throws what `env.compile()` throws. The compiled bytecode is cached, so compiling the same source afterwards is free.

#### `env.validate(src, options?)`

Returns `{ type, issues }` and never throws for a problem in the expression. `type` is the result type, or `null` when the expression has an issue other than `type_mismatch` or `too_costly`. Each issue has `code`, `message`, `line`, `col`, and `subject` for an unknown name. The checker continues past each error, treating the bad node as `dyn`. A syntax error is reported alone: nothing is checked until the expression parses. `options.type` is a type, or a list of types, the result must have; a result of another type is an issue with the code `type_mismatch`. With `options.sizes` (and `stringSize`) or `options.maxCost`, an expression that checks is also estimated, as `estimateCost()` does, and one that may cost more than the limit (`options.maxCost`, or the environment's) is an issue with the code `too_costly`: at the smallest part of the expression whose cost alone passes the limit (a loop, a call), or, where a list has no size, at the loop over it, its path the `subject`. Without either, the cost is not estimated. See [the guide](#checking-expressions-as-people-type-them).

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment({ limits: { maxCost: 5000 } })
  .registerType('Line', { price: 'double' })
  .registerType('Order', { lines: 'list<Line>' })
  .registerVariable('orders', 'list<Order>')

env.validate('orders.all(o, o.lines.all(l, l.price > 0.0))', { sizes: { orders: 100, 'orders[].lines': 20 } }).issues
// → [{ code: 'too_costly', message: 'it may cost 14115, past the limit of 5000', line: 1, col: 8 }]
```

#### `env.analyze(src)`

Returns what the expression reads:

- `variables`: the variables.
- `paths`: each value the expression reads. A path covers everything under it: `prices` covers `prices.base`. A path is a variable followed by `.field` (or a map's key that is an identifier, `m["a"]` as `m.a`), `[0]`, `["key"]` (any other key) or `[]` (any element or value).
- `elements`: lists and maps whose set of elements is read, by a loop, `size()` or `in`. `size()` of a string reads the string, in `paths`.
- `functions`: the functions and methods called.
- `literals`: the string literals a path is compared with (`==`, `!=`, `in`) or looked up by (`m["key"]`), with where they are.

A path through a loop variable or a `cel.bind` name is written as the path of the value it stands for (`orders[].qty`, not `o.qty`). A list passed to a function counts as read in full. The lists can report more than is read, never less: [Re-running only what changed](#re-running-only-what-changed) says when a result may be reused. It throws what `check()` throws.

#### `env.estimateCost(src, options?)`

Returns `{ max, unbounded }`: the most one evaluation can cost, in `maxCost` units, like cel-go's `EstimateCost`.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { lines: 'list<Line>' })
  .registerType('Line', { price: 'decimal' })
  .registerVariable('orders', 'list<Order>')

env.estimateCost('orders.all(o, o.lines.all(l, l.price > 0))', { sizes: { orders: 100, 'orders[].lines': 20 } })  // → { max: 80316, unbounded: [] }
env.estimateCost('orders.all(o, o.lines.all(l, l.price > 0))', { sizes: { orders: 100 } })  // → { max: Infinity, unbounded: ['orders[].lines'] }
```

- `sizes` maps a path (written as `analyze()` writes it) to the most elements, entries or characters it holds.
- A list or map with no size makes the estimate unbounded, and `unbounded` names it: by its path, or by where it is (`the result of items at 1:1`) where no path leads to it, which no size can bound.
- A string with no size counts as `options.stringSize` characters, 32 by default, and a value of an enum as its longest value.
- A value declared `dyn` counts as a list or map of the size given for its path, each element or entry as large as the size given for `path[]` (a string of `stringSize` where none is), and is unbounded without one.
- The accumulator of `reduce` may grow with each pass: a read of it that does not come down to a number, a bool, a decimal, a timestamp or a duration (`s + [x]`, `size(s)`, `s.value()`, the result compared whole) makes the estimate unbounded, named in `unbounded`. One read only down to those (`s[0]`, `s.peak`, `s + 1`) does not.
- A timestamp getter in a named time zone counts what building the zone's formatter costs.
- The estimate assumes every loop runs to its end. For data within the given sizes, an evaluation never costs more than `max`.

### Running

#### `env.program(src, options?)`

Compiles once and returns a function `(activation?, options?) => result`. Use it to run one expression many times.

#### `env.run(src, activation?, options?)`

Compiles (cached) and evaluates in one call.

#### `env.compile(src, options?)` and `env.evaluate(bytecode, activation?, options?)`

`compile()` returns bytecode, a `Uint8Array`. `evaluate()` runs bytecode compiled by this environment, within its cost limit. `options.debugInfo` stores source positions in the bytecode; only an environment with `enableDebug()` uses them. The compile cache holds the last 1,024 expressions; `options.cache: false` skips it.

`evaluate`, `run` and a program's function take `{ budget }` as their last argument.

#### `Budget`

A `Budget` bounds what several evaluations spend together. Each evaluation may spend up to `maxCost` or what the budget has left, whichever is smaller. The budget is charged what the evaluation spent, even when it fails. An evaluation that hits the limit is charged the whole limit.

```js
import { Environment, Budget } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { qty: 'int' })
  .registerVariable('orders', 'list<Order>')
const orders = Array.from({ length: 100 }, () => ({ qty: 1n }))

const budget = new Budget(1_500)
env.run('orders.all(o, o.qty > 0)', { orders }, { budget })  // → true
env.run('orders.all(o, o.qty > 0)', { orders }, { budget })  // → true
budget.remaining                                             // → 288
env.run('orders.all(o, o.qty > 0)', { orders }, { budget })  // throws EvaluationError: cost limit exceeded (max 288)
budget.spent                                                 // → 1500
```

- `new Budget()` has no limit: use it to read what one evaluation cost. `budget.limit` is the limit, `budget.spent` and `budget.remaining` what has been spent and what is left.
- The units are `maxCost`'s: a budget bounds loops and large values, not the number of evaluations.
- An evaluation started from a custom function cannot use a budget that an outer evaluation is using. Give it its own.

#### `env.enableDebug()`

Makes `compile()` keep source positions, so an `EvaluationError` gets `line` and `col` and its message ends with them. It costs nothing when off.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment().enableDebug()
env.run('a / b + c', { a: 1n, b: 0n, c: 3n })  // throws EvaluationError: division by zero at 1:3
```

### Sharing

#### `env.toJSON()` and `Environment.fromJSON(json, implementations?)`

`toJSON()` returns the declarations as plain JSON, like cel-go's environment config: options, types, enums, variables, constants, and the signatures of functions, methods and operators. `JSON.stringify(env)` gives the same.

`Environment.fromJSON()` builds an environment that checks and compiles the same way. Pass implementations by signature, as `toJSON()` writes it. A function without one still checks and compiles. Calling it throws `EnvironmentError`. A declaration it cannot read throws `EnvironmentError`; a key `toJSON()` does not write is ignored.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerEnum('Status', ['NEW', 'SHIPPED'])
  .registerVariable('status', 'Status')
  .registerConstant('limit', 'int', 10n)
  .registerFunction('clamp(int, int, int): int', (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v))

env.toJSON()  // → { options: {}, types: {}, enums: { Status: ['NEW', 'SHIPPED'] }, variables: { status: 'Status' }, constants: { limit: { type: 'int', value: '10' } }, functions: ['clamp(int, int, int): int'], methods: [], operators: [] }

const copy = Environment.fromJSON(env.toJSON(), { 'clamp(int, int, int): int': (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v) })
copy.run('clamp(15, 0, limit)')  // → 10n
```

#### Bytecode

`toBase64(bytecode)` and `fromBase64(text)` store bytecode as text. Bytecode that calls custom functions refers to them by number, so evaluate it with the environment that compiled it. Bytecode is verified as it is decoded (operands, stack depth, loop shape), and a program that still breaks the VM fails with a `malformed_program` error. Hand-written bytecode can loop forever, so evaluate untrusted bytecode with `env.evaluate()` in an environment with `maxCost`. Bytecode written before 2.4.0 does not decode: compile the source again.

#### `env.toConfig()`

Returns a plain config for the low-level `compile()` and `evaluate()`. `evaluate()` with `config.functionTable` applies no cost limit; `env.evaluate()` does.

```javascript
const config = env.toConfig()
const bytecode = compile('clamp(x, 0, 10)', { env: config })
evaluate(bytecode, { x: 15n }, config.functionTable)
```

---

## Standalone functions

These work without an environment. They do not check types (only the number of arguments of each call), and they apply no cost limit.

```js
import { run, program, compile, evaluate, toBase64, fromBase64 } from '@wawe-inc/cel'

run('1 + 2 * 3')                               // → 7n
run('name.startsWith("J")', { name: 'Jane' })  // → true

const positive = program('x > 0 && y < 100')
positive({ x: 10n, y: 5n })                    // → true

const stored = toBase64(compile('score > 90'))
evaluate(fromBase64(stored), { score: 95n })   // → true
```

| Function | |
|---|---|
| `compile(src, options?)` | Bytecode. `options`: `debugInfo`, `cache` (default `true`), `env` (from `env.toConfig()`) |
| `evaluate(bytecode, activation?, functionTable?)` | The result |
| `program(src, options?)` | A function of the activation, decoded once |
| `run(src, activation?, options?)` | Compile (cached) and evaluate |
| `toBase64(bytecode)` / `fromBase64(text)` | Bytecode as text and back |

---

## Types

A type is written as a string.

| Type | Values |
|------|--------|
| `int`, `uint` | `BigInt` |
| `double` | `number` |
| `decimal` | an exact decimal; see [decimals](#decimals) |
| `bool`, `string` | `boolean`, `string` |
| `bytes` | `Uint8Array` |
| `null_type` | `null` |
| `timestamp`, `duration` | to the nanosecond |
| `list<T>` | an `Array`; `list` alone is `list<dyn>` |
| `map<K, V>` | a `Map`, or a plain object with string keys; `map` alone is `map<dyn, dyn>` |
| `optional<T>` | a value of `optional.of()`, `.?` or `[?…]`; only an expression makes one, so for a value the host may leave out, declare `T?` |
| `T?` | a `T` or `null`, as `decimal?` |
| `type` | a type, such as `int` or `type(x)` |
| `dyn` | anything; checked when it runs |
| `Order` | an object type from `registerType()` |
| `Status` | an enum from `registerEnum()` |

The checker follows CEL's standard overloads:

- Arithmetic needs two operands of one numeric type: `credit * 2` is refused when `credit` is a `double`, `credit * 2.0` is not. Comparisons take any two numbers: `credit > 3` is fine.
- A decimal mixes with ints, uints and doubles, and the result is a decimal.
- The two branches of `?:` have one type. `null` fits an object, a `T?` or `dyn`; an optional is never `null`, its empty value is `optional.none()`.
- A list or map literal of mixed types is `list<dyn>` or `map<…, dyn>`, or an error with `homogeneousAggregateLiterals`.
- A map key is an `int`, `uint`, `bool`, `string` or enum.
- `has(x.f)` takes a field of a map, an object type that declares `f`, or `dyn`.
- Type names are values: `type(x) == double`.

A `CheckError` has `line` and `col`, and its message ends with `at line:col`.

---

## Values

Pass variables as a plain object, the activation.

| CEL type | JavaScript | Example |
|----------|-----------|---------|
| `int`, `uint` | `BigInt` | `42n` |
| `double` | `number` | `3.14` |
| `decimal` | a string of digits, a `BigInt`, a `number`, or a decimal library's object (decimal.js, Prisma's `Decimal`, big.js), read by its `toString()` | `'5000.25'` |
| `string` | `string` | `'hello'` |
| `bool` | `boolean` | `true` |
| `bytes` | `Uint8Array` | `new Uint8Array([0x48])` |
| `null` | `null` | `null` |
| `timestamp` | a `Date`, an RFC 3339 string, nanoseconds since the epoch as a `BigInt` or a string of digits, or `{ __celTimestamp: true, ms, ns? }` | `'2025-07-01T12:00:00Z'` |
| `duration` | a duration string, nanoseconds as a `BigInt` or a string of digits, or `{ __celDuration: true, ms, ns? }` | `'1.5s'` |
| `list` | `Array` | `[1n, 2n]` |
| `map` | `Map` or plain object | `new Map([['a', 1n]])` |
| object type | plain object or `Map` | `{ qty: 1n }` |

- The different forms of `decimal`, `timestamp` and `duration` work only where the value is declared with that type, in an environment. Without a declaration, a string stays a string.
- A plain object is read by its own properties. A `Map` is read by its own `has()` and `get()`. A class instance's getters are on its prototype, so they are not read: pass plain data.
- A variable missing from the activation is an error where an expression reads it.
- `undefined` is no value: a field or a map entry the host leaves `undefined` is unset, as if it were not there, and a list element or a custom function's result that is `undefined` is an error where it is read.
- A declared `int` is not converted: pass a `BigInt`.

**Missing and null fields.** In an environment, a field the host gives as `null` counts as unset for `has()` and `.?`: `has(stats.ratio)` is `false` and `stats.?ratio` is none, as for an unset protobuf field in cel-go. Reading such a field directly gives `null`, while reading a field the host left out is a `no_such_field` error. A map keeps `null` as a value: `has()` tells whether the key is there.

**Nullable types.** A type with `?`, such as `decimal?`, may be `null`, like cel-go's wrapper types. It compares with `null`: `stats.ratio != null && stats.ratio > 0.4`. Arithmetic on a `null` is an error when it runs. Comparing a field of a type without `?` with `null` is a `CheckError` that suggests `has()` or `?`.

**What comes back.** A list comes back as an `Array` and a map an expression builds as a `Map`. A decimal comes back as its string, also inside lists, maps and optionals. A timestamp comes back as `{ __celTimestamp: true, ms, ns }` and a duration as `{ __celDuration: true, ms, ns }`: `ms` is whole milliseconds, floored, `ns` the nanoseconds past them. An optional comes back as `{ __celOptional: true, value }`, with `value` `undefined` for none. A type comes back as its name, `'int'`. A custom function receives a decimal as its string.

---

## Limits and cost

**Parse limits** (`maxAstNodes`, `maxDepth`, `maxListElements`, `maxMapEntries`, `maxCallArguments`) bound the size of an expression, and throw `ParseError`. With `maxAstNodes` set, a source too long to fit in that many nodes is refused before it is parsed, with a `LexError`. An expression nested deeper than the call stack is a `ParseError` with or without limits.

**`maxCost`** bounds the work of one evaluation. What counts:

- Each loop pass costs the instructions of the loop body.
- A string, list, bytes, map or object that an operation builds or reads whole costs its length: a concatenation its operands, a call its arguments and its result, `in` the container.
- `==`, `!=` and `in` cost every element they compare, however deep.
- A function whose result can outgrow its arguments (`join`, `replace`, `format`) is charged before it builds the result.
- `matches` and the `regex.` functions cost the size of their compiled pattern, plus their work for each character.
- A named time zone costs 256 per call, and 4,096 more to build its formatter where the process has none for it: the first time, and again once 64 other zones have been used since.
- Code that handles only small values costs nothing: `1 + 2 > 0` costs 0.

Evaluation stops as soon as the cost passes the limit, so nested loops, values that double in size at each step (`s + s`) and deep comparisons stop within it. One unit is a few nanoseconds: `orders.all(o, o.qty > 0)` over 100 orders costs 606, and 1,000,000 bounds an evaluation to a few milliseconds.

**`library`** narrows what expressions may call. It takes these names:

- functions: `size`, `int`, `uint`, `double`, `string`, `bool`, `bytes`, `type`, `dyn`, `timestamp`, `duration`, `decimal`, `isDecimal`, each `math.` function by its full name (`math.abs`, `math.ceil`, … `math.sum`), `strings.quote`, `base64.encode`, `base64.decode`, `base64.encodeUrl`, `base64.decodeUrl`, `regex.replace`, `regex.extract`, `regex.extractAll`, `lists.range`, `sets.contains`, `sets.equivalent`, `sets.intersects`, `optional.of`, `optional.ofNonZeroValue`, `optional.none`, `optional.unwrap`
- methods: `contains`, `startsWith`, `endsWith`, `matches` (which names the function `matches(s, re)` as well), `substring`, `indexOf`, `lastIndexOf`, `split`, `lowerAscii`, `upperAscii`, `trim`, `replace`, `charAt`, `reverse`, `format`, `join`, `slice`, `sort`, `distinct`, `flatten`, `first`, `last`, `hasAll`, `hasAny`, `hasExactly`, `hasOnly`, `unwrapOpt`, the timestamp and duration getters, `hasValue`, `value`, `orValue`, `or`
- macros: `has`, `all`, `exists`, `exists_one`, `existsOne`, `filter`, `map`, `transformList`, `transformMap`, `transformMapEntry`, `sortBy`, `optMap`, `optFlatMap`, `cel.bind`, `reduce`

Operators and custom functions are always available. `libraryNames` exports the list, sorted. With `exclude`, a name a new version adds is allowed silently: compare `libraryNames` with a list you keep in a test, so an upgrade that adds a name fails it.

**Forged values.** Data shaped like the VM's own values is treated as data. An object `{"__celError": true}` or `{"__celOptional": true}` is a map. A timestamp or duration object from data is accepted only within the valid range.

---

## Errors

```js
import { LexError, ParseError, CheckError, CompileError, EvaluationError, EnvironmentError, BytecodeError } from '@wawe-inc/cel'
```

| Class | When |
|-------|------|
| `LexError`, `ParseError` | the source is not valid CEL, or passes a parse limit |
| `CheckError` | a type error, an unknown field, function or enum value |
| `CompileError` | an undeclared variable, or an expression too large for bytecode |
| `EvaluationError` | a runtime error, including the cost limit |
| `EnvironmentError` | a bad declaration or option |
| `BytecodeError` | bytecode that does not decode |

`check()` and `compile()` throw the first four and `EnvironmentError`. An error thrown by a custom function reaches you as it is.

Each error of an expression has a stable `code`, so you can tell "the cost limit was hit" from "the order has no lines" without reading messages. CEL's errors have no codes; these are this library's.

| Class | `code` |
|-------|--------|
| `LexError`, `ParseError` | `syntax`, `too_large` |
| `CheckError` | `unknown_field`, `unknown_function`, `unknown_type`, `enum_value`, `no_such_overload`, `not_allowed` (left out of the library), `whole_comparison`, `mixed_literal`, `out_of_range`, `reserved_word`, `invalid_pattern`, `invalid_literal`, `invalid` |
| `CompileError` | `unknown_variable`, `unknown_function`, `compile` |
| `EvaluationError` | `cost_exceeded`, `division_by_zero`, `no_such_field`, `no_such_key`, `index_out_of_bounds`, `overflow`, `null_value`, `no_such_overload`, `no_such_variable`, `invalid_pattern`, `malformed_program`, `too_deep`, `invalid_argument` |

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment()
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

const error = (f) => { try { f() } catch (e) { return e } }
const e = error(() => env.check('orders[0].qtty'))
e.code     // → 'unknown_field'
e.subject  // → 'qtty'
e.line     // → 1
e.col      // → 10
error(() => env.run('orders[5].qty', { orders: [] })).code  // → 'index_out_of_bounds'
```

- `LexError`, `ParseError`, `CheckError` and `CompileError` have `line` and `col`, but for a `CompileError` about the size of the whole program. An `EvaluationError` has them in debug mode.
- An `EvaluationError`'s `stack` is its name and message, `"EvaluationError: division by zero"`: the frames would be the VM's own, which say nothing of the expression, and capturing them was most of what a failing evaluation cost.
- An unknown name sets `subject` and suggests a near declared name: `no field 'qtty' on Order (did you mean 'qty'?)`.
- A function call no overload fits sets `subject`, the function, and `args`, the argument types; a method or operator call sets neither.

**Errors are values inside an expression**, as in CEL. `x || true` is `true` even if `x` fails. Only an error that reaches the result is thrown. If the condition of `?:` fails, the whole expression fails: `order.status == "NEW" ? "open" : "closed"` throws when `status` is missing. It does not pick a branch. An error a custom function throws is different: it stops evaluation at once, even inside `||`.

---

## Language

### Operators

From the loosest to the tightest:

| Operators | |
|-----------|---|
| `? :` | conditional |
| `\|\|` | or |
| `&&` | and |
| `== != < <= > >= in` | comparison and membership |
| `+ -` | addition, subtraction, concatenation |
| `* / %` | multiplication, division, remainder |
| `! -` | not, negation |
| `. .? [] [?] ()` | field, optional field, index, optional index, call |

### Conversions

| Function | |
|----------|---|
| `int(x)` | from uint, double, decimal (toward zero), a string of digits, a timestamp (Unix seconds), or a duration (nanoseconds, as cel-go has it); out of range is an error |
| `uint(x)` | from int, double, decimal (toward zero), a string of digits; out of range or negative is an error |
| `double(x)` | from int, uint, decimal (nearest), or a string as Go's `ParseFloat` reads it (`"1e3"`, `"-Inf"`, `"NaN"`) |
| `decimal(x)` | from a string of digits with an optional point or exponent (100 significant digits at most), int, uint, or a double by its shortest string |
| `isDecimal(s)` | whether `decimal(s)` would accept the string |
| `string(x)` | a double as cel-go writes it (`"1.5"`, `"1.234567e+06"`), a decimal as decimal.js does, a timestamp as RFC 3339 in UTC, a duration in seconds (`"5400s"`), bytes as UTF-8 (an error where they are not) |
| `bool(x)` | from `"true"`, `"TRUE"`, `"True"`, `"t"`, `"1"`, and the same for false |
| `bytes(x)` | from a string, as UTF-8 |
| `type(x)` | the type of `x`: `type(1) == int`, `type(optional.none()) == optional_type` |
| `dyn(x)` | `x`, typed `dyn` |
| `timestamp(x)` | from RFC 3339 (`"2025-07-01T09:30:00Z"`, any fraction, `Z` or `±HH:MM`), or an int of Unix seconds |
| `duration(s)` | from a Go duration string (`"1h30m"`, `"300s"`, `"1.5ms"`) |
| `size(x)` | the length of a string (in code points), bytes, list or map |

### Optionals

| | |
|---|---|
| `optional.of(x)` | an optional holding `x` |
| `optional.none()` | an empty optional |
| `optional.ofNonZeroValue(x)` | `x`, or none if `x` is zero or empty |
| `o.hasValue()`, `o.value()` | whether it holds a value; the value (an error for none) |
| `o.orValue(v)`, `o.or(other)` | the value or `v`; the optional or `other`. `v` and `other` are evaluated only where `o` has no value, as in cel-go |
| `x.?f`, `x[?k]` | the field or entry as an optional |
| `[?x, …]`, `{?k: x, …}` | an element or entry included only if `x` holds a value |
| `o.optMap(v, expr)`, `o.optFlatMap(v, expr)` | `expr` of the value, if there is one |
| `optional.unwrap(list)`, `list.unwrapOpt()` | the values of a list of optionals, those of none left out |

Selecting through an optional stays optional: `order.?lines[0].qty` is none if the order has no lines. `has(o.f)` of none is `false`.

### Strings

| Method | |
|--------|---|
| `s.contains(t)`, `s.startsWith(t)`, `s.endsWith(t)` | substring tests |
| `s.matches(re)`, `matches(s, re)` | whether the RE2 pattern matches anywhere in `s`, in time linear in `s` |
| `s.size()` | length in code points |
| `s.lowerAscii()`, `s.upperAscii()` | ASCII letters lowered or raised |
| `s.trim()` | without white space at either end, as Go's `TrimSpace` |
| `s.split(sep)`, `s.split(sep, n)` | the parts between `sep`; with `n`, at most `n` parts |
| `s.substring(start)`, `s.substring(start, end)` | by code point |
| `s.indexOf(t)`, `s.lastIndexOf(t)` | code-point index, or `-1`; each takes an optional offset |
| `s.charAt(i)` | the code point at `i`, `""` at the end |
| `s.reverse()` | the code points reversed |
| `s.replace(old, new)`, `s.replace(old, new, n)` | every occurrence, or the first `n` |
| `list.join()`, `list.join(sep)` | a list of strings joined |
| `s.format(list)` | the list's values put into the clauses below, one each; a value no clause takes is an error, as in cel-go |
| `strings.quote(s)` | `s` in double quotes, escaped so it prints as it reads |
| `base64.encode(b)`, `base64.decode(s)` | standard base64 |
| `base64.encodeUrl(b)`, `base64.decodeUrl(s)` | base64url, `-` and `_` for `+` and `/`, written padded and read either way |
| `regex.replace(s, re, r)`, `regex.replace(s, re, r, n)` | each match, or the first `n`, replaced by `r`, in which `\1` is the first group's text, `\0` the match's and `\\` a backslash |
| `regex.extract(s, re)` | the first match as an optional, or its group's text where `re` has one group; none where there is no match, or its group took no part in it |
| `regex.extractAll(s, re)` | every match, or its group's text where `re` has one group, leaving out a match its group took no part in |

Strings index and compare by code point, not by UTF-16 unit.

`matches` takes RE2 syntax: flags `(?i)`, `(?m)`, `(?s)`, `(?U)`, named groups, `\A`, `\z`, `\b`, `\Q…\E`, POSIX classes (`[[:alpha:]]`) and Unicode classes (`\p{Greek}`, `\p{Lu}`). The `regex.` functions find matches as Go's regexp does: leftmost, a group's text as the branches are tried in order, a lazy repeat (`+?`) the shortest. They refuse what RE2 refuses: backreferences, lookaround, and repeats whose nested counts multiply past 1,000. A refused pattern is an `invalid_pattern` error: a `CheckError` where an environment checks a literal pattern, an `EvaluationError` otherwise. `regex.extract` and `regex.extractAll` take one group at most: a pattern of more is refused where an environment checks a literal one, and otherwise fails with `invalid_argument`, as does a replacement that names a group the pattern does not have (`\9`).

`format` clauses:

| Clause | Takes | Writes |
|--------|-------|--------|
| `%s` | any value except an optional | as text; a list as `[a, b]`, a map as `{k: v}` with sorted keys |
| `%d` | int, uint, double, a whole decimal | decimal digits |
| `%f`, `%.Nf` | int, uint, double, decimal | fixed point with `N` digits (6 by default, 100 at most) |
| `%e`, `%.Ne` | int, uint, double | scientific: `1.052033e+03` |
| `%b`, `%o` | int, uint (and bool for `%b`) | binary, octal |
| `%x`, `%X` | int, uint, string, bytes | hexadecimal |
| `%%` | | `%` |

A field whose name is not an identifier goes in backticks: ``headers.`content-type` ``.

### Macros

| Macro | |
|-------|---|
| `list.all(x, p)`, `list.exists(x, p)` | whether every, or any, element satisfies `p` |
| `list.exists_one(x, p)`, `list.existsOne(x, p)` | whether exactly one does |
| `list.filter(x, p)` | the elements that satisfy `p` |
| `list.map(x, e)`, `list.map(x, p, e)` | `e` of each element (that satisfies `p`) |
| `list.sortBy(x, key)` | sorted by `key`; equal keys keep their order |
| `e.all(i, v, p)`, `e.exists(i, v, p)`, `e.existsOne(i, v, p)` | with two variables: index and element, or key and value |
| `e.transformList(i, v, e2)`, `e.transformMap(k, v, e2)` | a list or map of `e2`; each also takes a filter before `e2` |
| `e.transformMapEntry(k, v, m)` | a map of the entries of each map `m` gives (`{v: k}` turns a map around); a key given twice is an error; takes a filter before `m` |
| `has(x.f)` | whether the field is set |
| `cel.bind(x, value, e)` | `e` with `x` bound to `value` |
| `list.reduce(acc, x, init, step)` | `acc` starts as `init` and becomes `step` for each element `x` in turn (a map's key); the result is the last. `step` is of `init`'s type. This library's own, in the shape cel-go's lead proposed (cel-spec#143), as CEL has no fold |

A one-variable macro over a map iterates its keys.

`reduce` keeps state from one element to the next, which no other macro does. A losing streak over trades, and the drawdown of an equity series:

```javascript
trades.reduce(s, t, [0, 0], t.pnl < 0.0 ? [s[0] + 1, math.greatest(s[1], s[0] + 1)] : [0, s[1]])[1]
equity.reduce(s, x, {"peak": 0.0, "dd": 0.0}, {"peak": math.greatest(s.peak, x), "dd": math.greatest(s.dd, s.peak - x)}).dd
```

### Lists and sets

These follow cel-go's lists and sets extensions.

| | |
|---|---|
| `list.sort()` | ascending; the elements must be of one comparable kind |
| `list.slice(start, end)` | elements from `start` up to `end` |
| `list.reverse()`, `list.distinct()` | reversed; without repeated elements |
| `list.first()`, `list.last()` | the first or last element as an optional |
| `list.flatten()`, `list.flatten(depth)` | nested lists spread in place |
| `lists.range(n)` | `[0, 1, …, n - 1]`, `n` up to 1,000,000 |
| `sets.contains(a, b)` | whether every element of `b` is in `a` |
| `sets.equivalent(a, b)`, `sets.intersects(a, b)` | whether each contains the other; whether they share an element |
| `a.hasAll(b)`, `a.hasAny(b)`, `a.hasExactly(b)`, `a.hasOnly(b)` | `sets.contains(a, b)`, `sets.intersects(a, b)`, `sets.equivalent(a, b)`, and whether every element of `a` is in `b` |

### Timestamps

Every getter takes an optional time zone: an IANA name (`"Europe/Berlin"`) or an offset of hours and minutes, signed or not (`"+05:30"`, `"5:30"`), the hours to 23, as cel-go reads one. Without one it uses UTC.

```js
import { Environment } from '@wawe-inc/cel'

const env = new Environment().registerVariable('at', 'timestamp')
env.run('at.getHours()', { at: '2025-07-01T12:30:00Z' })                  // → 12n
env.run('at.getHours("Asia/Kolkata")', { at: '2025-07-01T12:30:00Z' })    // → 18n
env.run('at + duration("1h") > at', { at: '2025-07-01T12:30:00Z' })      // → true
```

| Getter | |
|--------|---|
| `getFullYear()` | the year |
| `getMonth()` | 0–11 |
| `getDayOfMonth()` (0–30), `getDate()` (1–31) | the day of the month |
| `getDayOfWeek()` | 0 is Sunday |
| `getDayOfYear()` | 0–365 |
| `getHours()`, `getMinutes()`, `getSeconds()`, `getMilliseconds()` | the time of day |

Timestamps run from year 1 to 9999 with nanoseconds, as in protobuf and cel-spec.

### Durations

| | |
|---|---|
| `d.getHours()`, `d.getMinutes()`, `d.getSeconds()` | the whole duration in those units: `duration("3730s").getMinutes()` is `62` |
| `d.getMilliseconds()` | the milliseconds within the second, as the conformance tests have it (cel-go gives the whole duration in milliseconds); `int(d)` is the whole in nanoseconds |
| `-d` | negated |

Durations reach ±315,576,000,000.999999999 seconds, so the difference of any two timestamps is a duration.

### Math

| | |
|---|---|
| `math.greatest(…)`, `math.least(…)` | of several numbers, or of one list |
| `math.sum(list)` | the total of a list of numbers or durations, of its type (an empty one's is zero); this library's own |
| `math.ceil`, `math.floor`, `math.round`, `math.trunc` | of a double or a decimal |
| `math.abs`, `math.sign` | of any number |
| `math.sqrt(x)` | a double |
| `math.isNaN`, `math.isInf`, `math.isFinite` | of a double |
| `math.bitAnd`, `math.bitOr`, `math.bitXor`, `math.bitNot`, `math.bitShiftLeft`, `math.bitShiftRight` | on 64-bit ints and uints |

### Decimals

`decimal` is this library's own type; CEL has none. It behaves as [decimal.js](https://github.com/MikeMcl/decimal.js) does with 34 significant digits: a value keeps its digits, and arithmetic rounds to 34 significant digits, half up. The tests check every operation against decimal.js.

| Operation | Result |
|-----------|--------|
| decimal `+ - * /` any number | a decimal; a double is read by its shortest string |
| decimal `%` any number | the remainder of a truncated division |
| `-d`, `math.abs`, `math.sign` | a decimal |
| `math.ceil`, `math.floor`, `math.round` (half away from zero), `math.trunc` | a whole decimal |
| `math.greatest`, `math.least`, `math.sum` | a decimal |
| `math.sqrt` | a double |
| `== != < <= > >=`, `in` | by value, against any number: `decimal("0.1") == 0.1` |
| `sort()`, `sortBy`, `distinct()` | by value |

- A decimal has at most 100 significant digits. An exponent past 6144 is a `decimal overflow` error.
- No literal is a decimal. `decimal("0.1")` makes one, as do declared fields and variables.
- `decimal()` reads digits, a point and an exponent only, not decimal.js's `0x`, `_`, `Infinity` or `NaN`.
- A remainder whose quotient needs more than 34 digits is an error, so every operation takes bounded time.
- A map or object from the host that holds declared decimals, timestamps or durations cannot be compared whole (`a == b` is a `CheckError`): the host's strings `'1.0'` and `'1'` would differ. Compare the fields instead.
- `library: { exclude: ['decimal', 'isDecimal'] }` removes the functions.

---

## TypeScript

The package ships its own declarations, `src/index.d.ts`.

```ts
import { Environment, Budget, EvaluationError, type CelType, type EnvironmentJSON } from '@wawe-inc/cel'

const env = new Environment({ limits: { maxCost: 1_000_000 } })
  .registerType('Order', { id: 'string', qty: 'int' })
  .registerVariable('orders', 'list<Order>')

const type: CelType = env.check('orders.size() > 0')    // 'bool': a type is a string
const result = env.run('orders.size() > 0', { orders: [] })  // unknown: narrow it before use
if (typeof result === 'boolean') console.log(result)

try {
  env.run('orders[0].qty', { orders: [] })
} catch (e) {
  if (e instanceof EvaluationError && e.code === 'index_out_of_bounds') console.log('no orders yet')
}

const json: EnvironmentJSON = env.toJSON()
```

- Results are `unknown`, because their type depends on the expression. `env.check()` tells you which type to expect.
- `code` on each error class is a union of its codes, so a `switch` over it is checked.
- `CelTimestamp` and `CelDuration` describe the timestamp and duration objects the VM returns.

---

## CLI

Installing the package also installs a `cel` command.

```bash
cel '1 + 2'                                                        # 3
cel 'name.startsWith("J") && age >= 18' --vars '{"name": "Jane", "age": 25}'   # true
cel compile 'x > 10'                                               # Base64 bytecode
cel eval '<base64>' --vars '{"x": 42}'                             # true
cel --help
```

Whole numbers in `--vars` become `BigInt`. The CLI does not check types.
