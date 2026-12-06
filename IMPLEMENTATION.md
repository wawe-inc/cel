# @wawe-inc/cel: Implementation

## Motivation

@wawe-inc/cel, a fork of [cel-vm](https://github.com/marvec/cel-vm), implements the [Common Expression Language](https://github.com/google/cel-spec) (CEL) using a **bytecode virtual machine** rather than the conventional tree-walking interpreter.

The fundamental problem with tree-walking is that it re-traverses the parsed AST on every evaluation. In use-cases like policy engines, rule engines, or analytics pipelines, the same expression is evaluated thousands or millions of times against different inputs. A tree-walker pays the full traversal cost every time. CEL-VM pays it once — at compile time — and subsequent evaluations run a tight dispatch loop over a flat array of instructions.

cel-vm set out to be 5–25× faster than tree-walking implementations. Against marcbachmann/cel-js 8, a tree-walker that binds each node's evaluation as it parses, it is faster on arithmetic, comparisons and calls, and slower on list literals, field access and, after other expressions have run, comprehensions (see the README's Benchmarks). What the fork adds is that it checks expressions statically against typed declarations and bounds what one evaluation may cost, so expressions written by someone else can be accepted, refused or stopped before they do harm. It has no runtime dependencies.

---

## Pipeline Overview

```
Source String
     │
     ▼
 ┌────────┐
 │ Lexer  │   hand-written tokeniser
 └────────┘
     │  token[]
     ▼
 ┌────────┐
 │ Parser │   recursive-descent, operator precedence
 └────────┘
     │  AST
     ▼
 ┌─────────┐
 │ Checker │   macro expansion, name resolution, type inference
 └─────────┘
     │  checked AST
     ▼
 ┌──────────┐
 │ Compiler │   constant folding, variable indexing, jump patching
 └──────────┘
     │  program { consts, varTable, instrs }  (compiler output)
     │  program { consts, varTable, opcodes, operands }  (decoded)
     ▼
 ┌───────────┐
 │ Bytecode  │   binary encode/decode, Base64 transport
 └───────────┘
     │  Uint8Array
     ▼
 ┌────┐
 │ VM │   while/switch dispatch, stack machine
 └────┘
     │
     ▼
  Result
```

Each stage is a pure transformation with no shared mutable state. The compiled `Uint8Array` is the serialisable, cacheable artifact — it can be stored in a database or `localStorage` and loaded without re-parsing.

---

## Components

### Lexer (`src/lexer.js`)

The lexer converts the source string to a flat array of tokens in a single pass. Each token is a plain object `{ type, value, line, col }`.

**What it handles:**

- All CEL literal forms: integers (decimal and `0x` hex), unsigned integers (`42u`), floats, booleans, null
- String variants: single-quoted, double-quoted, triple-quoted (multiline), raw (`r"..."`), and byte literals (`b"..."`)
- Full escape sequence decoding: `\n \r \t \\ \" \' \? \` \xHH \XHH \uHHHH \UHHHHHHHH` and octal `\NNN`; raw literals (`r'…'`, `rb'…'`, `br'…'`) keep their backslashes
- All CEL operators including multi-character ones (`==`, `!=`, `<=`, `>=`, `&&`, `||`, `.?`)
- Field names in backticks (`` `content-type` ``), a `QUOTED_IDENT` the parser takes only after `.` or `.?`
- A `.` after digits begins a fraction only before a digit, so `1.size()` and `2.?b` select from an int
- Line/column tracking for error messages

The lexer is intentionally simple: one pass, a character at a time, looking a few characters ahead for triple quotes and prefixes such as `rb"`, with small character-class tests. No parser generator output.

---

### Parser (`src/parser.js`)

A recursive-descent parser that converts the token stream to an AST made of plain JavaScript objects (no class instances). Each node has a `type` field and type-specific properties.

**Operator precedence** (low to high):

| Level | Operators |
|-------|-----------|
| Ternary | `? :` |
| Logical OR | `\|\|` |
| Logical AND | `&&` |
| Relational | `< <= > >= == != in`, one left-associative level as in cel-spec |
| Additive | `+ -` |
| Multiplicative | `* / %` |
| Unary | `- !` |
| Member / Index | `.` `.?` `[]` `[?]` |
| Primary | literals, identifiers, `(expr)`, `[list]`, `{map}` |

**Node types produced:** `IntLit`, `UintLit`, `FloatLit`, `StringLit`, `BoolLit`, `NullLit`, `BytesLit`, `Ident`, `Unary`, `Binary`, `Ternary`, `Select`, `OptSelect`, `Index`, `OptIndex`, `List`, `Map`, `OptElement`, `Call`, `RCall` (receiver call). The checker adds `Comprehension`, `HasMacro`, `TypeLit` and the nodes of a macro's accumulator.

Reserved words (`if`, `else`, `for`, `var`, `package`, `as`, `import`) are rejected as identifiers but allowed as map keys.

---

### Types and the library (`src/types.js`, `src/library.js`)

A type is a frozen plain object with a `kind`: the primitives (`int`, `uint`, `double`, `decimal`, `bool`, `string`, `bytes`, `null_type`, `timestamp`, `duration`, `type`, `dyn`) and the composites `list` (`elem`), `map` (`key`, `value`), `optional` (`of`), `object` (`name`, a type registered on the environment) and `param` (`name`, a type parameter of a signature). `parseType` reads the strings users write (`list<Order>`, `map<string, double>`); `parseSignature` reads `[receiver.]name(params): result`, where what stands before the last dot is a receiver only if it parses as a type.

`isAssignable(to, from, bindings)` is the one relation the checker needs. `dyn` fits anything either way; `null_type` fits an object, an optional or `dyn`; composites compare part by part; a type parameter binds on first use, and each later argument widens it to the least type both fit (`widen`), part by part, so `(A, A)` takes `null_type, Order` as `Order` and `list<int>, list<dyn>` as `list<dyn>`, where they fit one another at all. `substitute` replaces bound parameters in a result, unbound ones by `dyn`. `join` gives the element type of a list or map literal: the common type, or `dyn`.

`library.js` declares every overload the VM implements as a signature string: operators under internal names (`_+_`, `_[_]`, `@in`, `_?_:_`), functions, methods and qualified functions (`math.abs`) under the names expressions call them by. Cross-type numeric comparisons and `in` are listed explicitly; arithmetic is not, so `double * int` has no overload. `math.greatest` and `math.least` take any number of arguments and are special-cased. `LIBRARY_NAMES` lists what an environment's `library` option may include or exclude.

---

### Checker (`src/checker.js`)

The checker walks the AST once, and for every node returns the rewritten node and its type. It does four jobs.

**Security validation** blocks the field names `__proto__`, `constructor` and `prototype`, and reserved words as identifiers.

**Macro expansion** desugars high-level CEL constructs into `Comprehension` nodes that the compiler knows how to emit:

| Macro | Expands to |
|-------|-----------|
| `list.exists(x, pred)` | comprehension that short-circuits on first `true` |
| `list.all(x, pred)` | comprehension that short-circuits on first `false` |
| `list.filter(x, pred)` | comprehension that builds a filtered list |
| `list.map(x, f)`, `list.map(x, pred, f)` | comprehension that builds a transformed list, of the elements `pred` holds for |
| `list.exists_one(x, pred)` | comprehension that counts truthy predicates |
| `cel.bind(x, val, body)` | comprehension over an empty list whose accumulator is `x`, initialised to `val`, with `body` as its result (as cel-go does) |
| `list.reduce(acc, x, init, step)` | comprehension whose accumulator is `acc`, initialised to `init`, with `step` as its step and `acc` as its result: the fold a comprehension is, its accumulator named; `step` is typed with `acc` of `init`'s type and must be assignable to it |
| `has(obj.field)` | field-existence check (no error on missing) |

A macro's accumulator is named `@result`, which no identifier can spell, so no expression reads it, but for `reduce`'s, which the expression names. The estimate gives `reduce`'s accumulator, and its result, a path of its own (`the accumulator s of reduce at 1:8`) that no size names, and reads its step (`readsWhole`): a read of the accumulator that is not down to a value of a fixed size (a number, a bool, a decimal, a timestamp, a duration), following a selection or an index into it to where it ends, may have grown with each pass and makes the estimate unbounded. `reduce` is a macro only with four arguments, as cel-go matches a macro by its name and the number of its arguments, so a custom function or method named `reduce` of another number is called as it was; and the type of a step of `dyn` widens its result's. The parts of a macro are type-checked before the expansion is built from them: the predicate with the loop variable bound to the element type of the range (the key type of a map), the result typed from the macro (`list<T>` for `map`, `bool` for `all`).

**Name resolution.** `math.abs(x)`, `strings.quote(s)`, `optional.of(v)` and a custom `fin.clamp(...)` parse as method calls on an identifier; when that identifier is not a bound value and the qualified name is a function, the checker rewrites the node to a call of the qualified name. A type name (`int`, `list`…, or a qualified `google.protobuf.Timestamp`) not bound as a variable becomes a `TypeLit`, compiled to the string `type()` gives a value of that type; `type()` of an expression the checker types `type` is marked `ofType` and compiled to the builtin `TYPE_OF_TYPE`, which gives `type`, as the VM cannot tell a type from a string. A selection `a.b.c` whose root no loop binds resolves, where a variable has a dotted name, to the longest of `a.b.c` and `a.b` declared: the checker replaces that part of the selection with an `Ident` of the name, which the compiler indexes as any variable. In permissive mode (no declared variables) the checker cannot know whether such a name is a variable of the activation, so it marks the identifier `orType` and the compiler emits `LOAD_VAR_OR_TYPE`, which reads the variable where it is bound and the type name otherwise. A type written `T?` carries `nullable` (`nullable()` in `src/types.js`), which `isNullable` reads, so null is assignable to it, and `ADAPT` of one takes a null as it is (the compiler adapts it by its name, `decimal?`, rather than its kind). `has(o.f)` and `o.?f` of a field of an object type are marked `unsetNull`: the compiler follows `OPT_SELECT` with the builtin `OPT_UNSET_NULL`, which makes an optional of null none, and compiles such a `has()` as `OPT_SELECT`, `OPT_UNSET_NULL`, `OPT_HAS_VALUE`, so a field the host gave as `null` is unset as one it left out; a plain read of a field is compiled as before. An enum (`registerEnum`) is a `string` type with an `enum` tag (`enumType` in `src/types.js`), which `toConfig` puts where a declaration names it (`resolveEnums`), so every string overload takes it; `equals` tells two enums apart, and `widen` and `join` make an enum beside another string a plain string. The checker holds a string literal to an enum's values where it meets one with `==`, `!=`, `in` or a custom function's parameter (`enumLiteral`), and turns `Status.SHIPPED` into the literal `"SHIPPED"`. A call that resolves to a custom overload carries its `overloadId`, and so does a unary or binary operator that resolves to one `registerOperator` added (`customOperator`): only where no operand is or holds dyn, as a value of an object type carries no type at runtime to choose by, so the compiler emits the same `CALL` for it as for a custom function. An environment refuses an operator overload a built-in one takes the operands of, so no built-in expression changes meaning.

**Type inference.** Literals have their types; a variable has its declared type (`dyn` in permissive mode); a loop variable has the element type of its range; a field of an object type has its declared type, and a field it has not is a `CheckError`. Operators, calls and methods are resolved against overloads with `isAssignable`: custom overloads first, then the library's. Where several built-in overloads take the arguments (arguments of `dyn`), their results are joined; where several custom ones of different ids do, the call is ambiguous and refused.

Without an environment (the standalone `compile()`), the checker still expands macros and resolves names, but a type error yields `dyn` instead of throwing, so ill-typed expressions are left to evaluation as before. With an environment, it throws `CheckError` with the line and column of the node.

**Values of the host.** A node that reads a value the host gives (a declared variable, a field, a map's value, the result of a custom function) of a type the host may give in a form of its own (a decimal, a timestamp, a duration, or a list or optional of them) is marked `adapt` with that type, which the compiler turns into `ADAPT` (see the VM).

**homogeneousAggregateLiterals.** With the environment's option of that name, as cel-go's, a list or map literal whose elements, keys or values do not fit one another (`widen` finds no type both fit) is refused; `dyn` and an empty literal fit any.

After the checker, the AST contains no macro nodes — only primitives the compiler can handle directly.

---

### Compiler (`src/compiler.js`)

The compiler converts the checked AST to a program structure:

```js
// Compiler output (fed to encode()):
{
  consts:   [{ tag, value }, ...],   // constant pool
  varTable: ['age', 'name', ...],    // external variable names, sorted
  instrs:   [{ op, operands }, ...], // instruction stream (plain objects)
  debugInfo: [...]                   // optional line/col per instruction
}

// Decoded program (output of decode(), fed to VM):
{
  consts:         [value, value, ...], // constant pool (tagless: raw values)
  constUintFlags: Uint8Array,          // 1 = slot i holds a uint64 value, 0 otherwise
  hasUintConsts:  boolean,             // whether any slot of constUintFlags is 1
  varTable:       ['age', 'name', ...],// external variable names (same)
  localCount:     number,              // comprehension slots the instructions use
  maxStack:       number,              // the deepest the stack goes, found by verifyStack
  opcodes:        Uint8Array,          // flat opcode array
  operands:       Int32Array,          // flat operand array (1 slot per instruction)
  debugInfo:      [...],               // optional line/col per instruction
  cost:           number,              // what its last evaluation spent, for a Budget
  patterns, times, doubles: null       // what it reads once from its constants, made on first use
}
```

The compiler internally uses `{op, operands}` objects for ergonomic emit/patch, but `decode()` produces parallel typed arrays. CALL's two operands (builtinId u16 + argc u8) are bit-packed into a single Int32: `(builtinId << 16) | argc`.

**Tagless const pool.** The wire format still carries a type-tag byte per constant, but `decode()` drops the `{tag, value}` wrapper and produces a raw values array. The only piece of runtime type information the VM needs is *is this a uint64?* — that bit is lifted into a parallel `Uint8Array`. `PUSH_CONST` becomes two indexed reads (`stack[++sp] = consts[operand]; uintFlags[sp] = constUintFlags[operand]`) with no property access, no tag compare, no branch. Field-name reads (`SELECT`, `HAS_FIELD`, `OPT_SELECT`) read directly from the tagless array. The binary format is unchanged.

**Variable pre-resolution.** Before compiling, the compiler walks the entire AST and collects all external variable names (excluding comprehension-bound names). It sorts them alphabetically and assigns each an integer index. At compile time every `LOAD_VAR` instruction carries that index. At runtime, variable access is `vars[i]` — a single array lookup with no string comparison.

**Constant folding.** When both operands of an arithmetic or comparison node are literals, or fold to one, the compiler evaluates the result at compile time and emits a single `PUSH_CONST` instruction (`litValue`, which keeps what each node folded to, as each operator above it asks again). `1 + 2 * 3` becomes `PUSH_CONST 7`, `x * (60 * 60 * 24)` multiplies by `86400`, `5u + 3u` becomes `PUSH_CONST 8u`, and `!true` becomes `PUSH_CONST false`. An operation that would fail (an overflow, `-9223372036854775808 % -1` among them, or a division by zero) is left to the evaluation, which reports it. Constants are deduplicated in the pool. Strings fold for `==` and `!=` only: their order is by code point, which the VM's comparison has and JavaScript's `<` has not. A test folds random trees of literals and holds each to the value the VM gives the same tree of `dyn()` literals, which do not fold. cel-vm folded one level, and emitted `ADD_INT`, `ADD_DOUBLE` and `MUL_DOUBLE`, which skip the checks of a value's kind, where both operands were literals or folded: as those now fold whole, the opcodes are gone.

**Short-circuit jumps.** `a && b` compiles to: push `a`, `JUMP_IF_FALSE_K` (which keeps it) to the exit, push `b`, `LOGICAL_AND`. If `a` is false the right side is never evaluated. `||` uses `JUMP_IF_TRUE_K` and `LOGICAL_OR` symmetrically.

**Ternary and comprehension jumps** use a two-pass technique: emit a placeholder jump instruction, compile the body, then patch the jump offset once the target address is known. A ternary tests its condition with `JUMP_IF_TRUE_K` and then `JUMP_IF_FALSE_K`, each keeping it, and jumps to the end with it where it is neither: an erroneous condition is the result rather than a branch taken.

**uint arithmetic.** Where the checker resolves `+ - * / %` to the uint overload it marks the node, and the compiler emits `ADD_UINT`…`MOD_UINT`, which check the uint range whatever flags the operands carry; the argument of `type()` and the uint result of a `math.bit*` function or of `math.sum` are marked by `AS_UINT`, which wraps the value to 64 bits and flags it, and `dyn()` of a uint compiles to `uint()`, which flags it and refuses a value out of uint's range. These opcodes send a program to the uint-aware loop.

**Comprehension emission** follows a fixed loop shape. The range and the initial accumulator are compiled in the enclosing scope; the loop variable, a second variable and the accumulator live in local slots of their own from `3·depth` (the variable, then the accumulator; or the variable, the second and the accumulator), so a loop nested in another never reads its variables (cel-vm kept both in one pair of VM registers, which nested loops overwrote).

```
  <range>
  ITER_INIT       →end      a range that is no list or map is the result
  <accuInit>
  STORE_LOCAL     accu
loop:
  ITER_NEXT       →done iter   stores the next element in iter
  <loop condition>
  JUMP_IF_FALSE_K →exit
  POP
  <loop step>
  LOOP_STORE      →loop accu   stores the step, jumps back
exit:
  POP
done:
  ITER_POP
  <result expression>
end:
```

A pass runs as few instructions as the macros allow. A condition `true` (`filter`, `map`, `existsOne`, `transformList`, `transformMap`) is left out with its jump, and `!x` compiles as `x` and `JUMP_IF_TRUE_K`. `all` and `exists`, a condition `@result` or `!@result` with a step `@result && p` or `@result || p` from a start the condition passes, test the step's value instead: `p`, then `LOOP_AND` (`LOOP_OR`), which combines it with the accumulator as `&&` (`||`) does, stores it and jumps back unless it is false (true), so a decided loop falls through to `done`; the step no longer short-circuits, as the accumulator it reads never decides it. A step `c ? x : @result`, as `filter` has, is `c`, `LOOP_IF`, then `x`: `LOOP_IF` jumps back unless `c` is true, without storing the accumulator again, or stores `c` as the accumulator where it is an error (or no bool, an error of its own).

`ITER_NEXT` stores the element in the variable's slot rather than pushing it, and the instruction that ends a pass carries the accumulator's slot with its jump back (an operand of four bytes, the jump and the slot), so a pass of `l.exists(v, v > 3)` is five instructions (`ITER_NEXT`, `LOAD_LOCAL`, `PUSH_CONST`, `GT`, `LOOP_OR`) where it was ten, and costs half as much. It ran a third faster under Bun and Node, `l.map(v, v * 2)` a fifth. A loop over an empty list literal, which `cel.bind` is (and so `optMap` and `optFlatMap`), runs no pass and compiles to `<accuInit>`, `STORE_LOCAL accu` and its result.

`filter` and `map` build their list in place. Their accumulator starts as `ACCUM_LIST`, an `Accum` (a class only that instruction makes), each element is added by `LOOP_APPEND`, which appends to the accumulator in its slot, is charged one unit and jumps back, and the result expression ends in `ACCUM_DONE`, which takes the list out. `@result + [x]`, as cel-vm wrote it, copied the list each pass: quadratic in time and, once values built were charged, in cost. As no data is an `Accum`, no program appends to a list of the activation.

A two-variable comprehension starts with `ITER_INIT2`, and its `ITER_NEXT2` stores the index (a list's, counted) or key in the variable's slot and the element or value in the next; a map's value the checker marks `adaptValue` is loaded, adapted and stored again. One `Iter` serves both: it holds a map's keys and values listed once, charged as they are listed. `transformMap` builds its map as `filter` and `map` build their list, with `ACCUM_MAP` and `INSERT`, which refuses a key given twice.

`sortBy(x, key)` binds its list once to `@sortBy` and calls the internal `@sortByKeys` with it and the list of its keys, which `map` makes; `@sortByKeys` orders the elements by their keys, keeping equal keys in order. A name that starts with `@` is no identifier, so no expression can call it.

`o.orValue(d)` and `o.or(p)` compile as a binding of `o` and a conditional, `o.hasValue() ? o.value() : d` (`? o : p`), so the alternative is evaluated only where `o` has none, as cel-go's are; `OPT_OR_VALUE`, which evaluated both, is kept for bytecode written before. `optMap` and `optFlatMap` expand as cel-go's do, `t.hasValue() ? optional.of(cel.bind(x, t.value(), e)) : optional.none()`, but bind `t` once to `@optional` first: cel-go repeats `t`, which doubles a chain of them with each link.

The compiler maps built-in method names (`startsWith`, `contains`, `int`, …) to integer BUILTIN IDs so the VM dispatches on a number, not a string.

**Opcode set** is 62 opcodes; the numbers of `POW` (14) and `XOR` (23), which cel-vm's `**` and `^` compiled to, of `JUMP_IF_FALSE` (5) and `JUMP_IF_TRUE` (6), which nothing compiled to, of `OPT_CHAIN` (41), which nothing compiled to since 2.0, of `ADD_DOUBLE` (47), `MUL_DOUBLE` (48) and `ADD_INT` (49), which folding left nothing to, and of `APPEND` (59), which `LOOP_APPEND` replaced, are left unused, and decoding refuses them:

| Category | Opcodes |
|----------|---------|
| Stack | `PUSH_CONST`, `LOAD_VAR`, `LOAD_VAR_OR_TYPE`, `POP`, `RETURN` |
| Jumps | `JUMP`, `JUMP_IF_FALSE_K`, `JUMP_IF_TRUE_K` |
| Arithmetic | `ADD`, `SUB`, `MUL`, `DIV`, `MOD`, `NEG` |
| Comparison | `EQ`, `NEQ`, `LT`, `LE`, `GT`, `GE` |
| Logic | `NOT`, `LOGICAL_AND`, `LOGICAL_OR` |
| Collections | `BUILD_LIST`, `BUILD_MAP`, `INDEX`, `IN` |
| Field access | `SELECT`, `HAS_FIELD`, `OPT_SELECT` |
| Functions | `CALL`, `SIZE` |
| Iteration | `ITER_INIT`, `ITER_NEXT`, `ITER_INIT2`, `ITER_NEXT2`, `ITER_POP`, `LOAD_LOCAL`, `STORE_LOCAL`, `ACCUM_LIST`, `ACCUM_MAP`, `INSERT`, `ACCUM_DONE` |
| End of a pass | `LOOP_AND`, `LOOP_OR`, `LOOP_IF`, `LOOP_STORE`, `LOOP_APPEND` |
| Optionals | `OPT_NONE`, `OPT_OF`, `OPT_OR_VALUE`, `OPT_CHAIN`, `OPT_INDEX`, `OPT_HAS_VALUE`, `OPT_OF_NON_ZERO`, `OPT_ELEMENT` |
| uint arithmetic | `ADD_UINT`, `SUB_UINT`, `MUL_UINT`, `DIV_UINT`, `MOD_UINT`, `AS_UINT` |
| Values of the host | `ADAPT` |

`LOGICAL_AND` and `LOGICAL_OR` implement CEL's commutative error semantics: `error && false = false`, `error || true = true`. A right side that is no bool becomes an error before they combine, so neither returns a value of another kind. They combine two values on the stack with proper error propagation, replacing the earlier `JUMP → POP` pattern that discarded left-side errors. `LOOP_AND` and `LOOP_OR` combine the accumulator with the step's value as they do.

---

### Bytecode (`src/bytecode.js`)

Turns the program object into a portable binary `Uint8Array` and back.

**Binary layout:**

```
[Magic: 0x4345 (2B)] [Version: 3 (1B)] [Flags (1B)]
[Const pool: count (u16), then entries]
[Var table: count (u16), then length-prefixed UTF-8 strings]
[Instructions: count (u32), then opcode (1B) + 0, 2, 3 or 4 bytes of operands]
[Debug info: count (u32), entries] ← only if flag bit 0 is set
[Adler-32 checksum (4B)]
```

Each const pool entry starts with a type tag:

| Tag | Type | Payload |
|-----|------|---------|
| 0 | null | — |
| 1 | bool | 1 byte |
| 2 | int64 | 8 bytes big-endian |
| 3 | uint64 | 8 bytes big-endian |
| 4 | double | 8 bytes IEEE-754 |
| 5 | string | u32 length + UTF-8 bytes |
| 6 | bytes | u32 length + raw bytes |

The Adler-32 checksum covers all preceding bytes. Decoding verifies magic, version, and checksum before reconstructing the program object, then checks every operand against what it refers to: an opcode it knows, a constant or variable within its pool, a field name that is a string constant, a jump that lands inside the program. It walks every path of the program for its stack depth (`verifyStack`): the stack never runs below where it starts, paths meet at one depth, and every path ends in `RETURN`, so a program reads no slot an earlier evaluation left. It counts the local slots the program uses, so the VM can size them, and refuses a jump back that is no `JUMP` or end of a pass (`LOOP_…`), lands on anything but an `ITER_NEXT`, or comes from outside the body that `ITER_NEXT` exits over (so along any cycle the passes charged cover the instructions run): the only loop the compiler makes returns to one, and each pass advances its iterator, so no decodable program loops for ever without passing a cost check. A body shorter than its counts is a `BytecodeError`, not a `RangeError`. Version 3 (an `ITER_NEXT` that stores in a slot, the ends of a pass) does not read version 2 bytecode, nor version 2 (local slots, `LOAD_VAR_OR_TYPE`, the jump of `ITER_INIT`) version 1.

**Linking.** `env.program()`, `env.run()` and `env.check()` need no bytes: `link()` makes the program `decode()` would make of them from the compiler's output, and both go through `assemble()`, which checks every operand, measures the stack and counts the locals, so a program the VM runs is held to the same checks however it was made. Writing bytes and reading them back took half a compile. `build()` writes the bytes when `compile()` first asks for them, and `compile()` keeps the program for `evaluate()` of those bytes. A test holds `link(c)` equal to `decode(encode(c))`.

**Base64 transport:** `toBase64` / `fromBase64` convert between `Uint8Array` and a Base64 string suitable for JSON, databases, or `localStorage`. Encoding is done in chunks to avoid stack overflow on large programs.

---

### VM (`src/vm.js`)

The VM is a **plain function** (not a class) containing a single `while (pc < len) { switch (opcode) { … } }` dispatch loop. This is deliberate: V8 can JIT-compile a monomorphic loop more aggressively than it can a polymorphic method dispatch.

**Keep the loops small.** Under Bun, JavaScriptCore optimises a dispatch loop markedly worse once it grows: a few error checks added to the optional cases slowed every evaluation by half (`1 + 2 * 3` from 37 to 54 ns) though none of them ran. The work of instructions that are rare or carry long error paths (the optionals, `LOGICAL_AND`/`LOGICAL_OR`, `NOT`, `BUILD_MAP`, `ITER_INIT`, and the charging around `EQ`, `NEQ` and `IN`) lives in small functions the loops call (`optOf`, `logicalAnd`, `buildMap`, `iterOver`, `eqCharged`, …), which the JIT inlines where they are hot, and instructions that differ in a detail share a case (`ITER_NEXT` and `ITER_NEXT2`, `ACCUM_LIST` and `ACCUM_MAP`, `LOOP_AND` and `LOOP_OR`). Four cases more in the uint loop cost `5u + 3u` a third of its speed until they were merged. `CALL` is the exception: through a helper, JavaScriptCore inlined `callBuiltin` into the loop, and every evaluation after the first call ran several times slower, loops most of all. Measure a sequence of expression kinds, as `bun run bench` does, not one alone. Measure a change to either loop with `bun run bench`, not only under Node.

What every instruction does weighs most. A check after each, which read `__celError` of whatever was on top of the stack, took 40% of a loop's pass: JavaScriptCore cannot cache one property read across the iterators, accumulators and lists that come there. An error now takes its instruction from `errAt.pc`, which the loops set as each instruction begins (through a constant of their own: JavaScriptCore writes a property of an object a tenth of a pass faster than a variable of the module), when `celError` makes it. The loops switch on integer literals, each named in a comment (`case 9 /* ADD */:`), which a test holds to `OP`: JavaScriptCore compiles a switch to a jump table only where every label is a literal, and otherwise compares the opcode with each label in turn, so each case added slowed every instruction after it (adding the ends of a pass made `1 + 2 * 3` half again as slow until the labels were literals); V8 makes a jump table of literals or of constants of the module, but compared each `case OP.X` in turn, and took a loop's pass half again as long. `callBuiltin` keeps `case BUILTIN.X`: with literals there, a built-in far down its switch ran up to a fifth faster, but `contains`, its first case, a third slower under Bun. A watermark of the stack pointer, kept for `evaluate()` to clear the stack up to, took another tenth; it clears up to `program.maxStack`, which the verifier measures as it decodes.

**Stack machine.** A pre-allocated JavaScript `Array` acts as the operand stack. The stack pointer `sp` is an integer — values are accessed as `stack[sp]`, `stack[sp-1]`, etc.

**Value representation** uses native JavaScript types with no boxing:

| CEL type | JS representation |
|----------|------------------|
| null | `null` |
| bool | `boolean` |
| int / uint | `BigInt` |
| double | `number` |
| string | `string` |
| bytes | `Uint8Array` |
| list | `Array` |
| map | `Map`, or any other object of the activation (a struct) |
| decimal | `Decimal` (`src/decimal.js`): `coef × 10^exp`, a coefficient without trailing zeros, and `digits`, how many it has; the coefficient is `n`, a number, where it has 15 digits or fewer (or is under 2^53 as `make` keeps it), its `BigInt` (`coef`) made when first asked for, and a `BigInt` where it is larger |
| timestamp | `{ __celTimestamp: true, ms, ns }`: whole milliseconds since the epoch, and the nanoseconds past them |
| duration | `{ __celDuration: true, ms, ns }`: whole milliseconds, floored, and the nanoseconds past them |
| optional | `Optional` (`value`, and `__celOptional: true`, the shape the host is given): a class of the VM's own, so data shaped as one is a map |
| error | `ErrorValue` (`message`): a class of the VM's own, so data shaped as one is a map |

**Error propagation** is value-based, not exception-based. Operations that receive an error value propagate it as their result. Only `evaluate()` throws, once the loop has returned a final value that is an error. This keeps the hot path free of `try/catch` overhead. An unbound variable (`undefined` in the activation) loads as an error value, so `x || true` is still `true`.

**Structs.** An object of the activation that is no list, `Map`, bytes, decimal, timestamp, duration, optional or error is a struct: a map keyed by its own properties. `SELECT`, `HAS_FIELD`, `INDEX`, `IN`, `SIZE`, iteration and equality read it through `Object.hasOwn`, so nothing of its prototype is reachable. A `Map` is read through its own `has` and `get` (a key of another numeric type equal to one of its keys is found by that other spelling, see Map keys), so a subclass may give keys it does not hold a value.

**Locals.** `evaluate()` allocates an array of `program.localCount` slots for comprehension variables; `LOAD_LOCAL` and `STORE_LOCAL` read and write them.

**Optional elements.** `[?x]` and `{?k: x}` compile `x` then `OPT_ELEMENT`, which wraps its optional in an `OptElem`, an instance of a class no data can construct; `BUILD_LIST` and `BUILD_MAP` unwrap those and drop the empty ones, and leave any other optional they hold as it is.

**Optional chaining.** `SELECT` and `INDEX` of an optional select and index as `OPT_SELECT` and `OPT_INDEX` do: none stays none, and a missing field or key of a map or object is none. Selecting from an optional that holds a scalar is an error, as cel-spec's tests have it. `HAS_FIELD` of an optional is `false` for none and looks into its value otherwise.

**Map keys.** A lookup tries the key, then its one other numeric spelling (an integral double as a BigInt, a BigInt as an exact double), so a lookup and a map literal's duplicate check take one step whatever the map's size.

**uint flags.** In the uint-aware loop every instruction that leaves a value of its own clears its slot's flag as it breaks, and `CALL` sets it for a `uint()` result; a program with a `uint()` call takes that loop. `type()` of a flagged value is `uint`.

**Cost.** `evaluate()` takes a `maxCost` (`Infinity` unless an environment sets one). The dispatch loop keeps a local `cost`: `ITER_NEXT` adds one more than the length of the loop's body for each pass (its jump, the distance to the loop's exit, is that length), and the instructions that build or read a value whole add its size (`sizeOf`: the length of a string, list or bytes, the size of a map or object) — `ADD` its operands, `CALL` its arguments and its result, `IN` the container, `EQ`, `NEQ` and the orderings their left operand, `INDEX` with a string key the container and the key, `SIZE` a string or object, `ITER_INIT` a map's keys (and values, for two variables), `LOOP_APPEND` and `INSERT` one, `ADAPT` what it converts. Code that does not loop runs once, so straight-line instructions are not counted and the loop header stays as it was. Exceeding the limit throws `EvaluationError` at once rather than as an error value, which `||` could otherwise absorb. What an evaluation spent reaches a `Budget` through `evaluateMetered()`, a wrapper of `evaluate()` so an evaluation nobody meters pays nothing for it: the dispatch loop leaves its `cost` on the program as it returns (a property store, which measured free where a module variable cost a nanosecond), a cost-limit error carries its limit (`cost`), and `callCustom` leaves what was spent before a custom function that threw (`hostErrorCost`).

Work that grows inside one instruction is charged as it goes. Before `EQ`, `NEQ`, `IN`, `ADAPT` and every `CALL`, the loop sets a module-level `budget` to what is left; `celEq` charges every element and entry it compares, however deep, and `join`, `replace` and `format` charge their result before they build it, throwing once `budget` is spent; the loop then adds what was `spent`. Neither re-enters the VM, so one global serves, and `evaluate()` resets it in its `finally`.

**Analysis.** `src/analyze.js` walks a checked AST, giving each node the path of the value it gives where that is one into a variable: an `Ident` its name (a loop variable its range's path with `[]`, a `cel.bind` accumulator the bound value's), a selection or an index its object's path with the step, anything else none. A node that navigates (a selection, an index, a loop's range, a binding) passes its object's path on; any other reads the paths of its parts whole. A loop, `size()` of a list or map and `in` add their list or map to `elements` rather than reading it whole, so a loop over `orders` reading `o.qty` reads `orders[].qty` and not every field of every order; `size()` of anything else reads it whole, which is why `analyze()` checks with each node carrying its type (`ctype`).

**Regular expressions.** `matches` runs `src/regex.js`: a parser of RE2's syntax (classes, POSIX and Unicode ones, flags that hold to the end of their group, `\Q…\E`, named groups, repeats to 1,000) that refuses what RE2 refuses (backreferences, lookaround, possessive and atomic forms, groups nested past 1,000, and, as RE2's `RepetitionWalker` does, repeats whose nested counts multiply past 1,000), a compiler to a program of `CHAR`, `CLASS`, `ANY`, `SPLIT`, `JMP`, `ASSERT` and `MATCH`, and a Pike VM that runs every thread at once over the string's code points, a thread starting at each, so a match is found in time linear in the string times the program, whatever the pattern.

For cel-go's regex extension the program is compiled with captures: each group, numbered as it opens, saves its bounds as it is entered and left (`SAVE`), and `search()` runs the threads in the order their branches are tried, keeping a list in priority order, cutting the threads after one that matches, and starting no thread once a match is found, so it finds the match Go's regexp finds (leftmost-first, a lazy repeat the shortest). The program is built as Go's compiler builds it, which decides which match is preferred: `x{n,}` as n − 1 copies and `x+`, `x*` of an `x` that may match nothing as `(x+)?` (golang.org/issue/46123), and `x{n,m}` with its optional copies nested. `searchAll()` repeats the search from where the last match ended, as Go's `All` functions do, an empty match taking a code point more and none empty where the last ended. A thread's bounds are copied at each `SAVE`, which is charged the copy. While it was written it agreed with cel-go 0.33's regex extension on 36,000 random cases. `matches` compiles no `SAVE` and runs no priorities.

Each node is sized as the parser builds it, as the instructions it compiles to, so a pattern past 10,000 instructions is refused before any of it is generated, and a repeat of what compiles to nothing (`(?:){1000}`) generates nothing. A call charges its program's length, whether the program was compiled or cached, and each step the threads it runs and the instructions it visits finding the next (the epsilon closure), so `charge` bounds the work exactly: at most the program, and twice the program a code point.

Case folding follows Unicode's simple folding, as RE2's does: a literal under `(?i)` is the set of code points upper- and lower-casing reach from it, with the few they never reach (the Kelvin sign for `k`, `ſ` for `s`) found from a table, and the dotless `ı` folding to nothing. A class of ASCII folds the same way; a class that folds beyond ASCII, or holds a Unicode class, is tested by a JavaScript `RegExp` of the class alone, with the `v` flag (and `i`), whose `\P{…}` and negated classes fold before they negate, as RE2's do. A negated class within a class is folded and complemented here, not nested in the `RegExp`: JavaScriptCore takes milliseconds over a nested class, and over a range written before a `\p{…}`, so the Unicode classes go first. A Unicode class takes the names RE2 does: a general category (`Lu`) or a script by its long name (`Greek`), which JavaScript writes `Script=Greek`; Go's regexp takes more since 1.25 (`\p{Letter}`, names in any case), RE2 does not.

A pattern the expression writes is compiled on its first call and kept on the decoded program (`program.patterns`, keyed by the program's string constants), as cel-go compiles a constant pattern as it plans a program; `evaluate()` keeps the program it runs in a module-level `evaluating` for the builtin to find. A `timestamp()` or `duration()` of a string constant is read once and kept alike (`program.times`), each call given a copy of its own and an error never kept, as cel-go folds a call of constants as it plans a program (a clock against a timestamp literal 481 → 151 ns); and a number literal a decimal meets is read as a decimal once (`program.doubles`), as it is the same each evaluation. `literalError`, which the checker calls to try a literal, runs outside any program, so it keeps nothing. A pattern the expression computes is compiled on each call, which its charge covers: no pattern is kept beyond the program that wrote it. The case lives in a helper of its own, `stringMatches`: grown within `callBuiltin`, it slowed every other builtin by a fifth. A test holds the engine to JavaScript's `RegExp` on random patterns of the syntax both share, and to Go's regexp on a table of where JavaScript parts from RE2; while it was written it agreed with Go's regexp on 100,000 random patterns, malformed ones among them, and on `(?i)` of every code point with a case.

**Estimating the cost.** `estimateCost` checks the expression with each node carrying its type (`ctype`, which the checker sets only when asked) and compiles it with `loopBodies`, which the compiler fills with each loop's node and the instructions of its body, the jump of its `ITER_NEXT`. `estimate()` in `src/analyze.js` then walks the tree as `analyze()` does, following paths: a loop costs `(n + 1) × (1 + body)` for its passes and the one that ends it, its accumulation and a map's listing, n the size given for its range; a value read whole costs its size, a list or map of no given size making the estimate unbounded and a string of none `stringSize`; a built-in costs what the VM charges as it works (`lists.range` twice its length, `sort` n·log n, `distinct` n², a set operation the product of its lists', `matches` its program and twice its program a code point). A string a built-in makes has the size its arguments give it (`lowerAscii` and `trim` its receiver's, `replace` what an empty string sought between every code point makes, `strings.quote` four a character), a list a loop builds holds what its step appends as large as that value is, `dyn()` keeps its argument's type and size, and a type value is as long as the longest type name. A value declared `dyn` is a list or map of the size given for its path, each element or entry as large as the size given for `path[]` (a string of `stringSize` without one), and unbounded without a size, as it may be any of them. A list with no path to its elements still has them sized: those of a list a loop built as the value its step appended, those of a literal as its largest, those of `sort`, `reverse`, `slice` or `distinct` as their receiver's; a loop over a map's keys reads none of its values. A value of an enum of no given size is as long as its longest value. The estimate also tells where its cost lies, which `validate()` places its `too_costly` issue at: past the limit, the smallest part whose cost alone passes it, found from the whole expression down by the cost the walk recorded of each node (a loop, as its passes are its own, or a call); where the cost is unbounded, the innermost loop whose walk first met a list of no size, and that list as the subject. A list of the host read as a list of decimals, timestamps or durations counts the strings it may hold. A timestamp getter in a named zone counts 256 a call and the 4,096 of the zone's formatter: once for each zone the expression writes, as the VM keeps 64 formatters (each call where it writes more, or computes the zone). Over data within the sizes given it is no less than an evaluation spends, which the tests and the fuzzer hold it to.

**Fuzzing.** `test/fuzz.test.js` makes random expressions of a typed shop environment (loops, decimals, enums, nullable fields, `matches` with patterns that would make a backtracking engine run away) and holds each to what the library promises: it checks or is refused with an error of the library's own and a code; it evaluates to a value or an `EvaluationError`; its time follows its cost; the estimate of its cost is no less than what it spends over data within the sizes given; changing every value `analyze()` leaves out of its paths, and adding an element to each list it reads nothing of, leaves its outcome; and `validate()` and an environment made of `toJSON()` agree with `check()`. `bun test` runs 10,000 of them; `bun run fuzz` 100,000, and `CEL_FUZZ_SEED` others. It found the regular-expression and deep-value charges the estimate first missed, and `size()` of a string listed among `elements` and not `paths`.

**Validation.** `env.validate()` runs the checker with a list it gathers issues in (`report`): a type error, an unknown name or an enum value outside its set is kept and its node taken as `dyn`, so checking goes on and reports the rest, as cel-go's does; a structural error still throws, and is the last issue. A misspelt macro's arguments are not walked, as its loop variables would each be reported undeclared.

**Error codes.** Each error class of an expression (`LexError`, `ParseError`, `CheckError`, `CompileError`, `EvaluationError`) reads a stable `code` from its message as it is made (`codeOf` and the tables in `src/errors.js`), so the hundreds of places that make one stay as they were and the VM's error values carry nothing more; the tests hold each code to the messages that give it. Its `line` and `col` are set with `defineProperty`, enumerable, as JavaScriptCore gives every `Error` a non-enumerable `line` of its own, which an assignment would keep non-enumerable, and which on an `EvaluationError` without debug info is the line of the VM. The checker names an unknown field, variable, function, method or enum value (`subject`) and the declared name nearest it (`nearest`: an edit distance of a third of its length, a swap of neighbours one edit); it refuses an unknown function or method before it walks the arguments, so a misspelt macro is reported as itself rather than as its loop variable undeclared, and an undeclared variable as the `CompileError` the compiler would throw, with where it is.

**Failure.** `evaluate()` lets an `EvaluationError` and what a custom function threw (`hostThrown`, which `callCustom` keeps with what the evaluation had spent) through; anything else, such as a `TypeError` from a hand-written program, becomes `EvaluationError('malformed program: …')`, priced for a `Budget` as far as the builtin it arose in had got, or else at the evaluation's limit. An evaluation run within another (from a custom function or a getter) saves the builtin budget of the one it runs in and puts it back; a top-level one, which only the pool tells apart, has none to save, so it pays nothing for it. The dispatch loops return the error value an evaluation ends with, and `evaluate()` throws it once its state is put back, at where it arose or else at the `RETURN` that `errAt` still names: thrown in the loop, caught and thrown again, it cost a failing evaluation over 300 ns, and testing for it once, as before, costs the evaluations that succeed nothing. An `EvaluationError` is made without frames, `Error.stackTraceLimit` at 0 while it is made and put back in a `finally`, as the stack running out inside the `Error` constructor, which an expression can bring about by a deep value compared at the edge of its cost limit, would otherwise leave it 0 for the whole process; where a host froze `Error` after the library loaded, setting it throws, which is caught, and the stack is the engine's. Its `stack` is its name and message: V8 writes it so when it is first read, and JavaScriptCore writes none, so there the error is given one (not enumerable, as the engine's own is not), which under V8 would cost as much again as making the error. Capturing the VM's frames, which say nothing of the expression, was 2 µs of a failing evaluation's 2.4 under Node. `codeOf` reads the code from the message, stripping what it quotes only where it quotes something. Where the limit cannot be set (frozen intrinsics) the stack is the engine's. It has no `line` or `col` of its own outside debug mode; JavaScriptCore gives an error whose frames it captured a `line` (where in the VM it was made), which is set to `undefined` there. Whether it returns or throws, `evaluate()` clears the pooled slots up to `program.maxStack`, and the next program that runs the uint loop resets the flags up to there. The pooled stack is sized to the program, uncapped, so the flags of no slot are lost.

**Built-in dispatch.** `CALL` carries a BUILTIN integer ID and an argument count, which decoding checks against `BUILTIN_ARITY`: a built-in reads only the arguments it was given, never a value below them. The checker refuses the same counts first, unchecked expressions included. The handler switches on this ID to call the appropriate implementation (string methods, type conversions, timestamp/duration accessors, math functions). No string lookup at runtime. String operations use Unicode code-point semantics per cel-spec: `size()`, `charAt()`, `indexOf()`, `lastIndexOf()`, and `substring()` count and index by code points, not UTF-16 code units. `codePointLen` counts without allocating, `charAt()` spreads its receiver into code points, and `indexOf`/`lastIndexOf` use native JS search then convert the UTF-16 offset to a code-point offset. String extensions also include `strings.quote`, `join()` (0 or 1 args on list receivers), and `format()` (every clause of cel-spec's strings extension; `%f` and `%e` round the exact value of a double, ties to even, through `BigInt`, as Go does; BUILTIN ID 65). Math extensions include `math.greatest` and `math.least` (variable-arity, support 1-N args or a single list arg). Namespace-qualified functions (`math.*`, `strings.*`) are resolved in the compiler via dedicated lookup tables. Full math extensions: `math.ceil`, `math.floor`, `math.round`, `math.trunc` (double → double rounding), `math.abs` (int/uint/double, with int64 min overflow detection), `math.sign` (int/uint/double → same type), `math.isNaN`, `math.isInf`, `math.isFinite` (double → bool), and bitwise operations `math.bitAnd`, `math.bitOr`, `math.bitXor`, `math.bitNot`, `math.bitShiftLeft`, `math.bitShiftRight` (BigInt operands). A uint result of a bit function is marked a uint by `AS_UINT`, so `math.bitNot(1u)` is `18446744073709551614u`.

**Timestamp and duration support.** `timestamp()` parses RFC 3339 strings; `duration()` parses Go-style strings (`"1h30m"`, `"300s"`), exactly, in `BigInt` nanoseconds. Both store whole milliseconds, floored, and the nanoseconds past them (`ns`, 0 to 999,999) in tagged objects; `ns` may be left out by a host. Keeping `ms` a number keeps the date functions on `Date`, and arithmetic carries between the two parts; a duration's getters and `string()` take the whole in `BigInt` nanoseconds, toward zero. Arithmetic (`+`, `-`) and comparisons (`<`, `<=`, `>`, `>=`, `==`, `!=`) are handled in the main opcode dispatch. Accessor methods (`getFullYear`, `getDate`, `getDayOfMonth`, `getDayOfWeek`, `getDayOfYear`, `getHours`, `getMinutes`, `getSeconds`, `getMilliseconds`) are dispatched via `CALL` with BUILTIN IDs. Duration accessors return **total** values per cel-spec (e.g. `duration("3730s").getMinutes()` = 62, not 2), but for `getMilliseconds()`, the milliseconds within the second, as cel-spec's tests have it. Type conversions: `int(timestamp)` → Unix seconds, `string(timestamp)` → RFC 3339 in UTC, `string(duration)` → seconds. `timestamp()` reads RFC 3339 at its fixed places, digit by digit, and checks each field's range, the days of a month from a table and leap years by the Gregorian rule, so `Date`'s leniency (`2024-02-30`) is never reached; the instant is Howard Hinnant's `days_from_civil` of the date, arithmetic where a regular expression, the strings it gave and a `Date` cost a timestamp read from the host 300 ns (a clock given as an RFC 3339 string against a literal 460 → 166 ns under Bun, 727 → 230 under Node). A differential test held it to the regular expression on six million strings, every month's end of years 0 to 9999 among them. No external date library — native `Date` and `Intl.DateTimeFormat` suffice. Precision is nanoseconds, and the ranges are protobuf's, as cel-spec has them since it aligned its bounds with the well-known types: timestamps from year 1 to 9999, durations to ±315,576,000,000.999999999 seconds, so the difference of any two timestamps is a duration. (cel-go 0.32 still bounds that difference by int64 nanoseconds, as its `time.Duration`.)

**Decimals.** `src/decimal.js` implements the decimal extension's arithmetic on `Decimal`s as decimal.js has it, configured to 34 significant digits: a value read keeps its digits (100 at most), the result of an operation is rounded to 34 significant digits, half up (the first digit cut decides), `abs`, `neg` and the whole-number roundings are exact, an exponent past 6144 is an error and one below -6176 zero, and a value is written in full below 1e21 and down to 1e-30. `test/decimal-compat.test.js` holds every operation to decimal.js (a dev dependency) on random operands of up to 100 digits across the exponent range. A value is normalised (no trailing zeros in its coefficient), so equal values are equal objects and compare and hash by their parts. `parseDecimal` reads an amount or a ratio of a sign, digits and a point, of 30 significant digits at most, as two numbers of 15 digits each, which hold them exactly (an 18-digit ratio in 78 ns, where the general parse's regular expression and big integer of a string took 317), and `fromBigInt` an int below 10^15 alike. A `Decimal` keeps how many digits its coefficient has (`digits`), which `adjusted()`, division and the roundings read where they wrote the coefficient out as a string to count it, a sixth of an evaluation's time on a set of decimal comparisons; and where the coefficients have 15 digits or fewer (`SMALL`), `make`, `add`, `mul`, `compare` and a division that comes out whole work on numbers, which hold them and what they make exactly, each checking that bound before it takes the shortcut, so nothing rounds (a comparison 84 → 16 ns, an addition 208 → 33, a whole division 493 → 63). Such a coefficient is kept as the number (`n`), and its `BigInt` is made only where an operation past those bounds reads `coef`, a getter, so reading `"101.25"` and comparing it makes no `BigInt` (a decimal field against a literal 113 → 102 ns under Bun, 183 → 153 under Node). A larger result `make` rounds and strips by arithmetic, never writing it out: its digits found among the powers of ten below 10^63, the digits past the 34th cut by a division whose remainder decides the rounding, and trailing zeros sixteen at a time and then the fewer left in halves, as a number's `%` past 2^31 is a slow floating-point remainder (a division of two amounts 458 → 205 ns under Bun, 354 → 154 under Node). A differential test held them to the code before on 33 million operations at those bounds, half of them with the `BigInt` made beforehand; nothing is kept between reads, as no CEL implementation keeps values it read, and a cache of the whole process would hold memory past its use and let one tenant's data evict another's. Every operation works on integers of a few hundred digits at most: an addend wholly below the other's last digit and its 34th stands in as the least value of its sign just below them, which rounds alike, a division computes two digits past the 34th, and a remainder whose integer quotient would need more than 34 digits is General Decimal Arithmetic's "division impossible", which decimal.js works out at a cost that grows with the exponents. So no expression makes one operation slower than another, and the cost limit, which counts no scalar, holds. The VM's arithmetic and comparison helpers (`celAdd`, `celEq`, `celLt`…) take a `Decimal` after their int, double and string branches (`celEq`, `celLt` and `celLe` take a decimal, with another or with a number, right after ints and doubles, as a decimal-heavy context gives them most, and as no later branch takes a decimal), through `decimalArith` and `decimalCompare`: a decimal with an int or uint is exact, a double is read by its shortest string (`D.fromDouble`), as decimal.js reads a number, a literal one once for its program (`program.doubles`), and a decimal lies between the infinities. No opcode is added for them, and the checker's overloads (`decimalArithmetic` and `decimalAgainst` in `src/library.js`) are what admits them, only where an operand is or holds a decimal (`mentionsDecimal`), so `dyn + 1` resolves as before, and an operand of dyn in arithmetic the checker typed as another number is marked `notDecimal`, which the compiler follows with the builtin `NOT_DECIMAL`, so a decimal there is refused rather than giving a value the checker did not type; `celUintArith` hands a decimal behind dyn to `decimalArith`. A decimal reaches the host as its string: `evaluate()` converts its result, and `callCustom` the arguments of a custom function where they lie on the stack, before it calls it, only once a decimal was made in the evaluation (the module's `decimalsMade` count moved from what it was as the evaluation began), so an evaluation without one walks nothing and writes no state. `toHost` converts each list, map or optional once, however many places share it, so a value built of shared parts costs its distinct parts, as building it did, and charges each list and map its length within the budget the dispatch loop sets for every `CALL`, custom or built-in; the function may run an evaluation of its own, which spends from the same globals, so `callCustom` puts back what converting spent as it returns.

**Values of the host.** In an environment, a value declared `decimal`, `timestamp` or `duration` may come in a form of the host's: a string of digits, a decimal library's object (decimal.js, Prisma's `Decimal`, big.js, bignumber.js, read by its own `toString()`), a `Date`, an RFC 3339 string, nanoseconds as a `BigInt` or a string. `adaptOp` reads a string declared a decimal or a timestamp straight away where its length is within what is left of the limit, charging it as `charge()` would, and `adaptTimestamp` reads nanoseconds of 21 digits at most into milliseconds and nanoseconds with arithmetic on numbers. The checker marks a node that reads one, `adapt` with its type: a declared variable, a field, a map's value by `[]` or `.`, an optional of one, and the result of a custom function; a two-variable loop over a map marks its values (`adaptValue`). A list's elements were converted with the list, so indexing one is not marked. The compiler follows such a node with `ADAPT`: of its kind (0 a decimal, 1 a timestamp, 2 a duration), or 3 + the constant of the name of a type that holds them (`list<decimal>`, `optional<timestamp>`), which converts a list whole and an optional's value. `ADAPT` charges a string it reads by its length, as `CALL` charges its arguments, and a list its length and its strings as it converts one; an evaluation keeps the lists it converted (`adaptedLists`), so a list read again, as a map's value in a loop is, costs nothing more. A map is never converted whole, so a `Map` subclass keeps what it gives for a key it does not hold; the checker refuses to compare a map or an object that holds such values whole (`holdsHostForms`) where it may hold what the host gave (`fromHost`: anything but literals, and the library's functions, selections and indexes of them), as they would be compared as the host wrote them, unless the other side is `null` or `optional.none()`; and an environment refuses a map key of a type CEL does not take. An int is not converted, which would cost every typed read of one. `ADAPT` was first a builtin `CALL`, which cost a read of a timestamp 26 ns; an opcode of its own, its work in `adaptOp`, costs it 8, and left `bun run bench` where it was.

**Timezone-aware accessors.** All timestamp accessor methods accept an optional timezone string argument — e.g. `timestamp.getHours("America/New_York")` or `timestamp.getHours("+02:00")`. When called without an argument, they return UTC values. Timezone resolution uses `Intl.DateTimeFormat.formatToParts()` with `hourCycle: 'h23'` for deterministic output. `Intl.DateTimeFormat` instances are cached in a module-scoped `Map` keyed by timezone string to avoid repeated construction cost. Supported timezone formats: IANA names (`"America/New_York"`), fixed UTC offsets (`"+05:30"`, `"-02:30"`), and bare offsets (`"02:00"` normalised to `"+02:00"`). `getDayOfWeek` and `getDayOfYear` are derived from the timezone-adjusted year/month/day since `formatToParts()` does not provide these directly. Duration accessors (`getHours`, `getMinutes`, `getSeconds`) reject timezone arguments with a CEL error.

---

## Performance Techniques

### Compile once, evaluate many times

The cache in `src/index.js` maps a source to what `build()` made of it, `{ program, bytes, type }`: the linked program, and its bytes, written when first asked for. It keeps the latest 1,024 sources, those compiled with source positions apart, and is not used for a compile given an `env`. The first `compile(src)` pays the lexer, parser, checker and compiler; later calls return the same bytes.

### Decode caching

The binary `decode()` step (Adler-32 checksum, header parsing, constant pool and instruction reconstruction) is expensive relative to VM dispatch. A module-level `WeakMap<Uint8Array, DecodedProgram>` in both `src/index.js` and `src/environment.js` ensures that the same `Uint8Array` reference is decoded at most once, and `compile()` puts the linked program in it with the bytes it returns, so `evaluate()` of those bytes never decodes them. When the `Uint8Array` is garbage-collected, the cached decoded program is collected too — no memory leak.

The `program()` and `env.program()` callable APIs go further: they close over the linked program, which they never encode or decode, and call the VM's `evaluate()` function directly. This completely eliminates decode from the hot path for the recommended repeated-evaluation API.

### Pre-resolved variable indices

A tree-walker looks up `activation['fieldName']` (a string hash lookup) every time it encounters an identifier. CEL-VM resolves names to integer indices at compile time. At runtime the access is `vars[2]` — a direct array slot read.

### Constant folding

Literal subexpressions, however deep, are evaluated at compile time. The runtime never sees them — they become a single `PUSH_CONST` instruction.

### Short-circuit via jump instructions

`a && b` where `a` is `false` never evaluates `b` — the VM jumps past it. This is not just an optimisation; it is required for correctness (`false && error` must return `false`, not an error).

### Flat typed-array instruction representation

The decoded program stores instructions as two parallel typed arrays — `opcodes: Uint8Array` and `operands: Int32Array` — instead of an array of `{op, operands}` objects. The VM dispatch loop reads `opcodes[pc]` and `operands[pc]` — two indexed typed-array reads with no object allocation, no property lookup, and monomorphic access patterns that V8 inlines aggressively. This also eliminates GC pressure from per-instruction object allocation during decode.

### Cache-friendly linear instruction stream

AST nodes are heap-allocated objects scattered in memory. The typed-array instruction representation is a compact, sequentially-accessed structure. Modern CPUs prefetch it efficiently.

### V8 JIT friendliness

- Plain function, not a class → monomorphic `this` avoidance
- A `switch` on integer literals → V8 and JavaScriptCore build a jump table
- No `try/catch` inside the dispatch loop
- Stack, `uintFlags`, and activation `vars` are pooled at module scope — `evaluate()` checks them out on entry and returns them on exit, so the hot path never allocates. Re-entrant calls (custom function calls back into `evaluate()`) take a fresh allocation so the outer call's buffers stay intact. Short expressions that previously paid `new Array()` for stack, uintFlags, and vars now pay none.

### Bounded uintFlags reset

The pooled `uintFlags` must hold no stale `1` when a uint program starts. `evaluate()` clears them only up to `_lastHw`, the deepest slot the previous program could reach (its `maxStack`), and only for a program that runs the uint loop: the other loop never reads them.

### Two dispatch variants: uint-aware and uint-free

`assemble()`, which `decode()` and `link()` share, sets a program-level `hasUintConsts` where a uint can arise: a uint constant, a `uint()` `CALL`, or an `ADD_UINT`…`MOD_UINT` or `AS_UINT` instruction. `evaluate()` routes the other programs to `evaluateDispatchNoUint()`, a stripped copy of `evaluateDispatch()` that omits the `uintFlags` parameter, the `PUSH_CONST` flag copy, the `aIsUint && bIsUint` check on `ADD`/`SUB`/`MUL`/`DIV`/`MOD`, the `checkUintOverflow` overflow arm, and the uint guard on `NEG`. The two functions share the same opcodes, builtins, and dispatch shape; V8 JITs each one separately. Removing the uintFlags reads/writes from the hot path of uint-free programs saves another ~2–5 ns beyond the lazy-reset optimisation. It also concentrates uint traffic on a single specialised dispatch, which measurably improves that path as well (~16 ns faster on `5u + 3u` at the time of introduction — V8 monomorphises the restricted call-site better).

The invariant `hasUintConsts` keeps: a `1` in `uintFlags` comes only from `PUSH_CONST` of a uint constant, a `uint()` call, `AS_UINT`, the `*_UINT` instructions, and the arithmetic of two flagged values, so a program without the first four makes none. An instruction that makes a new source of a `1` must be added to what `assemble()` detects.

---

## Public API (`src/index.js`)

```js
import { compile, evaluate, run, fromBase64, toBase64 } from './src/index.js';

// Compile once → Uint8Array bytecode
const bytecode = compile('age >= 18 && country == "CZ"');

// Evaluate many times against different activations
const result = evaluate(bytecode, { age: 25n, country: 'CZ' });

// Convenience: compile + evaluate in one call (uses cache)
const result2 = run('1 + 2 * 3', {});

// Serialise for storage or transport
const b64 = toBase64(bytecode);

// Load from storage
const bytecode2 = fromBase64(b64);
```

`compile()` accepts an optional `{ debugInfo: true }` flag to embed source locations in the binary, which an environment with `enableDebug()` reports in evaluation errors.

`evaluate()` accepts an activation object whose keys correspond to the variable names referenced in the expression. Numeric values should be `BigInt` for CEL `int`/`uint` types, or `number` for `double`.

---

## Environment & Custom Functions

The `Environment` class (`src/environment.js`) holds custom functions, constants, object types, typed variable declarations, the library subset and the limits. Its compile and the standalone `compile()` share one pipeline (`src/pipeline.js`), which turns a `RangeError` from a pass recursing past the call stack into a `ParseError`.

### Custom Function ID Scheme

Built-in functions use BUILTIN IDs 0–96 (`REGEX_EXTRACT_ALL` the last). Custom functions are assigned IDs starting at **128**, leaving room for future builtins. IDs are assigned sequentially in registration order. Functions and methods share the same ID space.

### Split-Dispatch Strategy

Custom functions reuse the existing `OP.CALL` opcode. The VM dispatch checks `id >= 128` and routes to a **separate** `callCustom()` function, keeping `callBuiltin()` completely untouched:

```
OP.CALL dispatch:
  id < 128  → callBuiltin(id, argc, stack, sp)          // unchanged, monomorphic
  id >= 128 → callCustom(id, argc, stack, sp, fnTable)   // separate function, separate JIT
```

This preserves V8's JIT profile for built-in function dispatch. The `id >= 128` branch is a cheap integer compare that V8's branch predictor learns is almost always false for built-in-only expressions.

`callCustom()` uses arity-specific fast paths for 1–3 arguments (direct call, zero allocation). A call of no arguments or of 4 or more allocates an array.

### Overloads

A function or method is registered either by signature (`clamp(double, double, double): double`, `Order.total(double): double`) or by name and arity, which types every parameter, the receiver and the result `dyn`. Internally, `_functions` and `_methods` store `Map<name, [{id, impl, arity, receiver, params, result, untyped}]>`. Two overloads clash when their arities match and either is untyped or their receivers and parameters are equal. The checker resolves a call against them by type and records the chosen `overloadId` on the node; the compiler emits `CALL` with it. A custom function of a built-in's name is tried before the built-in.

### Object Types and Lazy Resolution

`registerType()` and `registerVariable()` parse their type strings when called, so a malformed one fails at once, but object names are only checked to be registered in `toConfig()`, so types may refer to one another in any order of registration.

### Environment Caching

`Environment.compile()` caches bytecode, with the checked type `check()` returns, by source string, up to 1024 entries (the global `compile()` keeps as many). The cache is invalidated when any registration method is called. `toConfig()` is also cached and invalidated on registration changes.

### Constants as Compile-Time Substitutions

When the compiler encounters an `Ident` node whose name is in the constant registry, it emits `PUSH_CONST` with the constant's value instead of `LOAD_VAR`. Constants are baked into bytecode — zero runtime cost.

### Strict Variable Mode

If any variables are declared via `registerVariable()`, the compiler validates that the expression only references declared variables or constants, and the checker types each by its declaration. If no variables are declared, any name is accepted and typed `dyn`.

### Function Table

The `Environment.toConfig()` method produces a `functionTable` array indexed by `id - 128`. This array is passed to `evaluate()` alongside the activation. The bytecode itself is portable (same binary format), but evaluation requires the matching function table.

### Library Subset

The `library` option resolves to a set of allowed names (or `null` for all). The checker refuses a call of a built-in function, method or macro outside it, and leaves it out of overload resolution, so a custom overload of the same name cannot fall back to it. Operators and custom functions are always allowed.

## Debug Source Mapping

CEL-VM supports optional debug source mapping that enriches `EvaluationError` instances with the original `{line, col}` position from the CEL expression. Debug mode is off by default with zero runtime cost when disabled.

### Activation

Debug mode is activated via the `Environment` API:

```javascript
const env = new Environment().enableDebug()
```

When enabled, `env.compile()` automatically emits debug info (one `{line, col}` entry per bytecode instruction), and `env.evaluate()` dispatches to `evaluateDebug()` which enriches errors with source positions.

### Architecture: Zero-Cost Design

The production `evaluate()` function is untouched. `evaluateDebug()` is a separate function that wraps `evaluate()` in a try/catch and enriches `EvaluationError` with `{line, col}` from the debug info before rethrowing.

The only part on the production hot path is `errAt.pc`, which the dispatch loops set to each instruction's index as it begins: `celError` stamps a fresh error with it (`_instrIndex`). An evaluation that runs inside an instruction, such as a custom function's or a `Map` subclass's `has`, puts it back as it ends.

### Source Position Pipeline

1. **Parser** — every AST node carries `{line, col}` from its primary token (operator for Binary, name for Call, etc.)
2. **Checker** — macro-expanded Comprehension nodes inherit the call-site position
3. **Compiler** — `compileNode()` saves/restores `currentLine`/`currentCol` so parent node positions survive child compilation. All emitted instructions inherit the current position.
4. **Bytecode** — debug info is encoded in the `FLAG_DEBUG` section as `{line u16, col u16}` per instruction
5. **VM** — `EvaluationError` carries `instrIndex`; `evaluateDebug()` maps it to `{line, col}` via the debug info array
