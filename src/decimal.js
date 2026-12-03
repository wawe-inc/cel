// Decimals of the decimal extension, as decimal.js has them, configured to 34 significant digits: a value read keeps
// its digits (100 at most), the result of arithmetic is rounded to 34 significant digits, half up, and one whose
// exponent passes 6144 is an error and one below -6176 zero. A value is coef × 10^exp, its coefficient without
// trailing zeros (zero is 0 × 10^0), so equal values are equal objects. Every operation works on integers of at most a
// few hundred digits whatever its operands: an operand too small to change a sum stands in as the least value that
// rounds alike, and a remainder whose quotient would need more than 34 digits is an error.

export class DecimalError extends Error {}

export class Decimal {
  constructor(coef, exp) {
    this.coef = coef
    this.exp = exp
  }
}

const PRECISION = 34
const MAX_DIGITS = 100
const MAX_ADJUSTED = 6144
const MIN_ADJUSTED = -6176
const ZERO = new Decimal(0n, 0)
const POW10 = []

function pow10(n) {
  if (n < 64) return POW10[n] ??= 10n ** BigInt(n)
  return 10n ** BigInt(n)
}

function digitCount(c) {
  return (c < 0n ? -c : c).toString().length
}

// counted, as /0+$/ would backtrack through every run of zeros a long string holds
function trailingZeros(s) {
  let i = s.length
  while (i > 0 && s.charCodeAt(i - 1) === 48) i--
  return s.length - i
}

// coef × 10^exp without trailing zeros, within range; `round` takes it to 34 significant digits, half up, as an
// arithmetic result is: the first digit cut decides
function make(coef, exp, round) {
  if (coef === 0n) return ZERO
  const neg = coef < 0n
  let s = (neg ? -coef : coef).toString()
  if (round && s.length > PRECISION) {
    let q = BigInt(s.slice(0, PRECISION))
    if (s.charCodeAt(PRECISION) >= 53) q += 1n
    exp += s.length - PRECISION
    s = q.toString()
    if (s.length > PRECISION) { s = s.slice(0, PRECISION); exp += 1 }
  }
  const zeros = trailingZeros(s)
  if (zeros > 0) { s = s.slice(0, s.length - zeros); exp += zeros }
  if (s.length > MAX_DIGITS) throw new DecimalError(`a decimal of more than ${MAX_DIGITS} significant digits`)
  const adjusted = exp + s.length - 1
  if (adjusted > MAX_ADJUSTED) throw new DecimalError('decimal overflow')
  if (adjusted < MIN_ADJUSTED) return ZERO
  const c = BigInt(s)
  return new Decimal(neg ? -c : c, exp)
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/

// the most digits a double holds exactly: a coefficient of no more is read as a number, in a fraction of the time
const EXACT = 15

/** A decimal written in digits, with a point and an exponent if it likes ('-12.5', '1e3'), exactly; null where it is none. */
export function parseDecimal(s) {
  return plain(s) ?? parseWritten(s)
}

// '-1234.5': a sign, digits and a point, of 15 significant digits at most, as an amount is written, read with
// arithmetic on a number, which holds such a coefficient exactly; undefined for any other form
function plain(s) {
  const n = s.length
  if (n === 0 || n > EXACT + 3) return undefined
  let i = 0
  const sign = s.charCodeAt(0)
  if (sign === 45 || sign === 43) i = 1
  let coef = 0
  let significant = 0
  let digits = 0
  let fraction = -1
  for (; i < n; i++) {
    const c = s.charCodeAt(i)
    if (c >= 48 && c <= 57) {
      coef = coef * 10 + (c - 48)
      digits++
      if (coef !== 0) significant++
      if (fraction >= 0) fraction++
    } else if (c === 46 && fraction < 0) {
      fraction = 0
    } else {
      return undefined
    }
  }
  if (digits === 0 || significant > EXACT) return undefined
  if (coef === 0) return ZERO
  let exp = fraction > 0 ? -fraction : 0
  while (coef % 10 === 0) { coef /= 10; exp++ }
  return new Decimal(BigInt(sign === 45 ? -coef : coef), exp)
}

function parseWritten(s) {
  const m = DECIMAL.exec(s)
  if (m === null) return null
  const int = m[2]; const frac = m[3] ?? ''
  if (int === '' && frac === '') return null
  const digits = (int + frac).replace(/^0+/, '')
  if (digits === '') return ZERO
  const e = m[4] ?? '0'
  // past this an exponent puts any coefficient out of range
  if (e.replace(/^[+-]?0*/, '').length > 9) {
    if (e[0] === '-') return ZERO
    throw new DecimalError('decimal overflow')
  }
  const zeros = trailingZeros(digits)
  if (digits.length - zeros > MAX_DIGITS) throw new DecimalError(`a decimal of more than ${MAX_DIGITS} significant digits`)
  const c = BigInt(digits.slice(0, digits.length - zeros))
  return make(m[1] === '-' ? -c : c, Number(e) - frac.length + zeros, false)
}

export function fromBigInt(v) {
  // an int a double holds exactly loses its trailing zeros by arithmetic on a number
  if (v > -1000000000000000n && v < 1000000000000000n) {
    if (v === 0n) return ZERO
    let n = Number(v)
    let exp = 0
    while (n % 10 === 0) { n /= 10; exp++ }
    return new Decimal(exp === 0 ? v : BigInt(n), exp)
  }
  return make(v, 0, false)
}

/** A double as the shortest decimal that reads back as it, as JavaScript writes it: 0.1 is 0.1. */
export function fromDouble(x) {
  if (!Number.isFinite(x)) throw new DecimalError(`decimal cannot hold ${x}`)
  return parseDecimal(String(x))
}

export function isZero(d) {
  return d.coef === 0n
}

/**
 * As decimal.js writes it: in full from 1e-30 to below 1e21 ('-12.5', '0.001', '1000'), with an exponent beyond
 * ('1e+21', '1.25e-31'), so no decimal of a 34-digit result writes out longer than about 50 characters.
 */
export function toString(d) {
  if (d.coef === 0n) return '0'
  const neg = d.coef < 0n
  const s = (neg ? -d.coef : d.coef).toString()
  const adj = d.exp + s.length - 1
  let out
  if (adj <= -31 || adj >= 21) out = s[0] + (s.length > 1 ? '.' + s.slice(1) : '') + (adj < 0 ? 'e' : 'e+') + adj
  else if (d.exp >= 0) out = s + '0'.repeat(d.exp)
  else if (s.length > -d.exp) out = s.slice(0, s.length + d.exp) + '.' + s.slice(s.length + d.exp)
  else out = '0.' + '0'.repeat(-d.exp - s.length) + s
  return neg ? '-' + out : out
}

/** The nearest double. */
export function toDouble(d) {
  return Number(`${d.coef}e${d.exp}`)
}

/** Its whole part, toward zero, as a bigint of no more than `maxDigits` digits; null where it has more. */
export function truncToBigInt(d, maxDigits) {
  if (d.exp >= 0) {
    if (digitCount(d.coef) + d.exp > maxDigits) return null
    return d.coef * pow10(d.exp)
  }
  if (-d.exp > MAX_DIGITS) return 0n
  return d.coef / pow10(-d.exp)
}

export function neg(a) {
  return a.coef === 0n ? a : new Decimal(-a.coef, a.exp)
}

function adjusted(d) {
  return d.exp + digitCount(d.coef) - 1
}

// `small` where it lies wholly below `big`'s last digit and the 34th, else the least value of its sign there, which
// the sum rounds alike with
function standIn(small, big) {
  const below = Math.min(big.exp, adjusted(big) - PRECISION) - 2
  if (adjusted(small) >= below) return small
  return new Decimal(small.coef < 0n ? -1n : 1n, below)
}

export function add(a, b) {
  if (a.coef === 0n) return make(b.coef, b.exp, true)
  if (b.coef === 0n) return make(a.coef, a.exp, true)
  const x = adjusted(a) >= adjusted(b) ? a : standIn(a, b)
  const y = adjusted(b) >= adjusted(a) ? b : standIn(b, a)
  const e = Math.min(x.exp, y.exp)
  return make(x.coef * pow10(x.exp - e) + y.coef * pow10(y.exp - e), e, true)
}

export function sub(a, b) {
  return add(a, neg(b))
}

export function mul(a, b) {
  if (a.coef === 0n || b.coef === 0n) return ZERO
  return make(a.coef * b.coef, a.exp + b.exp, true)
}

export function div(a, b) {
  if (b.coef === 0n) throw new DecimalError('division by zero')
  if (a.coef === 0n) return ZERO
  // two digits past the 34th: the first of them decides the rounding, half up
  const k = Math.max(0, PRECISION + 2 + digitCount(b.coef) - digitCount(a.coef))
  return make(a.coef * pow10(k) / b.coef, a.exp - b.exp - k, true)
}

/** The remainder of a truncated division, with the dividend's sign, as `%` of ints has it, rounded as a result is. */
export function mod(a, b) {
  if (b.coef === 0n) throw new DecimalError('modulus by zero')
  if (a.coef === 0n) return ZERO
  const ea = adjusted(a); const eb = adjusted(b)
  if (ea < eb) return make(a.coef, a.exp, true)
  // General Decimal Arithmetic's "division impossible": the whole quotient would need more than 34 digits, as it
  // does past 35 digits of adjusted exponent and may at 34 or 35
  const impossible = () => new DecimalError('decimal remainder of a quotient past 34 digits')
  if (ea - eb > PRECISION) throw impossible()
  const e = Math.min(a.exp, b.exp)
  const ca = a.coef * pow10(a.exp - e); const cb = b.coef * pow10(b.exp - e)
  if (ea - eb >= PRECISION - 1) {
    const q = ca / cb
    if ((q < 0n ? -q : q) >= pow10(PRECISION)) throw impossible()
  }
  return make(ca % cb, e, true)
}

export function compare(a, b) {
  const sa = a.coef > 0n ? 1 : a.coef < 0n ? -1 : 0
  const sb = b.coef > 0n ? 1 : b.coef < 0n ? -1 : 0
  if (sa !== sb) return sa < sb ? -1 : 1
  if (sa === 0) return 0
  const ea = adjusted(a); const eb = adjusted(b)
  if (ea !== eb) return (ea < eb ? -1 : 1) * sa
  const e = Math.min(a.exp, b.exp)
  const ca = a.coef * pow10(a.exp - e); const cb = b.coef * pow10(b.exp - e)
  return ca < cb ? -1 : ca > cb ? 1 : 0
}

export function equals(a, b) {
  return a.coef === b.coef && a.exp === b.exp
}

export function abs(a) {
  return a.coef < 0n ? neg(a) : a
}

export function sign(a) {
  return a.coef === 0n ? ZERO : new Decimal(a.coef > 0n ? 1n : -1n, 0)
}

/** To a whole number, exactly: 'floor', 'ceil', 'trunc', or 'round', half away from zero as math.round has it. */
export function integral(a, mode) {
  if (a.exp >= 0) return a
  // under one: only which whole number it lies next to matters
  const p = -a.exp > MAX_DIGITS ? null : pow10(-a.exp)
  const q = p === null ? 0n : a.coef / p
  const r = p === null ? a.coef : a.coef % p
  let n = q
  if (r !== 0n) {
    switch (mode) {
      case 'floor': if (r < 0n) n -= 1n; break
      case 'ceil': if (r > 0n) n += 1n; break
      case 'round':
        if (p !== null && (r < 0n ? -r : r) * 2n >= p) n += r < 0n ? -1n : 1n
        break
    }
  }
  return make(n, 0, false)
}

/** Rounded to `places` digits after the point, half up, and written with exactly that many, as decimal.js's toFixed. */
export function toFixed(a, places) {
  const target = -places
  let c = a.coef
  if (a.exp > target) {
    c = a.coef * pow10(a.exp - target)
  } else if (a.exp < target) {
    const drop = target - a.exp
    if (drop > digitCount(a.coef)) {
      c = 0n
    } else {
      const p = pow10(drop)
      const q = a.coef / p; const r = a.coef % p
      c = (r < 0n ? -r : r) * 2n >= p ? q + (a.coef < 0n ? -1n : 1n) : q
    }
  }
  const negative = c < 0n || (c === 0n && a.coef < 0n)
  const s = (c < 0n ? -c : c).toString().padStart(places + 1, '0')
  const out = places > 0 ? s.slice(0, s.length - places) + '.' + s.slice(s.length - places) : s
  return negative ? '-' + out : out
}
