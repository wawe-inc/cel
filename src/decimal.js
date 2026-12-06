// Decimals of the decimal extension, as decimal.js has them, configured to 34 significant digits: a value read keeps
// its digits (100 at most), the result of arithmetic is rounded to 34 significant digits, half up, and one whose
// exponent passes 6144 is an error and one below -6176 zero. A value is coef × 10^exp, its coefficient without
// trailing zeros (zero is 0 × 10^0), so equal values are equal objects. Every operation works on integers of at most a
// few hundred digits whatever its operands: an operand too small to change a sum stands in as the least value that
// rounds alike, and a remainder whose quotient would need more than 34 digits is an error.

export class DecimalError extends Error {}

// A coefficient of no more digits than this is worked on as a number, which holds it, and what two of them make by
// adding, multiplying or dividing, exactly
const SMALL = 15

export class Decimal {
  // `digits`, how many digits the coefficient has, which comparison and arithmetic read without writing it out; `n`,
  // the coefficient as a number, where it has SMALL digits or fewer (NaN or the number where more); `big`, the
  // coefficient as a bigint, made only when `coef` is first read where `n` holds it
  constructor(big, exp, digits, n) {
    this.big = big
    this.exp = exp
    this.digits = digits
    this.n = n
  }

  get coef() {
    return this.big ??= BigInt(this.n)
  }
}

const PRECISION = 34
const MAX_DIGITS = 100
const MAX_ADJUSTED = 6144
const MIN_ADJUSTED = -6176
const ZERO = new Decimal(0n, 0, 1, 0)
const POW10 = []

function pow10(n) {
  if (n < 64) return POW10[n] ??= 10n ** BigInt(n)
  return 10n ** BigInt(n)
}

const SAFE = 2n ** 53n
const POWERS = Array.from({ length: 23 }, (_, i) => 10 ** i)

// the digits of a whole number under 2^53, above 0
function smallDigits(n) {
  let d = 1
  while (d < 16 && n >= POWERS[d]) d++
  return d
}

// n × 10^exp as make() has it, n a whole number under 2^53, not 0; `coef` is n as a bigint, where the caller has it
function makeSmall(n, exp, coef) {
  const neg = n < 0
  let m = neg ? -n : n
  if (m % 10 === 0) {
    do { m /= 10; exp++ } while (m % 10 === 0)
    coef = undefined
  }
  const digits = smallDigits(m)
  const adjusted = exp + digits - 1
  if (adjusted > MAX_ADJUSTED) throw new DecimalError('decimal overflow')
  if (adjusted < MIN_ADJUSTED) return ZERO
  return new Decimal(coef, exp, digits, neg ? -m : m)
}

// counted, as /0+$/ would backtrack through every run of zeros a long string holds
function trailingZeros(s) {
  let i = s.length
  while (i > 0 && s.charCodeAt(i - 1) === 48) i--
  return s.length - i
}

// the digits of a whole number of 16 or more, found among the powers of ten below 10^63 rather than written out
function bigDigits(c) {
  if (c >= pow10(63)) return c.toString().length
  let lo = 16; let hi = 63
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (c < pow10(mid)) hi = mid
    else lo = mid + 1
  }
  return lo
}

// coef × 10^exp without trailing zeros, within range; `round` takes it to 34 significant digits, half up, as an
// arithmetic result is: the first digit cut decides
function make(coef, exp, round) {
  if (coef === 0n) return ZERO
  if (coef > -SAFE && coef < SAFE) return makeSmall(Number(coef), exp, coef)
  const neg = coef < 0n
  let c = neg ? -coef : coef
  let digits = bigDigits(c)
  if (round && digits > PRECISION) {
    const p = pow10(digits - PRECISION)
    const cut = c % p
    c /= p
    exp += digits - PRECISION
    digits = PRECISION
    if (cut * 2n >= p) {
      c += 1n
      if (c === pow10(PRECISION)) { c = pow10(PRECISION - 1); exp += 1 }
    }
  }
  // without its trailing zeros: sixteen at a time, then the fewer left in halves
  if (c % 10n === 0n) {
    let zeros = 0
    while (c % 10000000000000000n === 0n) { c /= 10000000000000000n; zeros += 16 }
    if (c % 100000000n === 0n) { c /= 100000000n; zeros += 8 }
    if (c % 10000n === 0n) { c /= 10000n; zeros += 4 }
    if (c % 100n === 0n) { c /= 100n; zeros += 2 }
    if (c % 10n === 0n) { c /= 10n; zeros += 1 }
    digits -= zeros
    exp += zeros
  }
  if (digits > MAX_DIGITS) throw new DecimalError(`a decimal of more than ${MAX_DIGITS} significant digits`)
  const adjusted = exp + digits - 1
  if (adjusted > MAX_ADJUSTED) throw new DecimalError('decimal overflow')
  if (adjusted < MIN_ADJUSTED) return ZERO
  const n = digits <= SMALL ? Number(c) : NaN
  return new Decimal(neg ? -c : c, exp, digits, neg ? -n : n)
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/

/** A decimal written in digits, with a point and an exponent if it likes ('-12.5', '1e3'), exactly; null where it is none. */
export function parseDecimal(s) {
  return plain(s) ?? parseWritten(s)
}

// '-1234.5', '0.887061242473197239': a sign, digits and a point, of twice SMALL significant digits at most, as an amount
// or a ratio is written, read with arithmetic on two numbers, which hold SMALL digits each exactly; undefined for any
// other form
function plain(s) {
  const n = s.length
  if (n === 0 || n > 4 * SMALL) return undefined
  let i = 0
  const sign = s.charCodeAt(0)
  if (sign === 45 || sign === 43) i = 1
  // the significant digits, from the first that is not 0: the first SMALL in `high`, the rest in `low`
  let high = 0
  let low = 0
  let lows = 0
  let significant = 0
  let zeros = 0
  let digits = 0
  let fraction = -1
  for (; i < n; i++) {
    const c = s.charCodeAt(i)
    if (c >= 48 && c <= 57) {
      digits++
      if (fraction >= 0) fraction++
      if (c === 48) {
        if (significant === 0) continue
        zeros++
      } else {
        zeros = 0
      }
      if (++significant <= SMALL) high = high * 10 + (c - 48)
      else if (significant <= 2 * SMALL) { low = low * 10 + (c - 48); lows++ }
      else return undefined
    } else if (c === 46 && fraction < 0) {
      fraction = 0
    } else {
      return undefined
    }
  }
  if (digits === 0) return undefined
  if (significant === 0) return ZERO
  // without its trailing zeros
  if (zeros > lows) {
    high /= POWERS[zeros - lows]
    low = 0
    lows = 0
  } else if (zeros > 0) {
    low /= POWERS[zeros]
    lows -= zeros
  }
  const exp = (fraction > 0 ? -fraction : 0) + zeros
  if (lows === 0) return new Decimal(undefined, exp, significant - zeros, sign === 45 ? -high : high)
  const coef = BigInt(high) * pow10(lows) + BigInt(low)
  return new Decimal(sign === 45 ? -coef : coef, exp, significant - zeros, NaN)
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
  // an int a double holds exactly loses its trailing zeros by arithmetic on a number; one that comes to a number this
  // small is one, as no int of 2^53 or more does
  let n = Number(v)
  if (n > -1e15 && n < 1e15) {
    if (n === 0) return ZERO
    let exp = 0
    while (n % 10 === 0) { n /= 10; exp++ }
    return new Decimal(exp === 0 ? v : undefined, exp, smallDigits(n < 0 ? -n : n), n)
  }
  return make(v, 0, false)
}

/** A double as the shortest decimal that reads back as it, as JavaScript writes it: 0.1 is 0.1. */
export function fromDouble(x) {
  if (!Number.isFinite(x)) throw new DecimalError(`decimal cannot hold ${x}`)
  return parseDecimal(String(x))
}

export function isZero(d) {
  return d.n === 0
}

// -1, 0 or 1
function signOf(d) {
  if (d.digits <= SMALL) return d.n > 0 ? 1 : d.n < 0 ? -1 : 0
  return d.coef > 0n ? 1 : -1
}

/**
 * As decimal.js writes it: in full from 1e-30 to below 1e21 ('-12.5', '0.001', '1000'), with an exponent beyond
 * ('1e+21', '1.25e-31'), so no decimal of a 34-digit result writes out longer than about 50 characters.
 */
export function toString(d) {
  if (d.n === 0) return '0'
  const neg = signOf(d) < 0
  const s = d.digits <= SMALL ? String(neg ? -d.n : d.n) : (neg ? -d.coef : d.coef).toString()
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
  return Number(`${d.digits <= SMALL ? d.n : d.coef}e${d.exp}`)
}

/** Its whole part, toward zero, as a bigint of no more than `maxDigits` digits; null where it has more. */
export function truncToBigInt(d, maxDigits) {
  if (d.exp >= 0) {
    if (d.digits + d.exp > maxDigits) return null
    return d.coef * pow10(d.exp)
  }
  if (-d.exp > MAX_DIGITS) return 0n
  return d.coef / pow10(-d.exp)
}

export function neg(a) {
  return a.n === 0 ? a : new Decimal(a.big === undefined ? undefined : -a.big, a.exp, a.digits, -a.n)
}

function adjusted(d) {
  return d.exp + d.digits - 1
}

// `small` where it lies wholly below `big`'s last digit and the 34th, else the least value of its sign there, which
// the sum rounds alike with
function standIn(small, big) {
  const below = Math.min(big.exp, adjusted(big) - PRECISION) - 2
  if (adjusted(small) >= below) return small
  return new Decimal(undefined, below, 1, signOf(small))
}

export function add(a, b) {
  if (a.n === 0) return make(b.coef, b.exp, true)
  if (b.n === 0) return make(a.coef, a.exp, true)
  // lined up on the lower exponent, each of SMALL digits at most: no stand-in, and the sum as a number exactly
  const low = Math.min(a.exp, b.exp)
  if (a.digits + a.exp - low <= SMALL && b.digits + b.exp - low <= SMALL) {
    const sum = a.n * POWERS[a.exp - low] + b.n * POWERS[b.exp - low]
    return sum === 0 ? ZERO : makeSmall(sum, low)
  }
  const x = adjusted(a) >= adjusted(b) ? a : standIn(a, b)
  const y = adjusted(b) >= adjusted(a) ? b : standIn(b, a)
  const e = Math.min(x.exp, y.exp)
  return make(x.coef * pow10(x.exp - e) + y.coef * pow10(y.exp - e), e, true)
}

export function sub(a, b) {
  return add(a, neg(b))
}

export function mul(a, b) {
  if (a.n === 0 || b.n === 0) return ZERO
  if (a.digits + b.digits <= SMALL) return makeSmall(a.n * b.n, a.exp + b.exp)
  return make(a.coef * b.coef, a.exp + b.exp, true)
}

export function div(a, b) {
  if (b.n === 0) throw new DecimalError('division by zero')
  if (a.n === 0) return ZERO
  // a quotient that is whole, of numbers that hold the coefficients, is all of it: nothing is left to round
  if (a.digits <= SMALL && b.digits <= SMALL && a.n % b.n === 0) return makeSmall(a.n / b.n, a.exp - b.exp)
  // two digits past the 34th: the first of them decides the rounding, half up
  const k = Math.max(0, PRECISION + 2 + b.digits - a.digits)
  return make(a.coef * pow10(k) / b.coef, a.exp - b.exp - k, true)
}

/** The remainder of a truncated division, with the dividend's sign, as `%` of ints has it, rounded as a result is. */
export function mod(a, b) {
  if (b.n === 0) throw new DecimalError('modulus by zero')
  if (a.n === 0) return ZERO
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
  const sa = signOf(a)
  const sb = signOf(b)
  if (sa !== sb) return sa < sb ? -1 : 1
  if (sa === 0) return 0
  const ea = adjusted(a); const eb = adjusted(b)
  if (ea !== eb) return (ea < eb ? -1 : 1) * sa
  // of one adjusted exponent, lined up they have as many digits as the longer: SMALL at most, numbers hold them
  if (a.digits <= SMALL && b.digits <= SMALL) {
    const d = a.digits - b.digits
    const x = d < 0 ? a.n * POWERS[-d] : a.n
    const y = d > 0 ? b.n * POWERS[d] : b.n
    return x < y ? -1 : x > y ? 1 : 0
  }
  const e = Math.min(a.exp, b.exp)
  const ca = a.coef * pow10(a.exp - e); const cb = b.coef * pow10(b.exp - e)
  return ca < cb ? -1 : ca > cb ? 1 : 0
}

export function equals(a, b) {
  return a.exp === b.exp && a.digits === b.digits && (a.digits <= SMALL ? a.n === b.n : a.coef === b.coef)
}

export function abs(a) {
  return signOf(a) < 0 ? neg(a) : a
}

export function sign(a) {
  return a.n === 0 ? ZERO : new Decimal(undefined, 0, 1, signOf(a))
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
    if (drop > a.digits) {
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
