#!/usr/bin/env bun
// The ported conformance tests (test/cel-spec.test.js) run against another library as they run here: each test that
// evaluates an expression without an environment, its value compared in one form for both libraries (an int and a
// uint as a BigInt, a map's keys as strings, a timestamp to the millisecond, as a JavaScript library may only give).
//
//   bun run bench/conformance.js                  # @marcbachmann/cel-js, the devDependency
//   bun run bench/conformance.js path/index.js    # a library whose module exports run(expr, vars), such as cel-vm's

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const other = process.argv[2] ? join(process.cwd(), process.argv[2]) : null
const EXTENSIONS = new Set(['string_ext', 'math_ext', 'sets_ext', 'lists_ext', 'optionals', 'macros2', 'encoders_ext', 'bindings_ext'])

const dir = mkdtempSync(join(tmpdir(), 'cel-conformance-'))
writeFileSync(join(dir, 'helpers.js'), `
import assert from 'node:assert/strict'
import { run } from ${JSON.stringify(join(root, 'src/index.js'))}
const LIB = process.env.LIB
let evaluate = run
if (LIB === 'other') {
  const lib = await import(${JSON.stringify(other ?? join(root, 'node_modules/@marcbachmann/cel-js/lib/index.js'))})
  if (lib.Environment && !lib.run) {
    const env = new lib.Environment({ enableOptionalTypes: true, unlistedVariablesAreDyn: true, homogeneousAggregateLiterals: false })
    evaluate = (expr, vars) => env.evaluate(expr, vars)
  } else {
    evaluate = lib.run
  }
}
export function cel(expr, vars) {
  return LIB === 'none' ? Symbol('none') : evaluate(expr, vars)
}
const byKey = (a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
function canon(v) {
  if (v === null || v === undefined) return v === null ? null : 'undefined'
  switch (typeof v) {
    case 'bigint': return { i: String(v) }
    case 'number': return Number.isNaN(v) ? 'NaN' : Object.is(v, -0) ? '-0' : { d: String(v) }
    case 'string': case 'boolean': return v
  }
  if (v instanceof Uint8Array) return { b: [...v] }
  if (Array.isArray(v)) return v.map(canon)
  if (v instanceof Map) return { map: [...v].map(([k, x]) => [String(k), canon(x)]).sort(byKey) }
  if (v instanceof Date) return { ts: v.getTime() }
  if (v.__celTimestamp === true) return { ts: v.ms }
  if (v.__celDuration === true) return { dur: String(BigInt(v.ms) * 1000000n + BigInt(v.ns ?? 0)) }
  if (v.__celOptional === true) return { opt: v.value === undefined ? 'none' : canon(v.value) }
  const name = v.constructor?.name
  if (name === 'Duration') return { dur: String(BigInt(v.seconds) * 1000000000n + BigInt(v.nanos)) }
  if (name === 'UnsignedInt' || name === 'UnsignedInteger') return { i: String(v.value) }
  if (name === 'Type') return String(v.name)
  if (name === 'Optional' && typeof v.hasValue === 'function') return { opt: v.hasValue() ? canon(v.value()) : 'none' }
  if (name === 'Object' || name === undefined) return { map: Object.entries(v).map(([k, x]) => [k, canon(x)]).sort(byKey) }
  return { other: name }
}
export function assertCel(expr, expected, vars) {
  if (LIB === 'none') assert.fail('none')
  assert.deepStrictEqual(canon(cel(expr, vars)), canon(expected))
}
export function assertCelError(expr, vars) {
  if (LIB === 'none') assert.fail('none')
  assert.throws(() => cel(expr, vars))
}
`)
const suite = readFileSync(join(root, 'test/cel-spec.test.js'), 'utf8')
  .replace("from '../src/index.js'", `from ${JSON.stringify(join(root, 'src/index.js'))}`)
writeFileSync(join(dir, 'cel-spec.test.js'), suite)

// what fails, by section: with LIB=none every test that goes through the helpers fails, which is the suite compared
function failures(lib) {
  const out = spawnSync(process.execPath, ['test', join(dir, 'cel-spec.test.js')], { cwd: dir, env: { ...process.env, LIB: lib }, encoding: 'utf8', maxBuffer: 1 << 28 })
  const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '')
  const bySection = new Map()
  for (const [, name] of text.matchAll(/^\(fail\) (.*?)(?: \[[\d.]+ms\])?$/gm)) {
    const section = name.split(' > ')[0]
    bySection.set(section, (bySection.get(section) ?? 0) + 1)
  }
  return bySection
}

const all = failures('none')
const results = { here: failures('here'), other: failures('other') }
const count = (failed, extensions) => {
  let total = 0, passed = 0
  for (const [section, n] of all) {
    if (EXTENSIONS.has(section) !== extensions) continue
    total += n
    passed += n - (failed.get(section) ?? 0)
  }
  return [passed, total]
}
const label = other ?? '@marcbachmann/cel-js'
for (const [name, failed] of [['@wawe-inc/cel', results.here], [label, results.other]]) {
  const [core, coreTotal] = count(failed, false)
  const [ext, extTotal] = count(failed, true)
  console.log(`${name}: CEL ${core} of ${coreTotal}, cel-go's extensions ${ext} of ${extTotal}, ${core + ext} of ${coreTotal + extTotal}`)
}
