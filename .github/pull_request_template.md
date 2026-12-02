## What and why

## Checks

- [ ] `bun test`, `bun run test:node` and `bun run typecheck` pass
- [ ] A new built-in has its signatures in `src/library.js`
- [ ] A path an expression controls is bounded by `maxCost` and cannot read a prototype, with a test
- [ ] A change to the VM's dispatch loops was benchmarked before and after (`bun run bench`)
- [ ] README.md, DOCS.md, IMPLEMENTATION.md, `src/index.d.ts` and CHANGELOG.md say what changed
