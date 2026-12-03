// The examples of README.md and DOCS.md run as they are written: each ```js block on its own, importing the package
// from the source, a line ending `// → value` giving that value, and one ending `// throws Name: message` throwing
// that error with that message. A ```javascript block is an illustration, and does not run.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as cel from '../src/index.js'

function blocks(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const out = []
  const fence = /^```js\n([\s\S]*?)^```$/gm
  for (let m; (m = fence.exec(text)) !== null;) out.push({ code: m[1], line: text.slice(0, m.index).split('\n').length + 1 })
  return out
}

const parses = (src) => { try { new Function(`return (${src}\n)`); return true } catch { return false } }

// each `expr // → value` and `expr // throws Name: message` made an assertion, the expression the shortest run of
// lines ending there that is one
function instrument(code) {
  const lines = code.split('\n')
  const out = []
  for (const line of lines) {
    const m = /^(\s*)(.*?)\s*\/\/ (→|throws) (.+)$/.exec(line)
    if (m === null || m[2].trim() === '') { out.push(line); continue }
    const [, indent, head, kind, expected] = m
    let expression = head
    let taken = 0
    while (!parses(expression) && taken < out.length) {
      taken++
      expression = `${out.slice(out.length - taken).join('\n')}\n${head}`
    }
    if (!parses(expression)) { out.push(line); continue }
    out.length -= taken
    const body = expression.replace(/;\s*$/, '')
    if (kind === '→') {
      out.push(`${indent}__expect(() => (${body}), (${expected}), ${JSON.stringify(head.trim())})`)
    } else {
      const [, name, message] = /^(\w+)(?::\s*(.*))?$/.exec(expected.trim()) ?? [null, expected.trim(), undefined]
      out.push(`${indent}__throws(() => (${body}), ${JSON.stringify(name)}, ${JSON.stringify(message ?? null)}, ${JSON.stringify(head.trim())})`)
    }
  }
  return out.join('\n')
}

function expect(f, expected, src) {
  assert.deepStrictEqual(f(), expected, src)
}

function throws(f, name, message, src) {
  assert.throws(f, (e) => e.name === name && (message === null || e.message.startsWith(message)), `${src} throws ${name}: ${message}`)
}

for (const file of ['README.md', 'DOCS.md']) {
  describe(`examples of ${file}`, () => {
    for (const { code, line } of blocks(file)) {
      it(`at line ${line}`, () => {
        const body = instrument(code.replace(/^import\s*\{([^}]*)\}\s*from\s*'@wawe-inc\/cel'\s*$/gm, 'const {$1} = __cel'))
        new Function('__cel', '__expect', '__throws', body)(cel, expect, throws)
      })
    }
  })
}
