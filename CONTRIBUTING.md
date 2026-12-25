# Contributing

Issues and pull requests are welcome. Report a vulnerability privately, as
[SECURITY.md](SECURITY.md) says, not in an issue.

## Setup

```bash
bun install
bun test                 # all tests
bun run test:node        # the same tests under Node
bun run typecheck        # src/index.d.ts against test/types.check.ts
bun run bench            # benchmark against cel-js
```

[IMPLEMENTATION.md](IMPLEMENTATION.md) describes the pipeline, the bytecode and the VM.

## A change

- Expressions are written by someone else: nothing an expression can do may read a prototype, run unbounded
  under `maxCost`, or crash the VM. Add a test for every such path.
- Work that grows with a value's size inside one instruction is charged before it is done.
- A built-in the VM implements has its signatures in `src/library.js`.
- A divergence from cel-spec goes in the README's table; a change to the API in DOCS.md and
  `src/index.d.ts`; a change users see in CHANGELOG.md under Unreleased.
- Run `bun run bench` before and after a change to the VM: under Bun, the dispatch loops slow down sharply as
  they grow, so rare work belongs in a function they call.
- Commits follow Conventional Commits (`feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `chore`),
  with a lower-case subject of 100 characters at most and `!` for a breaking change.

## Releases

A maintainer bumps the version, moves Unreleased in CHANGELOG.md under it, and pushes a `v*` tag; the release
workflow tests it and publishes it to npm with provenance, and the same package to GitHub Packages.
