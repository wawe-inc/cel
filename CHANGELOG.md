# Changelog

All notable changes to this project will be documented in this file.

## [2.7.0] - 2026-12-07

### Changed

- Decimals and timestamps evaluate faster, the more so where the host gives them as strings: a decimal field against a number literal in 0.48 of the time under Bun and 0.61 under Node, two decimal fields 0.39 and 0.58, their ratio 0.45 and 0.59, a clock given as an RFC 3339 string against a `timestamp("…")` literal 0.22 and 0.18, and a timestamp field against that clock 0.33 and 0.28. A decimal keeps its digit count, and one of 15 digits or fewer is held and worked on as a number, a big integer made only where an operation needs one; a result of more digits is rounded by arithmetic, not written out and read back; an RFC 3339 timestamp is read at its fixed places, not by a regular expression and a `Date`; a `timestamp()` or `duration()` of a string literal, and a number literal a decimal meets, are read once for their program; a decimal compared with a number skips the branches that cannot take it; an error is thrown once. Results, errors and the cost charged are as they were. `bun run bench` has cases of them.
- A failing evaluation costs a fifth of what it did under Bun and a ninth under Node: an `EvaluationError` is made without the VM's frames, so its `stack` is its name and message (`"EvaluationError: division by zero"`), and it has no `line` or `col` of its own outside debug mode, where they were `undefined`. `Error.stackTraceLimit` is set to 0 while it is made and put back whatever happens. Its message, `code` and `JSON.stringify()` are as they were.

### Fixed

- `env.analyze()` lists a string that `size()` reads among its `paths`: it was in `elements` alone, which names lists and maps, so a host comparing paths could skip an expression whose result had changed. A test now changes what `analyze()` leaves out of random expressions' data and finds the same outcome. DOCS.md says when a result may be reused.

## [2.6.1] - 2026-12-04

### Fixed

- `estimateCost`, and so `validate()`, could come in under what an evaluation spends: a `reduce` accumulator read whole through an optional (`a.value()`), a `join` separator, a loop over a map's keys counted as its values, the elements of a list a loop built, of a literal, or of one `sort`, `reverse`, `slice` or `distinct` gave, what a value declared `dyn` holds, a `format` (charged its pieces and its string), and an index by a key of `dyn`. A random search of 48,000 expressions now finds none under.
- `o.orValue(d)` and `o.or(p)` evaluate `d` and `p` only where `o` has no value, as cel-go does: `optional.of(1).orValue(1/0)` is `1`, where it was a division by zero, and the alternative's work is not done or charged.
- `s.format(list)` refuses a value no clause takes, as cel-go does: `"%s".format(["a", "b"])` dropped the `"b"`.
- A time zone offset is read as cel-go reads one, its hours and minutes of any digits, signed or not (`"+5:30"`, `"5:30"`, `"-0:30"`), the hours to 23: only `±HH:MM` was.
- `undefined` from the host is no value wherever it comes: a list element read by index came back as `undefined`, a map entry of it was set for `has()` and `in` but none for `.?`, and a custom function's `undefined` result passed on as a value.
- `math.sum()` of an empty list of decimals reached the host as the library's internal decimal, not the string `"0"` every other decimal reaches it as: as the result, within a list or map of it, and as a custom function's argument.

## [2.6.0] - 2026-12-03

### Added

- `int(duration)`, the duration in nanoseconds, from cel-go's standard library: `double(int(held)) / double(int(session))` is a share of a session. A duration past what an int holds (about 292 years) is an overflow.
- `math.sum()` of a list of durations, a duration: an average holding time is `duration(string(int(math.sum(holds)) / size(holds)) + "ns")`.
- `env.validate(src, { sizes, stringSize, maxCost })`: with sizes or a limit, an expression that may cost more than the limit (`maxCost`, or the environment's) is an issue `too_costly`, at the smallest part whose cost alone passes the limit (a loop, a call), or at the loop over a list of no given size, named as its `subject`; one call where two were needed. Without them, `validate()` is as it was.
- `list.reduce(acc, x, init, step)`, a fold, in the shape cel-go's lead proposed in cel-spec#143, which CEL has not taken up: a losing streak, a running peak or a drawdown, which no other macro can keep. Its step is held to its initial value's type, and `estimateCost` bounds it where its accumulator is read only by its elements or fields. As in cel-go, a macro is matched by its number of arguments: a custom `reduce` of another number is called as before. An extension of this library's, which `library` may leave out.

### Changed

- `estimateCost` counts a value of an enum, where no size is given for it, as its longest value rather than `stringSize` characters.

## [2.5.0] - 2026-12-03

### Removed

- `optional.ofNonZero`, another name of `optional.ofNonZeroValue` kept from cel-vm, which cel-go does not have: the check suggests `optional.ofNonZeroValue`.

### Fixed

- `dyn()` of a variable declared `uint` stays a uint, as 2.4.0 had it only for a literal: `type(dyn(u))` was `int`, and `dyn(u) - dyn(2u)` gave `-1`. A value the host gave out of uint's range is refused there.
- `estimateCost` counts a value declared `dyn` as large as its size, as documented: `x + x` was estimated at 0 however long `x` was, and `size(x)` of no given size at 32 where it is unbounded.
- A list or map literal compared with, or passed where, a type holding an enum is expected has its string literals held to the enum's values, as the 2.3.0 notes promised a map's literal keys would be: `{"LOST": 1} == m` with `m` a `map<Status, int>` passed the check.
- An unknown function or method in an expression compiled without an environment has its `line` and `col`, and a method's code is `unknown_function`, where it was `compile`.

## [2.4.0] - 2026-12-03

### Removed

What cel-vm took beyond CEL, so an expression this library accepts runs on cel-go as well: each was refused by cel-go, and an expression written with one now fails the check (or, unchecked, to parse or to evaluate) with what CEL has in its place.

- `**`, the power operator, and `^`, an integer XOR: `2 ** 3` is a `ParseError` ("CEL has no ** operator"). `math.bitXor(a, b)` is CEL's XOR.
- Indexing a string, `"abc"[1]` and `[?1]`: `s.charAt(1)` gives the code point.
- `int`, `uint` and `double` of a bool: `b ? 1 : 0`.
- `toLowerCase()` and `toUpperCase()`, aliases of `lowerAscii()` and `upperAscii()`, and `math.max` and `math.min`, which `math.greatest` and `math.least` stand for: the check suggests each.
- A trailing comma in the arguments of a call, `f(a, b,)`; a list or map literal keeps its own, as CEL has it.
- A `\u` or `\U` escape of half a surrogate pair, `"\uD800"`, which became `U+FFFD`: a `LexError`, as cel-go has it.

Bytecode an earlier version wrote no longer decodes, as the format is now version 3 (see Changed): compile the source again.

### Added

- A literal that could never be read is a `CheckError` where it is written, as cel-go's literal validators report one: a pattern RE2 refuses (`s.matches("(")`, code `invalid_pattern`), and a `timestamp()`, `duration()` or `decimal()` of a string it cannot parse (`invalid_literal`). `env.validate()` lists them with the rest.
- The global form of `matches`, `matches(s, pattern)`, which cel-spec has beside the method.
- cel-go's regex extension: `regex.replace(s, pattern, replacement[, count])`, `regex.extract(s, pattern)` and `regex.extractAll(s, pattern)`, matches found leftmost-first as Go's regexp finds them (a lazy repeat the shortest, a group as its branches are tried in order) on this library's engine, in time linear in the string a search, and charged as `matches` is. A literal pattern of more than one group is refused by `extract` and `extractAll` at the check.
- From cel-go's other extensions: `list.hasAll`, `hasAny`, `hasExactly` and `hasOnly`; `optional.unwrap(list)` and `list.unwrapOpt()`; `base64.encodeUrl` and `base64.decodeUrl`; and the comprehension `transformMapEntry(k, v, {…})`, a map of the entries each element gives.

### Changed

- Evaluating is faster under Bun and Node. Loops take half the time or less: `l.exists(v, v > 3)` runs 2.5× faster under Bun and 2× under Node, `l.all(v, v >= 0)` over 100 elements 3× and 2.7×. The element goes straight to the loop's variable, and one instruction ends a pass, storing its step and jumping back, so a pass runs half the instructions it did. Other expressions run 9–34% faster under Bun and 6–13% under Node, as the dispatch loops switch on integer literals, which both engines compile to a jump table.
- A loop's pass costs about half as much, as a pass costs the instructions of its body: `orders.all(o, o.qty > 0)` over 100 orders costs 606 where it cost 1,212, so a `maxCost` admits about twice the passes, and `estimateCost` is as much lower.
- An operator of literals folds to a constant however deep it is, of uints as well: `x * (60 * 60 * 24)` multiplies by one constant, where only the innermost operator folded, and `5u + 3u` is `8u`.
- The bytecode format is version 3, of the new loop instructions.
- Compiling in an environment takes half the time: `env.program()`, `env.run()` and `env.check()` build the program the VM runs from the compiler's output, where they wrote bytecode only to read it back, and `compile()` writes the bytes when asked for them. `compile(src, { debugInfo: true })` outside an environment is cached apart from `compile(src)`.

### Fixed

- `-9223372036854775808 % -1` is an overflow error, as cel-go has it: the compiler folded it to `0`.
- A uint stays one through `dyn()`, as cel-go keeps it: `type(dyn(1u))` is `uint`, where it was `int`, and `dyn(1u) - dyn(2u)` overflows, where it gave `-1`. A uint divided by, or taken modulo, a uint the checker could not type is held to uint's range: `dyn(18446744073709551615u) / dyn(1u)` was an int overflow.

## [2.3.0] - 2026-12-03

### Added

- `Budget`: `env.run(src, activation, { budget })`, `env.evaluate` and a program's function run within what a budget has left as well as the environment's `maxCost`, and charge it what they spent, however they end, so several evaluations share one limit and one evaluation's cost can be read (`budget.spent`), as cel-go reports an evaluation's actual cost. An evaluation started from a custom function cannot be given the budget an outer evaluation is using, which it would spend twice.
- `env.registerEnum(name, values)`: a type of string that holds one of a fixed set. The checker refuses a string literal of none of its values compared with one (`o.status == "SHIPED"`), looked up among them or passed for a parameter of one, and `Status.SHIPPED` names a value, as a protobuf enum's constant does in CEL. An enum keys a map (`map<Status, int>`), whose literal keys are held to its values.
- Nullable types, written `decimal?`, `int?`, `timestamp?`…: a value that may be `null` as well, which compares with `null` as cel-go's wrapper types do; arithmetic on a `null` is an error at evaluation. Comparing a field without the `?` with `null` is refused with a pointer to `has()` and the `?`.
- `env.estimateCost(src, { sizes })`: the most an evaluation may spend in `maxCost`'s units, given the sizes of the lists, maps and strings it reads, as cel-go's `EstimateCost` takes size hints, or unbounded with the list of no given size a loop runs over; so an expression that can never finish within the limit is refused where it is written.
- `env.analyze(src)`: what an expression reads, the variables, the paths into them (`orders[].qty`) followed through loops and bindings, the lists whose elements it reads which there are, the functions it calls and the string literals it compares a path with, so a host can skip an expression nothing it reads changed for.
- `env.validate(src, { type })`: every issue of an expression with where each is, without throwing, as cel-go's `Compile` reports them, and the result held to an expected type or one of several.
- A stable `code` on every error of an expression (`cost_exceeded`, `division_by_zero`, `no_such_key`, `null_value`, `unknown_field`, `enum_value`…), as Node's errors carry one; an unknown field, variable, function, method or enum value names it (`subject`) and what it may misspell (`did you mean 'qty'?`), and an undeclared variable's `CompileError` gives where it is. The code is read from what the VM wrote, never from a key or a pattern written into the message.
- `env.toJSON()` and `Environment.fromJSON(json, implementations)`: an environment's declarations (options, object types, enums, variables, constants, and functions, methods and operators by signature) as plain JSON, and an environment of them that checks and compiles alike, as cel-go's environment config; a browser can check what a server evaluates.
- `env.extend()`: a child environment that holds the parent's declarations, options and functions and adds its own, as cel-go's `Extend`.
- `libraryNames`: every name the `library` option takes, sorted, so a pinned allow-list can be held to it.
- `list.first()` and `list.last()`, which give an optional, none of an empty list, as cel-go's lists have them.
- `math.sum(list)`: the total of a list of ints, uints, doubles or decimals, of its type, an empty list's the zero of its type. CEL has no fold to add up a list with; this library adds one, next to `math.greatest`.

### Changed

- In an environment, a field of an object type that the host gives as `null` is unset as one it leaves out is: `has(stats.ratio)` is `false` and `stats.?ratio` is none, as an unset protobuf field is in cel-go.
- Reading a decimal is some twice as fast: an amount of up to 15 significant digits (`'-1234.50'`) and an int are read with arithmetic on a number, which holds them exactly, rather than a regular expression and a big integer of a string.
- A call of a custom function costs a nanosecond or two more: the VM charges what converting its arguments for the host spends, and tells a `Budget` what an evaluation spent before one threw.

### Fixed

- `matches` takes RE2's syntax, as cel-spec has it, and finds a match in time linear in the string on an engine of this library's own, charged to the cost limit as it goes: it ran JavaScript's `RegExp`, of another syntax, whose backtracking no limit could stop, so it no longer needs leaving out of the library for untrusted expressions. A pattern RE2 refuses (a backreference, lookaround, repeats whose nested counts multiply past 1,000) is an error with the code `invalid_pattern`. `(?i)` folds case as RE2 does (`k` matches the Kelvin sign, `[^k]` does not), and a call is charged its program and every instruction a step visits.
- An object of the activation shaped as the VM's error or optional (`{"__celError": true, …}`) is the map it is, as one shaped as anything else is: data could make an evaluation fail with a message of its choosing.
- `registerConstant` refuses a value not of its type, where it wrapped an int past 64 bits to another and read a string constant's object as `[object Object]`; `Environment.fromJSON` refuses JSON it did not write as an `EnvironmentError`, and checks an operator registered before an enum it takes against the standard library as that enum is.
- A decimal with a double is a decimal, as decimal.js has it, where 2.1.0 made it a double: the double is read by its shortest string, so `price * 1.05` is exact where it was `10605.105000000001`, and `decimal("0.1") == 0.1` compares the decimal `0.1`. A double that is infinite or NaN in arithmetic with a decimal is an error.
- In an environment, a decimal behind `dyn` in arithmetic the checker typed as another number (`dyn(d) + 1`, an `int`) is an error, as a value that fits no overload it chose is in cel-go; it gave a decimal the checker had not typed.
- `line` and `col` are enumerable fields of an error: under Bun, JavaScriptCore's own `line` of every `Error` hid ours, and gave an `EvaluationError` without debug info the line of the VM it was thrown in.
- A misspelt method or function, as `orders.exist(o, …)`, is reported as itself rather than as its loop variable undeclared.
- `env.enableDebug()` gives positions to the errors of an expression compiled before it was called, and `compile(src, { debugInfo: true })` is cached apart from `compile(src)`: either took the other's bytecode from the cache.

## [2.2.0] - 2026-12-03

### Added

- `env.registerOperator(signature, impl)`, as cel-js has it: `'Vec + Vec'`, `'Money * int: Money'`, `'Vec < Vec'` or `'-Vec'` overloads `+ - * / %`, `< <= > >=`, or `-` and `!` of one operand, for types the standard library leaves the operator out for. It applies where the checker knows the operands' types; an operand of `dyn` takes the built-in operator.
- A variable may have a dotted name, `registerVariable('a.b', ...)`: an expression that selects `a.b.c` reads the variable of the longest of its prefixes declared, as cel-spec resolves qualified names, and a loop or `cel.bind` variable hides them.
- `google.protobuf.Timestamp`, `google.protobuf.Duration` and `optional_type` are type identifiers: `type(timestamp(s)) == google.protobuf.Timestamp`.
- The conformance tests moved from google/cel-spec to cel-expr/cel-conformance; ported again from there, with its new lists and sets extension tests, 1,919 of 2,068 pass.

### Changed

- `type()` of an optional is `optional_type`, as cel-go names it, where it was `optional`.

### Fixed

- In an environment, `type()` of a type is `type`: `type(int)` was `string`, a type being its name at runtime.

## [2.1.0] - 2026-12-03

### Added

- The decimal extension: a `decimal` type for amounts that must be exact (`decimal("0.1") + decimal("0.2") == decimal("0.3")`), behaving as decimal.js does configured to 34 significant digits, which the test suite checks it against. A value read keeps its digits (100 at most); `+ - * / %` of a decimal with a decimal, an int or a uint round to 34 significant digits, half up, and with a double are a double; it compares with every number; `decimal()` and `isDecimal()` make and tell one, and `double()`, `int()`, `uint()`, `string()`, `type()`, the `math` functions, `format`'s `%s %d %f`, `sort`, `sortBy` and `distinct` take it. A remainder whose quotient needs more than 34 digits is an error, where decimal.js works it out at a cost that grows with the exponents. A decimal reaches the host as its string, and the host may give one as a string, a `BigInt`, a `number` or a decimal library's object (decimal.js, Prisma's `Decimal`).
- Values in the host's forms: in an environment, a value declared `decimal`, `timestamp` or `duration` may be a string (a decimal's digits, an RFC 3339 string, nanoseconds since the Unix epoch, a duration string such as `"1.5s"`), a `Date` or a `BigInt`, read as one where an expression reads it. A list of them is read whole, a map's values and an object's fields one by one.
- Nanosecond timestamps and durations, as cel-spec has them: `timestamp()` and `duration()` read to the nanosecond, `string()` writes it, and arithmetic and comparisons keep it. A timestamp or duration the VM gives carries `ns`, the nanoseconds past `ms`. With cel-spec's latest bounds and their tests ported, 1,600 of 1,744 ported cel-spec tests pass.
- The environment option `homogeneousAggregateLiterals`, as cel-go's: a list or map literal of elements, keys or values of more than one type is refused.

### Changed

- A map's key type in a declaration or a function's signature is an `int`, `uint`, `bool` or `string`, as CEL has it: `map<double, int>` or `map<decimal, int>` throws `EnvironmentError`.
- In an environment, comparing a map or an object the host gave that holds declared decimals, timestamps or durations whole (`==`, `!=`, `in`) is a `CheckError`, as they would be compared as the host wrote them: compare them one by one. Comparing one with `null` or `optional.none()`, and comparing what the expression built itself, is unchanged.
- Durations reach ±315,576,000,000.999999999 seconds and the difference of any two timestamps is a duration, as cel-spec has had them since it aligned its bounds with protobuf's well-known types; the difference was bound by int64 nanoseconds, as cel-go's. `duration()` cuts a fraction finer than a nanosecond. A timestamp or duration given as `{ __celTimestamp, ms }` must have whole milliseconds.
- An expression with uint arithmetic evaluates about 5% slower, and a call of a custom function about 2%, for what the decimal extension and the conversion of host values add to the VM; other expressions evaluate 1–6% faster than on 2.0.2.
- Bytecode compiled by this version may use a new opcode, `ADAPT`, and new builtins, which 2.0 does not evaluate; bytecode compiled by 2.0 evaluates as before.

## [2.0.2] - 2026-12-03

### Changed

- `exists`, `all`, `filter` and `map` evaluate 40–60% faster, and other expressions 5–17%: a loop's pass runs fewer instructions (a condition `true` is left out, `all` and `exists` test the value their step computes, and a step `c ? x : accumulator` jumps straight back when `c` is false); `cel.bind`, `optMap` and `optFlatMap` compile to no loop; and the VM no longer checks the top of its stack after every instruction. The bytecode format is unchanged: bytecode 2.0.1 compiled evaluates as before, and bytecode this version compiles evaluates on 2.0.1.

### Fixed

- The README's benchmarks compare with marcbachmann/cel-js 8 as measured; the ratios in 2.0.1's README came from a different package of the same name.

## [2.0.1] - 2026-12-02

The first version on npm, published with provenance; 2.0.0 was withdrawn from it.

### Fixed

- `require('@wawe-inc/cel')` works where Node can require an ES module (20.19, 22.12 and later): the package exports its entry as `default`, not only `import`.

## [2.0.0] - 2026-12-02

First release as `@wawe-inc/cel`, a fork of cel-vm 1.0.6.

### Added

- **Type checking.** Every expression compiled in an `Environment` is type-checked against its declarations; a call or operator no overload of which takes its arguments throws `CheckError` with the line and column of the node.
- `env.check(src)` returns the type of an expression's result, such as `'bool'` or `'list<Order>'`.
- `env.registerType(name, fields)` declares object types; `registerVariable` takes any CEL type string: `list<Order>`, `map<string, double>`, `optional<int>`.
- `registerFunction` and `registerMethod` take a signature, `'clamp(double, double, double): double'` or `'Order.total(double): double'`, with type parameters and overloads of one arity; a name may be qualified, as `fin.round2`.
- `limits.maxCost` bounds one evaluation: a loop's pass costs the instructions of its body, a string, list, bytes, map or object an operation builds or reads whole costs its size, and deep comparisons every element they compare; 1,000,000 is a few milliseconds of work.
- The `library` option narrows the built-in functions, methods and macros expressions may call, by `include` or `exclude`.
- Type identifiers are values: `type(x) == int`.
- `map(x, pred, f)`, the three-argument map macro.
- `optional.value()` and `optional.or()`.
- The rest of cel-spec's optionals: `optMap` and `optFlatMap`, `{?key: value}` map entries, and selection or indexing of an optional, which chains as `.?` and `[?]` do: `order.?lines[0].qty`.
- `format` takes every clause of cel-spec's strings extension: `%f` and `%e` with a precision, `%b`, `%o`, `%x`, `%X`, and `%s` of lists, maps, bytes, timestamps and durations.
- `s.reverse()`, `s.lastIndexOf(sub, offset)` and the negation of a duration.
- cel-spec's two-variable comprehensions: `all`, `exists` and `existsOne` of an index and element or a key and value, `transformList` and `transformMap`.
- `base64.encode` and `base64.decode`.
- cel-go's lists and sets extensions: `sort`, `sortBy`, `slice`, `reverse`, `distinct`, `flatten`, `lists.range`, `sets.contains`, `sets.equivalent`, `sets.intersects`; and `math.sqrt`.
- The escapes `\?`, `` \` `` and `\X` (an upper-case hex escape), and raw bytes written `br'…'` as well as `rb'…'`.
- Field names in backticks, for a key no identifier can name: ``headers.`content-type` ``.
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
- The compile caches keep the last 1024 expressions instead of every one.
- An expression nested deeper than the call stack throws `ParseError` instead of `RangeError`.
- `ParseError` and `CheckError` take an optional position.
- **Breaking:** `==` and `!=` share one precedence level with `<`, `<=`, `>`, `>=` and `in`, as in cel-spec: `true == 1 < 2` is `(true == 1) < 2`.
- **Breaking:** conversions read and write as cel-go does: `double()` takes Go's float syntax (`"1_000"`, `"-Inf"`, `"NaN"`, no spaces); `timestamp()` takes RFC 3339 only, refusing a day, hour or offset out of range; `string()` writes a double as Go's `%g` (`"1.234567e+06"`) and a timestamp without trailing zeros in its fraction.
- **Breaking:** string functions follow cel-spec: `lowerAscii` and `upperAscii` change ASCII letters only, `trim` removes Unicode white space as Go's `TrimSpace`, `split(sep, n)` is Go's `SplitN`, an empty `split` separator gives code points, `replace` with an empty pattern matches between code points, and an `indexOf` offset outside the string is an error.
- **Breaking:** `d.getMilliseconds()` of a duration is the milliseconds within its second, as cel-spec's tests have it; `strings.quote` writes control characters as `\xHH`.
- **Breaking:** a time zone is an IANA name or `±HH:MM`; `"+0530"`, which JavaScript reads, is refused.
- **Breaking:** a map literal's key must be an int, uint, bool or string at evaluation too.
- **Breaking:** `registerVariable` and `registerConstant` take an identifier; a dotted name could never be read.
- A call with a number of arguments none of the function's overloads takes is a `CheckError` in unchecked expressions too, and bytecode whose call gives a built-in such a count does not decode.
- `x.?f(…)` is a syntax error; CEL has no optional call. `1.size()` and `2.?b` select from an int, as a `.` begins a fraction only before a digit.

### Fixed

- Nested comprehensions shared one element and one accumulator register, so an inner loop overwrote the variables of an outer one: `[1, 2].map(x, [10, 20].map(y, x + y))` gave `[[20, 40], [20, 40]]`, `cel.bind(a, 1, cel.bind(b, 2, a + b))` gave `4`, and a filter over an inner `exists` crashed.
- The range of a comprehension was compiled inside its own scope: `x.all(x, …)` read the loop variable instead of `x`.
- A comprehension over an error or a value that is no list or map crashed the VM instead of giving the error.
- `a != b` with an error on either side gave `false` instead of the error.
- `math.*`, `strings.quote` and `optional.*` counted as undeclared variables in strict mode.
- A macro's accumulator, `__result__`, could be read and shadowed by an expression.
- `map(x, pred, f)` ignored `f`.
- `x?.f` and `x[?k]` of an error gave `optional.none()` instead of the error.
- A variable named after a prototype member (`constructor`, `toString`, `__proto__`) read the activation's prototype in permissive mode; the activation is read by its own properties only.
- Comparing or searching structures that share their parts (`cel.bind(a, [x, x], …)` repeated) took time exponential in what was charged; every element compared is charged now. So is every key of a plain object.
- `format`, `join` and `math.max`/`math.min` stringified nested lists through JavaScript, unboundedly; `join` and `math.max`/`math.min` take only what CEL defines them for, and `format` writes nested values as cel-spec does, charged as it writes them.
- `join`, `replace` and `format` built their result before it was charged; they charge it first.
- `replace` with a limit was quadratic, and with an empty pattern and a large limit never ended.
- `math.bitShiftLeft` and `**` worked out integers of any size before refusing them, and `2 ** -1` threw a `RangeError`.
- An evaluation that threw left uint flags in the pooled stack for the next one, which could then report a false overflow; and uint tracking was lost past 256 stack slots.
- A timestamp or duration forged in the activation's data took date functions out of range (`RangeError`).
- Hand-written bytecode could hang (a jump back to no loop), or throw `TypeError` or `RangeError`; it fails to decode, or with `EvaluationError`.
- The checker bound a type parameter to the first argument's type even where a later one held `dyn`, so `(false ? [1] : [1, "a"])[1]` checked as `int`.
- A list or map literal holding an error was a value; it is the error. A map literal with a key twice is an error.
- `int("")`, `int("0x10")` and `int(" 1")` were read; `int()` and `uint()` of a string out of range, and `uint(18446744073709551615.0)`, were not refused.
- `math.round` rounded half up; it rounds half away from zero.
- Map lookups and map literals with numeric keys scanned every key: a map literal of int keys took quadratic time, and `m[0.5]` read a whole map uncharged. A key of another numeric type is found in one step.
- Indexing a string, comparing strings or bytes, and `size()` of a plain object were not charged for what they read.
- `indexOf`, `lastIndexOf`, `contains`, `split` and `replace` could take time quadratic in a long pattern; a pattern of more than 32 characters is searched by KMP.
- `duration()` backtracked cubically on long strings, and the time zone formatters it caches grew without bound; strings are 64 characters at most and the cache keeps 64 zones.
- `[optional.of(1)]` unwrapped its element, as only `[?optional.of(1)]` should; `null.orValue(1)` gave `null`; the checker flattened optionals nested in optionals. Optionals nest as they are made now.
- The uint flag of a stack slot survived what overwrote it, so `size([1u]) - size([1u, 2u])` reported a uint overflow; `uint()` results and `type()` of a uint are tracked now.
- A `dyn` argument did not widen a type parameter bound before it, so `([1] + x)[1]` checked as `int` for an `x` of strings.
- Hand-written bytecode could read the previous evaluation's values below its stack, or spin on a spent iterator without cost; decode verifies stack depths on every path, and every pass of a loop is charged.
- A condition of `?:` that was an error took the then-branch: `user.role == "admin" ? "allow" : "deny"` allowed a user without a role. The error is the result now.
- `charAt` with an index of `dyn` read Array prototype members (`"abc".charAt(["constructor", 1][0])` gave the JS `Array`); index arguments must be ints.
- `math.greatest` and `math.least` compared strings, at a cost of their length uncharged; they take numbers, as CEL defines them.
- Comparing maps or objects listed their keys before it charged them, and nothing was charged where their sizes differed; strings compared inside lists, and long keys looked up in maps, were not charged.
- A time zone named in a thousand spellings rebuilt its formatter each time; a fixed offset needs none now, and building one is charged.
- uint values lost their uint-ness through bindings, lists and functions: `cel.bind(y, 1u, y - 2u)` gave `-1`. In an environment, arithmetic the checker finds to be of uints runs as uint, and `type()` of a declared uint is `uint`.
- Integer literals out of range wrapped: `9223372036854775808` was `-9223372036854775808`. They are refused.
- Hand-written bytecode could advance an activation object shaped like an iterator, put a loop's body outside the span it is charged for, read a local never written, or make decode allocate for counts its bytes cannot hold; each is refused.
- A source of millions of tokens was lexed whole before the parse limits applied; with `maxAstNodes` set, lexing stops at what it could allow.
- `&&` and `||` returned a right side that was no bool as it was: `true && "false"` gave the string `"false"`, and `[1].all(x, d)` gave `d`. It is an error.
- `optional.of()` and `optional.ofNonZeroValue()` wrapped an error as a value, so `optional.of(missing).hasValue()` was true; the error is the result.
- Optionals never compared equal: `optional.of(1) == optional.of(1)` was false, so `x.?f != optional.none()` held for an absent `f`.
- `duration()` parsed with a regular expression that backtracked, and read only what matched in a string (`"1hxyz"` was an hour); it reads the whole string in one pass.
- A call of 256 arguments or more wrapped its one-byte count, and other operands past their widths wrapped alike; they are compile errors.
- uint division and modulo took a negative int behind `dyn`.
- A named time zone was charged as little as a scalar call, though each takes microseconds.
- `"abc"[?1]` was none.
- Years before 100 were read as 19xx by the day-of-week and day-of-year functions.
- A bytes literal took memory per source character as it was lexed.
- Strings compared by UTF-16 unit: `"\U0001F600" < "\uFFFF"` was true. They compare by code point.
- In an unchecked expression, a built-in called with too few arguments took a value of the expression around it as its own: `"xyz" + string("abc".contains())` gave `"xyzfalse"`.
- `filter` and `map` copied their result each pass, quadratic in time and in cost: a `map` over 2,000 elements exceeded a cost limit of 1,000,000. They append in place.
- `int(timestamp)` before 1970 rounded toward zero; `(-9223372036854775807 - 1) % -1` was no overflow; `math.greatest` and `math.least` ordered NaN; `hasValue()` of no optional was `false`; `optional.ofNonZeroValue` kept a zero duration, the epoch and an empty object; `getMilliseconds(tz)` took any zone.
- `has()` of a field of a scalar is `false` and `x.?f` of a scalar none, as in cel-go.
- A leading U+FEFF was dropped from string constants and from `string()` of bytes; `-0.0` and `0.0` shared one constant, so `string(-0.0)` gave `"0"`.
- A value of the activation nested deeper than the call stack fails as such, not as a malformed program, and so does an element the host left `undefined`.
- The ported cel-spec tests pass 1,577 of 1,726, where cel-vm passed 911 of 1,060; the parser's, the comparisons', the math and strings extensions', the two-variable macros', the optionals' and the encoders' are ported whole.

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
