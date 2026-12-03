// The decimal extension behaves as decimal.js does, configured as the extension is: every operation it offers, on
// operands of up to 100 digits and exponents across the range, gives what decimal.js gives

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import DecimalJs from 'decimal.js'
import * as D from '../src/decimal.js'

const Reference = DecimalJs.clone({ precision: 34, rounding: DecimalJs.ROUND_HALF_UP, modulo: DecimalJs.ROUND_DOWN, toExpNeg: -31, toExpPos: 21, minE: -6176, maxE: 6144 })

let seed = 2463534242
function random() {
  seed ^= seed << 13; seed >>>= 0
  seed ^= seed >>> 17
  seed ^= seed << 5; seed >>>= 0
  return seed / 4294967296
}

function digits(n) {
  let s = String(1 + Math.floor(random() * 9))
  for (let i = 1; i < n; i++) s += random() < 0.1 ? '0' : random() < 0.15 ? '5' : random() < 0.15 ? '9' : Math.floor(random() * 10)
  return s
}

function randomDecimal() {
  const r = random()
  if (r < 0.03) return '0'
  const n = r < 0.4 ? 1 + Math.floor(random() * 6) : r < 0.75 ? 1 + Math.floor(random() * 34) : 30 + Math.floor(random() * 71)
  const e = random() < 0.7 ? Math.floor(random() * 30) - 15 : random() < 0.9 ? Math.floor(random() * 120) - 60 : Math.floor(random() * 12000) - 6000
  return `${random() < 0.3 ? '-' : ''}${digits(n)}e${e}`
}

function ours(f) {
  try {
    const v = f()
    return typeof v === 'string' ? v : D.toString(v)
  } catch (e) {
    return `error: ${e.message}`
  }
}

// decimal.js overflows to Infinity where the extension refuses
function theirs(f) {
  try {
    const s = String(f())
    return s === 'Infinity' || s === '-Infinity' ? 'error: decimal overflow' : s
  } catch (e) {
    return `error: ${e.message}`
  }
}

// each operation as the extension does it, and as decimal.js does
const OPERATIONS = {
  add: [(x, y) => D.add(x, y), (x, y) => x.plus(y)],
  sub: [(x, y) => D.sub(x, y), (x, y) => x.minus(y)],
  mul: [(x, y) => D.mul(x, y), (x, y) => x.times(y)],
  div: [(x, y) => D.div(x, y), (x, y) => y.isZero() ? 'error: division by zero' : x.div(y)],
  mod: [(x, y) => D.mod(x, y), (x, y) => y.isZero() ? 'error: modulus by zero' : x.mod(y)],
  compare: [(x, y) => String(D.compare(x, y)), (x, y) => String(x.cmp(y))],
  round: [(x) => D.integral(x, 'round'), (x) => x.round()],
  floor: [(x) => D.integral(x, 'floor'), (x) => x.floor()],
  ceil: [(x) => D.integral(x, 'ceil'), (x) => x.ceil()],
  trunc: [(x) => D.integral(x, 'trunc'), (x) => x.trunc()],
  fixed: [(x, y, places) => D.toFixed(x, places), (x, y, places) => x.toFixed(places)],
  string: [(x) => x, (x) => x],
  abs: [(x) => D.abs(x), (x) => x.abs()],
  neg: [(x) => D.neg(x), (x) => x.neg()],
}

describe('decimal: as decimal.js', () => {
  for (const [name, [mine, reference]] of Object.entries(OPERATIONS)) {
    it(name, () => {
      for (let i = 0; i < 2000; i++) {
        const a = randomDecimal(); const b = randomDecimal(); const places = Math.floor(random() * 8)
        const got = ours(() => mine(D.parseDecimal(a), D.parseDecimal(b), places))
        // a remainder of a quotient past 34 digits is refused by design, where decimal.js works it out
        if (name === 'mod' && got.startsWith('error: decimal remainder')) continue
        assert.equal(got, theirs(() => reference(new Reference(a), new Reference(b), places)), `${name}(${a}, ${b}${name === 'fixed' ? `, ${places}` : ''})`)
      }
    })
  }
})
