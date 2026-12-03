# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`@wawe-inc/cel` is a Common Expression Language (CEL) implementation in JavaScript: a static type checker, a bytecode VM with a cost limit, and a standard library an environment may narrow. It is a fork of cel-vm, and its purpose is to run expressions written by someone else safely. No runtime dependencies.

## Rules of Thumb

- If we diverge from cel-spec, document that in README.md
- Any changes in the implementation/architecture must be reflected in IMPLEMENTATION.md
- Any changes to usage must be documented in DOCS.md and in `src/index.d.ts` (checked by `bun run typecheck`). The ```js examples of README.md and DOCS.md run as tests (`test/docs.test.js`): `expr // → value` asserts a value, `expr // throws Name: message` an error; write an illustration that cannot run as ```javascript
- Any user-visible change goes in CHANGELOG.md under the next version
- **Docs stay in sync with the code, always:** a change updates, in the same commit, every claim of README.md, DOCS.md, IMPLEMENTATION.md, this file and `src/index.d.ts` it makes untrue, numbers included (test counts, costs, benchmarks, opcodes, limits). Before a release, read each doc against the code, and rerun `bun run bench` and `bun run bench/conformance.js` for the numbers README quotes.
- A built-in the VM implements must have its signatures in `src/library.js`, or a typed environment refuses it
- **Safety is a feature:** nothing an expression can do may read a prototype, run unbounded under `maxCost`, or crash the VM. Add a test for every such path.
- **Performance analysis required:** analyse impact on compile-time (lexer → parser → checker → compiler → bytecode) and run-time (the VM dispatch loops, `evaluate()`). Changes that slow the hot path must be justified. Run `bun run bench` before and after.

## Commands

```bash
bun test                                     # all tests
bun test test/checker.test.js                # a single file
bun test --test-name-pattern "string literals"
bun run test:node                            # the same tests under Node
bun run typecheck                            # src/index.d.ts against test/types.check.ts
bun run bench                                # benchmark against cel-js
bun run bench/conformance.js                 # the conformance tests against cel-js (or a path to another library)
bun run fuzz                                 # 100,000 random expressions (CEL_FUZZ_RUNS, CEL_FUZZ_SEED)
```

## Commits

Conventional commits (`feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `chore`), lower-case subject, header of 100 characters at most, `!` for a breaking change. No attribution lines.

## Architecture

The pipeline is strictly sequential: source string → Lexer → Parser → Checker → Compiler → Bytecode → VM.

```
src/lexer.js       — hand-written tokeniser
src/parser.js      — recursive-descent, returns plain-object AST nodes
src/types.js       — type model: parse type strings and signatures, assignability, substitution
src/library.js     — every overload of the standard library, as signature strings
src/checker.js     — macro expansion, name resolution, type inference, literal validation; throws CheckError in an environment, and without one for what no type can excuse (a malformed macro, a forbidden field, a number out of range)
src/compiler.js    — checked AST → bytecode; constant folding, short-circuit jumps, local slots for loops
src/bytecode.js    — binary encode/decode with operand checks, Base64 ser/deser
src/vm.js          — plain while/switch dispatch loops (not a class, for JIT), cost counter
src/decimal.js     — the decimal extension's arithmetic: decimal.js's behaviour at 34 digits, bounded work per operation
src/analyze.js     — what a checked expression reads (variables, paths, functions, literals), and the most it can cost
src/regex.js       — RE2 patterns for matches() and the regex extension: parsed, compiled, run as a Pike VM in linear time
src/errors.js      — what the error classes share: codes read from messages, enumerable locations, "did you mean"
src/pipeline.js    — source to bytecode, shared by compile() and Environment
src/environment.js — declarations, library subset, limits
src/index.js       — public API
```

Tests live in `test/`: `cel-spec.test.js` (ported from cel-expr/cel-conformance, where cel-spec's conformance tests moved, test data in `docs/cel-spec-testdata/`), `marcbachmann/` (ported from marcbachmann/cel-js), and the fork's own. Use Node's built-in `node:test`. `assertCel` in `test/helpers.js` also holds the checker to every value the suite evaluates.

## Key Design Decisions

**Checked only in an environment.** `Environment` compiles type-checked; the standalone `compile()` runs the same checker with every type error yielding `dyn`, so it stays dynamic.

**Names are resolved by the checker.** Qualified functions, type names and custom overloads reach the compiler resolved, so the compiler keeps no scope beyond its comprehension slots.

**Comprehension variables live in local slots**, three a nesting level (variable, second variable, accumulator), never in shared registers.

**Keep the dispatch loops small.** JavaScriptCore (Bun) optimises `evaluateDispatch` and `evaluateDispatchNoUint` much worse once they grow: put rare or error-heavy work in a helper the case calls, and measure with `bun run bench`. Their `case` labels are integer literals named in a comment (`case 9 /* ADD */:`): JavaScriptCore makes a jump table only of literals.

**VM is a plain function, not a class** — `while (pc < len) switch (opcode)` — helps the JIT.

**Variables are pre-resolved to integer indices** into the activation array at compile time; no string lookups during evaluation.

**Cost is counted where work can grow:** a loop iteration, and the size of a value an instruction builds or reads whole. Straight-line code runs once and is not counted, which keeps the counter off the hot path.

**Bytecode binary format:** `[magic 2B][version 1B][flags 1B][const pool][var table][instructions][debug info][checksum]`. Version 3.
