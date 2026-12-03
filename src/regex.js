// Regular expressions as cel-spec has them: RE2's syntax and its guarantee, a match found in time linear in the
// string, whatever the pattern. A pattern compiles to a program of a few instructions a node, which a Pike VM runs over
// the string's code points with every thread at once, so no input makes it backtrack. A call is charged its program, and
// each step the instructions it visits, so the cost limit stops a long string against a large pattern as it goes.
//
// What RE2 refuses is refused: backreferences, lookaround, possessive and atomic forms, and repeats whose nested counts
// multiply past 1000. A Unicode class (\p{Greek}), and any class under (?i), is tested by a JavaScript RegExp of that
// one class against one code point, which nothing can make backtrack.

export class RegexError extends Error {}

const MAX_REPEAT = 1000
const MAX_DEPTH = 1000
export const MAX_PROGRAM = 10_000

// instructions
const CHAR = 0, CLASS = 1, ANY = 2, SPLIT = 3, JMP = 4, ASSERT = 5, MATCH = 6, SAVE = 7

const PERL = {
  d: [[0x30, 0x39]],
  s: [[0x09, 0x0a], [0x0c, 0x0d], [0x20, 0x20]],
  w: [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]],
}

const POSIX = {
  alnum: [[0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a]], alpha: [[0x41, 0x5a], [0x61, 0x7a]], ascii: [[0x00, 0x7f]],
  blank: [[0x09, 0x09], [0x20, 0x20]], cntrl: [[0x00, 0x1f], [0x7f, 0x7f]], digit: [[0x30, 0x39]],
  graph: [[0x21, 0x7e]], lower: [[0x61, 0x7a]], print: [[0x20, 0x7e]],
  punct: [[0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e]], space: [[0x09, 0x0d], [0x20, 0x20]],
  upper: [[0x41, 0x5a]], word: [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]], xdigit: [[0x30, 0x39], [0x41, 0x46], [0x61, 0x66]],
}

const ESCAPES = { a: 7, f: 12, t: 9, n: 10, r: 13, v: 11 }

// the names \p{…} takes, as RE2 has them: general categories, and scripts by their long names, which JavaScript
// writes Script=Greek and also takes by four-letter codes that only these long names look like
const CATEGORIES = new Set('C Cc Cf Co Cs L Ll Lm Lo Lt Lu M Mc Me Mn N Nd Nl No P Pc Pd Pe Pf Pi Po Ps S Sc Sk Sm So Z Zl Zp Zs'.split(' '))
const FOUR_LETTER_SCRIPTS = new Set(['Ahom', 'Cham', 'Kawi', 'Lisu', 'Miao', 'Modi', 'Newa', 'Thai', 'Toto'])
const NOT_SCRIPTS = new Set(['Unknown', 'Katakana_Or_Hiragana'])

function isWord(cp) {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || cp === 0x5f || (cp >= 0x61 && cp <= 0x7a)
}

const isHex = (cp) => (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66)

function single(s) {
  const cp = s.codePointAt(0)
  return s.length === (cp > 0xffff ? 2 : 1) ? cp : -1
}

// Unicode's simple case folding puts a few code points with letters that upper- and lower-casing never lead to (k
// with the Kelvin sign, s with ſ): each is reached from where its own casing leads
const REACHED_FROM = new Map()
for (const cp of [
  0xb5, 0x17f, 0x1c5, 0x1c8, 0x1cb, 0x1f2, 0x345, 0x3c2, 0x3d0, 0x3d1, 0x3d5, 0x3d6, 0x3f0, 0x3f1, 0x3f4, 0x3f5,
  0x1c80, 0x1c81, 0x1c82, 0x1c83, 0x1c84, 0x1c85, 0x1c86, 0x1c87, 0x1c88, 0x1e9b, 0x1e9e, 0x1f88, 0x1f89, 0x1f8a,
  0x1f8b, 0x1f8c, 0x1f8d, 0x1f8e, 0x1f8f, 0x1f98, 0x1f99, 0x1f9a, 0x1f9b, 0x1f9c, 0x1f9d, 0x1f9e, 0x1f9f, 0x1fa8,
  0x1fa9, 0x1faa, 0x1fab, 0x1fac, 0x1fad, 0x1fae, 0x1faf, 0x1fbc, 0x1fbe, 0x1fcc, 0x1ffc, 0x2126, 0x212a, 0x212b,
]) {
  const s = String.fromCodePoint(cp)
  for (const to of [single(s.toLowerCase()), single(s.toUpperCase())]) {
    if (to !== -1 && to !== cp) REACHED_FROM.set(to, [...(REACHED_FROM.get(to) ?? []), cp])
  }
}

// the code points (?i) matches for `cp`, which simple case folding holds the same; the dotless ı folds only in Turkish
function orbit(cp) {
  const out = [cp]
  if (cp === 0x131) return out
  for (let k = 0; k < out.length; k++) {
    const s = String.fromCodePoint(out[k])
    for (const o of [single(s.toLowerCase()), single(s.toUpperCase()), ...(REACHED_FROM.get(out[k]) ?? [])]) {
      if (o !== -1 && !out.includes(o)) out.push(o)
    }
  }
  return out
}

// ranges sorted, with those that overlap or touch made one
function merge(ranges) {
  const sorted = ranges.map(r => [r[0], r[1]]).sort((a, b) => a[0] - b[0])
  const out = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push(r)
  }
  return out
}

function complement(ranges) {
  const out = []
  let next = 0
  for (const [lo, hi] of merge(ranges)) {
    if (lo > next) out.push([next, lo - 1])
    next = hi + 1
  }
  if (next <= 0x10ffff) out.push([next, 0x10ffff])
  return out
}

const hex = (cp) => `\\u{${cp.toString(16)}}`
const rangesSource = (ranges) => ranges.map(([lo, hi]) => lo === hi ? hex(lo) : `${hex(lo)}-${hex(hi)}`).join('')

// the ASCII code points of `ranges` and every code point that folds to one of them
function foldAscii(ranges) {
  const out = []
  for (const [lo, hi] of merge(ranges)) for (let cp = lo; cp <= hi; cp++) for (const o of ASCII_ORBITS[cp]) out.push([o, o])
  return merge(out)
}

const ASCII_ORBITS = Array.from({ length: 0x80 }, (_, cp) => orbit(cp))

// A class of `ranges`, which (?i) folds, `closed` ranges, folded already, and Unicode classes in `props`. What folds
// beyond ASCII, or is a Unicode class, a RegExp of the whole class tells; the ranges answer for what they hold first.
// The Unicode classes go first: after a range, JavaScriptCore takes milliseconds to build and test such a RegExp.
function classNode(ranges, closed, props, negated, fold) {
  if (fold && ranges.every(r => r[1] < 0x80)) {
    closed = [...closed, ...foldAscii(ranges)]
    ranges = []
  }
  const all = merge([...ranges, ...closed])
  const re = props.length > 0 || (fold && ranges.length > 0)
    ? new RegExp(`^[${negated ? '^' : ''}${[...new Set(props)].join('')}${rangesSource(all)}]$`, fold ? 'iv' : 'v')
    : null
  return { t: 'class', ranges: all, negated, re, size: 1 }
}

// The program a node compiles to is sized as it is built, so a pattern too large is refused before any of it is
// generated, and a repeat of what compiles to nothing generates nothing however often it repeats
const EMPTY = { t: 'empty', size: 0 }

function cat(parts) {
  if (parts.length === 0) return EMPTY
  if (parts.length === 1) return parts[0]
  return sized({ t: 'cat', parts, emit: parts.filter(p => p.size > 0), size: sum(parts) })
}

function alt(parts) {
  if (parts.length === 1) return parts[0]
  return sized({ t: 'alt', parts, size: sum(parts) + 2 * (parts.length - 1) })
}

function repeat(node, min, max, counted, lazy) {
  const s = node.size
  const size = s === 0 ? 0 : min * s + (max === Infinity ? s + 2 : (max - min) * (s + 1))
  return sized({ t: 'repeat', node, min, max, counted, lazy, size })
}

function sized(node) {
  if (node.size > MAX_PROGRAM) throw new RegexError('invalid regular expression: too large')
  return node
}

const sum = (parts) => parts.reduce((n, p) => n + p.size, 0)

// Whether a counted repeat keeps within `n` copies of what it holds, its nested counts dividing n down, as RE2 checks
function repeatValid(node, n) {
  if (node.t === 'repeat' && node.counted) {
    let m = node.max
    if (m === 0) return true
    if (m === Infinity) m = node.min
    if (m > n) return false
    if (m > 0) n = Math.floor(n / m)
  }
  if (node.t === 'repeat' || node.t === 'capture') return repeatValid(node.node, n)
  if (node.t === 'cat' || node.t === 'alt') return node.parts.every(p => repeatValid(p, n))
  return true
}

function parse(pattern) {
  const cps = Array.from(pattern, c => c.codePointAt(0))
  let i = 0
  let depth = 0
  let groups = 0
  const orbits = new Map()
  const fail = (why) => { throw new RegexError(`invalid regular expression: ${why}`) }
  const is = (ch, k = 0) => cps[i + k] === ch.codePointAt(0)
  const show = (from, to) => { const s = String.fromCodePoint(...cps.slice(from, Math.min(to, from + 32))); return to - from > 32 ? `${s}…` : s }
  let lastPosix = -1
  for (let k = cps.length - 2; k >= 0; k--) if (cps[k] === 0x3a && cps[k + 1] === 0x5d) { lastPosix = k; break }

  // flags a group sets, (?i), hold to its end, across the alternatives after them
  function alternation(outer) {
    const flags = { ...outer }
    const parts = [sequence(flags)]
    while (is('|')) { i++; parts.push(sequence(flags)) }
    return alt(parts)
  }

  // A repeat takes what was last written before it, past flags set and empty \Q\E, as RE2 has it; never a repeat
  function sequence(flags) {
    const parts = []
    let repeated = false
    while (i < cps.length && !is('|') && !is(')')) {
      const c = repeatAt()
      if (c !== null) {
        if (repeated) fail('a repeat of a repeat')
        if (parts.length === 0) fail(`a repeat of nothing at ${i}`)
        parts.push(quantified(parts.pop(), c, flags))
        repeated = true
        continue
      }
      repeated = false
      if (is('(') && is('?', 1)) {
        const start = i
        const kind = groupFlags(flags)
        if (kind === ')') continue
        if (kind === ':') { parts.push(group(flags, start, true)); continue }
      }
      const a = atom(flags)
      if (Array.isArray(a)) parts.push(...a)
      else parts.push(a)
    }
    return cat(parts)
  }

  // At `(?`: the flags (?i) or (?i:…) set, `:` or `)` as one of them ends, the flags then holding for the rest of
  // the group or within the new one; null where `(?` opens a group of another kind
  function groupFlags(flags) {
    let k = 2
    const changes = []
    let on = true
    let sawFlag = false
    for (;;) {
      const c = cps[i + k] === undefined ? '' : String.fromCodePoint(cps[i + k])
      if (c === ':' || c === ')') {
        if (!on && !sawFlag) fail(`an unknown group flag in ${show(i, i + k + 1)}`)
        if (c === ':') return ':'
        for (const [f, v] of changes) flags[f] = v
        i += k + 1
        return ')'
      }
      if (c === '-') {
        if (!on) fail(`an unknown group flag in ${show(i, i + k + 1)}`)
        on = false
        sawFlag = false
      } else if (c !== '' && 'imsU'.includes(c)) {
        changes.push([c, on])
        sawFlag = true
      } else if (k === 2) {
        return null
      } else {
        fail(`an unknown group flag in ${show(i, i + k + 1)}`)
      }
      k++
    }
  }

  // a group at `start`: (…), (?P<name>…), (?<name>…), or (?flags:…) where groupFlags() found one
  function group(flags, start, flagged) {
    i = start + 1
    let inner = flags
    // a group of its own, numbered in the order it opens, unless it only sets flags or is (?:…)
    let index = 0
    if (flagged) {
      inner = { ...flags }
      let on = true
      for (i++; !is(':'); i++) {
        if (is('-')) on = false
        else inner[String.fromCodePoint(cps[i])] = on
      }
      i++
    } else if (is('?')) {
      if (is('P', 1) && is('<', 2)) { i += 3; name(); index = ++groups }
      else if (is('<', 1) && !is('=', 2) && !is('!', 2)) { i += 2; name(); index = ++groups }
      else if (is('=', 1) || is('!', 1) || (is('<', 1) && (is('=', 2) || is('!', 2)))) fail('lookaround, which RE2 does not take')
      else if (is('>', 1)) fail('an atomic group, which RE2 does not take')
      else fail(`an unknown group ${show(start, start + 3)}`)
    } else {
      index = ++groups
    }
    if (++depth > MAX_DEPTH) fail(`groups nested more than ${MAX_DEPTH} deep`)
    const node = alternation(inner)
    depth--
    if (!is(')')) fail('a missing )')
    i++
    return index === 0 ? node : sized({ t: 'capture', index, node, size: node.size + 2 })
  }

  function name() {
    const start = i
    while (i < cps.length && isWord(cps[i])) i++
    if (i === start || !is('>')) fail(`a bad group name ${show(start, i + 1)}`)
    i++
  }

  // {n}, {n,} or {n,m} at `i`, as RE2 reads one: null where there is none, and `{` stands for itself
  function counts() {
    let k = i + 1
    const int = () => {
      const from = k
      while (cps[k] >= 0x30 && cps[k] <= 0x39) k++
      if (k === from || (k - from > 1 && cps[from] === 0x30)) return null
      return k - from > 8 ? Infinity : Number(String.fromCodePoint(...cps.slice(from, k)))
    }
    const min = int()
    if (min === null) return null
    let max = min
    if (cps[k] === 0x2c) {
      k++
      if (cps[k] === 0x7d) max = Infinity
      else if ((max = int()) === null) return null
    }
    if (cps[k] !== 0x7d) return null
    return { min, max, counted: true, end: k + 1 }
  }

  // the repeat at `i`, as { min, max, counted, end }, or null where there is none
  function repeatAt() {
    if (is('*')) return { min: 0, max: Infinity, counted: false, end: i + 1 }
    if (is('+')) return { min: 1, max: Infinity, counted: false, end: i + 1 }
    if (is('?')) return { min: 0, max: 1, counted: false, end: i + 1 }
    return is('{') ? counts() : null
  }

  function quantified(node, { min, max, counted, end }, flags) {
    if (counted && (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT))) fail(`a repeat count above ${MAX_REPEAT}`)
    if (max < min) fail('a repeat count whose maximum is below its minimum')
    i = end
    // a lazy repeat, or a greedy one under (?U), tries the fewest first: which match is found, not whether one is
    const lazy = is('?')
    if (lazy) i++
    const r = repeat(node, min, max, counted, lazy !== (flags.U === true))
    if (counted && (min >= 2 || max >= 2) && !repeatValid(r, MAX_REPEAT)) fail(`repeats whose counts multiply past ${MAX_REPEAT}`)
    return r
  }

  function atom(flags) {
    const c = String.fromCodePoint(cps[i])
    switch (c) {
      case '(': return group(flags, i, false)
      case '[': return bracket(flags)
      case '.': i++; return { t: 'any', newline: flags.s === true, size: 1 }
      case '^': i++; return { t: 'assert', kind: flags.m ? 'bol' : 'bot', size: 1 }
      case '$': i++; return { t: 'assert', kind: flags.m ? 'eol' : 'eot', size: 1 }
      case '\\': return escapeNode(flags)
    }
    i++
    return literal(cps[i - 1], flags)
  }

  function literal(cp, flags) {
    if (!flags.i) return { t: 'char', cp, size: 1 }
    let o = orbits.get(cp)
    if (o === undefined) orbits.set(cp, o = orbit(cp))
    return o.length === 1 ? { t: 'char', cp, size: 1 } : classNode([], o.map(c => [c, c]), [], false, false)
  }

  function escapeNode(flags) {
    const e = escape(false)
    switch (e.t) {
      case 'char': return literal(e.cp, flags)
      case 'perl': return classNode(e.ranges, [], [], e.negated, flags.i === true)
      case 'prop': return classNode([], [], [e.source], false, flags.i === true)
      case 'quote': return e.cps.map(cp => literal(cp, flags))
      default: return e
    }
  }

  // What \… at `i` stands for: a code point, a Perl class, a Unicode class, quoted text or an assertion (the last
  // two outside a class only)
  function escape(inClass) {
    i++
    if (i >= cps.length) fail('a trailing \\')
    const c = String.fromCodePoint(cps[i])
    i++
    if (Object.hasOwn(ESCAPES, c)) return { t: 'char', cp: ESCAPES[c] }
    if (c === 'x') return { t: 'char', cp: hexEscape() }
    if (c >= '0' && c <= '7') {
      if (c !== '0' && !(cps[i] >= 0x30 && cps[i] <= 0x37)) fail(`a backreference \\${c}, which RE2 does not take`)
      let v = c.codePointAt(0) - 0x30
      for (let k = 0; k < 2 && cps[i] >= 0x30 && cps[i] <= 0x37; k++) v = v * 8 + (cps[i++] - 0x30)
      return { t: 'char', cp: v }
    }
    const perl = PERL[c.toLowerCase()]
    if (perl !== undefined) return { t: 'perl', ranges: perl, negated: c !== c.toLowerCase() }
    if (c === 'p' || c === 'P') return unicodeClass(c === 'P')
    if (!inClass) {
      if (c === 'A') return { t: 'assert', kind: 'bot', size: 1 }
      if (c === 'z') return { t: 'assert', kind: 'eot', size: 1 }
      if (c === 'b') return { t: 'assert', kind: 'word', size: 1 }
      if (c === 'B') return { t: 'assert', kind: 'notword', size: 1 }
      if (c === 'Q') {
        const from = i
        while (i < cps.length && !(is('\\') && is('E', 1))) i++
        const quoted = cps.slice(from, i)
        if (i < cps.length) i += 2
        return { t: 'quote', cps: quoted }
      }
    }
    // ASCII punctuation stands for itself; RE2 gives a letter, a digit or any other code point no meaning
    const cp = c.codePointAt(0)
    if (cp >= 0x80 || /[A-Za-z0-9]/.test(c)) fail(`an unknown escape \\${c}`)
    return { t: 'char', cp }
  }

  // \x41 or \x{41}: two hex digits, or any number in braces up to the last code point
  function hexEscape() {
    let v = 0
    if (is('{')) {
      const from = ++i
      while (i < cps.length && isHex(cps[i])) {
        v = v * 16 + parseInt(String.fromCodePoint(cps[i]), 16)
        if (v > 0x10ffff) fail('a hex escape past the last code point')
        i++
      }
      if (i === from || !is('}')) fail('a bad hex escape')
      i++
      return v
    }
    if (!isHex(cps[i] ?? 0) || !isHex(cps[i + 1] ?? 0)) fail('a hex escape of other than two digits')
    v = parseInt(String.fromCodePoint(cps[i], cps[i + 1]), 16)
    i += 2
    return v
  }

  function unicodeClass(negated) {
    let from = i
    let to
    if (is('{')) {
      from = ++i
      while (i < cps.length && i - from <= 64 && !is('}')) i++
      if (!is('}')) fail('a bad Unicode class name')
      to = i++
    } else {
      if (i >= cps.length) fail('a missing Unicode class name')
      to = ++i
    }
    let name = String.fromCodePoint(...cps.slice(from, to))
    if (name.startsWith('^')) { negated = !negated; name = name.slice(1) }
    let property = null
    if (name === 'Any') property = 'Any'
    else if (CATEGORIES.has(name)) property = name
    else if (/^[A-Z][A-Za-z]*(?:_[A-Z][a-z]*)*$/.test(name) && !NOT_SCRIPTS.has(name) && (name.length !== 4 || FOUR_LETTER_SCRIPTS.has(name))) {
      try { new RegExp(`\\p{Script=${name}}`, 'u'); property = `Script=${name}` } catch { /* none of that name */ }
    }
    if (property === null) fail(`an unknown Unicode class '${show(from, to)}'`)
    return { t: 'prop', source: `\\${negated ? 'P' : 'p'}{${property}}` }
  }

  function bracket(flags) {
    i++
    let negated = false
    if (is('^')) { negated = true; i++ }
    const ranges = []
    const closed = []
    const props = []
    // a class within this one, as [:alpha:] or \W: a negated one is the code points outside it, under (?i) outside it
    // folded, as RE2 has it, which leaves nothing in it to fold
    const add = (rs, not) => {
      if (!not) ranges.push(...rs)
      else closed.push(...complement(flags.i ? foldAscii(rs) : rs))
    }
    let first = true
    while (i < cps.length && (first || !is(']'))) {
      first = false
      // [:alpha:] where a :] follows; where none does, [ stands for itself
      if (is('[') && is(':', 1) && lastPosix >= i + 2) {
        const from = i + 2
        let end = from
        while (end - from <= 8 && !(cps[end] === 0x3a && cps[end + 1] === 0x5d)) end++
        let posix = String.fromCodePoint(...cps.slice(from, Math.min(end, from + 9)))
        const not = posix.startsWith('^')
        if (not) posix = posix.slice(1)
        if (end - from > 8 || !Object.hasOwn(POSIX, posix)) fail(`an unknown POSIX class '${show(from, end)}'`)
        i = end + 2
        add(POSIX[posix], not)
        continue
      }
      let lo
      if (is('\\')) {
        const e = escape(true)
        if (e.t === 'perl') { add(e.ranges, e.negated); continue }
        if (e.t === 'prop') { props.push(e.source); continue }
        lo = e.cp
      } else {
        lo = cps[i++]
      }
      let hi = lo
      if (is('-') && i + 1 < cps.length && !is(']', 1)) {
        i++
        if (is('\\')) {
          const e = escape(true)
          if (e.t !== 'char') fail('a range that ends in a class')
          hi = e.cp
        } else hi = cps[i++]
        if (hi < lo) fail('a range out of order')
      }
      add([[lo, hi]], false)
    }
    if (!is(']')) fail('a missing ]')
    i++
    return classNode(ranges, closed, props, negated, flags.i === true)
  }

  const tree = alternation({})
  if (i < cps.length) fail(is(')') ? 'an unopened )' : `an unexpected '${String.fromCodePoint(cps[i])}'`)
  return { tree, groups }
}

function inRanges(ranges, cp) {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cp < ranges[mid][0]) hi = mid - 1
    else if (cp > ranges[mid][1]) lo = mid + 1
    else return true
  }
  return false
}

function classHas(node, cp) {
  if (inRanges(node.ranges, cp)) return !node.negated
  return node.re === null ? node.negated : node.re.test(String.fromCodePoint(cp))
}

// whether a node may match the empty string
function nullable(node) {
  switch (node.t) {
    case 'empty': case 'assert': return true
    case 'cat': return node.parts.every(nullable)
    case 'alt': return node.parts.some(nullable)
    case 'repeat': return node.min === 0 || nullable(node.node)
    case 'capture': return nullable(node.node)
    default: return false
  }
}

// tree → program of [op, a, b] instructions, as many as the tree's size counted; with `captures`, each group's bounds
// saved as it is entered and left, else none (matches() asks only whether there is a match)
function compileProgram(tree, captures) {
  const prog = []
  const emit = (op, a, b) => prog.push([op, a, b]) - 1
  function gen(node) {
    switch (node.t) {
      case 'char': emit(CHAR, node.cp); return
      case 'class': emit(CLASS, node); return
      case 'any': emit(ANY, node.newline); return
      case 'assert': emit(ASSERT, node.kind); return
      case 'cat': for (const p of node.emit) gen(p); return
      case 'capture':
        if (captures) emit(SAVE, 2 * node.index)
        gen(node.node)
        if (captures) emit(SAVE, 2 * node.index + 1)
        return
      case 'alt': {
        const jumps = []
        for (let k = 0; k < node.parts.length - 1; k++) {
          const split = emit(SPLIT, 0, 0)
          prog[split][1] = prog.length
          gen(node.parts[k])
          jumps.push(emit(JMP, 0))
          prog[split][2] = prog.length
        }
        gen(node.parts[node.parts.length - 1])
        for (const j of jumps) prog[j][1] = prog.length
        return
      }
      case 'repeat': {
        if (node.size === 0) return
        // a split tries its first branch first: the body for a greedy repeat, the way out for a lazy one
        const [into, out] = node.lazy ? [2, 1] : [1, 2]
        // as Go's regexp compiles them, so a match prefers what Go's does: x{n,} as n - 1 copies and x+, and x* of
        // an x that may match nothing as (x+)? (golang.org/issue/46123)
        const plus = () => {
          const top = prog.length
          gen(node.node)
          const back = emit(SPLIT, 0, 0)
          prog[back][into] = top
          prog[back][out] = prog.length
        }
        if (node.max === Infinity && node.min > 0) {
          for (let k = 1; k < node.min; k++) gen(node.node)
          plus()
        } else if (node.max === Infinity && nullable(node.node)) {
          const split = emit(SPLIT, 0, 0)
          prog[split][into] = prog.length
          plus()
          prog[split][out] = prog.length
        } else if (node.max === Infinity) {
          const split = emit(SPLIT, 0, 0)
          prog[split][into] = prog.length
          gen(node.node)
          emit(JMP, split)
          prog[split][out] = prog.length
        } else {
          for (let k = 0; k < node.min; k++) gen(node.node)
          const splits = []
          for (let k = node.min; k < node.max; k++) {
            const split = emit(SPLIT, 0, 0)
            prog[split][into] = prog.length
            splits.push(split)
            gen(node.node)
          }
          for (const s of splits) prog[s][out] = prog.length
        }
      }
    }
  }
  gen(tree)
  emit(MATCH)
  return prog
}

/** A pattern's program, with its groups' bounds saved where `captures` asks, and their count as `groups`. Throws RegexError. */
export function compilePattern(pattern, captures = false) {
  const { tree, groups } = parse(pattern)
  const prog = compileProgram(tree, captures)
  prog.groups = groups
  return prog
}

/**
 * Whether the pattern of `prog` matches anywhere in `s`, as RE2's partial match: every thread run at once over the
 * code points. The call is charged its program, which compiling and the first step are bounded by, and each step the
 * threads it runs and the instructions it visits finding the next.
 */
export function regexMatch(prog, s, charge) {
  charge(prog.length)
  const cps = Array.from(s, c => c.codePointAt(0))
  const seen = new Int32Array(prog.length)
  const stack = []
  let stamp = 0
  let visited = 0

  // the threads `pc` leads to at position `at` without reading a code point; true where one matches
  function add(list, pc, at) {
    stack.push(pc)
    while (stack.length > 0) {
      const p = stack.pop()
      if (seen[p] === stamp) continue
      seen[p] = stamp
      visited++
      const [op, a, b] = prog[p]
      switch (op) {
        case MATCH: stack.length = 0; return true
        case JMP: stack.push(a); break
        case SPLIT: stack.push(b, a); break
        case ASSERT: if (holds(a, at)) stack.push(p + 1); break
        default: list.push(p)
      }
    }
    return false
  }

  function holds(kind, at) {
    const before = at > 0 ? cps[at - 1] : -1
    const after = at < cps.length ? cps[at] : -1
    switch (kind) {
      case 'bot': return at === 0
      case 'eot': return at === cps.length
      case 'bol': return at === 0 || before === 10
      case 'eol': return at === cps.length || after === 10
      case 'word': return isWord(before) !== isWord(after)
      default: return isWord(before) === isWord(after)
    }
  }

  // a match may begin at any code point: each step adds a thread at the program's start
  let current = []
  let next = []
  stamp++
  if (add(current, 0, 0)) return true
  for (let at = 0; at < cps.length; at++) {
    charge(1 + current.length + visited)
    visited = 0
    const cp = cps[at]
    stamp++
    next.length = 0
    for (const p of current) {
      const [op, a] = prog[p]
      const takes = op === CHAR ? cp === a : op === CLASS ? classHas(a, cp) : op === ANY ? (a || cp !== 10) : false
      if (takes && add(next, p + 1, at + 1)) return true
    }
    if (add(next, 0, at + 1)) return true
    const swap = current
    current = next
    next = swap
  }
  return false
}

function holdsAt(kind, cps, at) {
  const before = at > 0 ? cps[at - 1] : -1
  const after = at < cps.length ? cps[at] : -1
  switch (kind) {
    case 'bot': return at === 0
    case 'eot': return at === cps.length
    case 'bol': return at === 0 || before === 10
    case 'eol': return at === cps.length || after === 10
    case 'word': return isWord(before) !== isWord(after)
    default: return isWord(before) === isWord(after)
  }
}

/**
 * The leftmost match of a program compiled with captures, searched for from code point `from`, and among those
 * starting there the one Go's regexp prefers, the threads run in the order their branches are tried: the bounds of
 * the match and of each group, as code point offsets (-1 for a group it did not take), or null. Each step is charged
 * as matches() charges it, and each group's bounds copied the length copied.
 */
function search(prog, cps, from, charge) {
  charge(prog.length)
  const width = 2 * (prog.groups + 1)
  const seen = new Int32Array(prog.length)
  const stack = []
  let stamp = 0
  let visited = 0

  // the threads `pc` leads to at `at` without reading a code point, in the order they are tried
  function add(list, pc, caps, at) {
    stack.push(pc, caps)
    while (stack.length > 0) {
      const c = stack.pop()
      const p = stack.pop()
      if (seen[p] === stamp) continue
      seen[p] = stamp
      visited++
      const [op, a, b] = prog[p]
      switch (op) {
        case JMP: stack.push(a, c); break
        case SPLIT: stack.push(b, c, a, c); break
        case ASSERT: if (holdsAt(a, cps, at)) stack.push(p + 1, c); break
        case SAVE: {
          const d = c.slice()
          d[a] = at
          visited += width
          stack.push(p + 1, d)
          break
        }
        default: list.push(p, c)
      }
    }
  }

  const start = (at) => { const c = new Array(width).fill(-1); c[0] = at; return c }
  let current = []
  let next = []
  let matched = null
  stamp++
  add(current, 0, start(from), from)
  // until a match is found, a thread starts at every code point, though none of the last runs on
  for (let at = from; current.length > 0 || (matched === null && at <= cps.length); at++) {
    charge(1 + current.length / 2 + visited)
    visited = 0
    stamp++
    next.length = 0
    const cp = at < cps.length ? cps[at] : -1
    for (let k = 0; k < current.length; k += 2) {
      const p = current[k]
      const [op, a] = prog[p]
      if (op === MATCH) {
        // a match: the threads after this one are tried after it, and give way to it
        matched = current[k + 1].slice()
        matched[1] = at
        break
      }
      if (cp === -1) continue
      const takes = op === CHAR ? cp === a : op === CLASS ? classHas(a, cp) : op === ANY ? (a || cp !== 10) : false
      if (takes) add(next, p + 1, current[k + 1], at + 1)
    }
    // until one is found, a match may begin at the next code point, tried after every thread already running
    if (matched === null && at < cps.length) add(next, 0, start(at + 1), at + 1)
    const swap = current
    current = next
    next = swap
  }
  return matched
}

// Every match from the start, as Go's regexp finds them for its All functions: each searched for where the last
// ended, an empty one taking a code point more, and none empty where the last ended
function searchAll(prog, cps, limit, charge) {
  const out = []
  let pos = 0
  let prevEnd = -1
  while (out.length < limit && pos <= cps.length) {
    const m = search(prog, cps, pos, charge)
    if (m === null) break
    let accept = true
    if (m[1] === pos) {
      if (m[0] === prevEnd) accept = false
      pos++
    } else {
      pos = m[1]
    }
    prevEnd = m[1]
    if (accept) out.push(m)
  }
  return out
}

// a string's code points, and the offset in the string of each, its length at the end
function codePoints(s) {
  const cps = []
  const at = []
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i)
    cps.push(cp)
    at.push(i)
    i += cp > 0xffff ? 2 : 1
  }
  at.push(s.length)
  return { cps, at }
}

function oneGroupAtMost(prog, pattern) {
  if (prog.groups > 1) throw new RegexError(`regular expression has more than one capturing group: ${JSON.stringify(pattern)}`)
}

/**
 * cel-go's regex.replace: each match of the first `count` (all where negative) replaced by `replacement`, in which
 * \N is group N's text and \\ a backslash, read as each match is replaced; what it builds charged as it goes.
 */
export function regexReplace(prog, s, replacement, count, charge) {
  const { cps, at } = codePoints(s)
  const matches = searchAll(prog, cps, count < 0 ? Infinity : count, charge)
  const repl = Array.from(replacement)
  let out = ''
  let last = 0
  for (const m of matches) {
    let piece = ''
    for (let k = 0; k < repl.length; k++) {
      if (repl[k] !== '\\') { piece += repl[k]; continue }
      if (++k >= repl.length) throw new RegexError(`invalid replacement string: '${replacement}' \\ not allowed at end`)
      if (repl[k] === '\\') { piece += '\\'; continue }
      if (!/^[0-9]$/.test(repl[k])) throw new RegexError(`invalid replacement string: '${replacement}' \\ must be followed by a digit or \\`)
      const g = Number(repl[k])
      if (g > prog.groups) throw new RegexError(`replacement string references group ${g} but regex has only ${prog.groups} group(s)`)
      if (m[2 * g] !== -1) piece += s.slice(at[m[2 * g]], at[m[2 * g + 1]])
    }
    const kept = s.slice(at[last], at[m[0]])
    charge(kept.length + piece.length)
    out += kept + piece
    last = m[1]
  }
  return out + s.slice(at[last])
}

/** cel-go's regex.extract: the first match, or its one group's text where it has a group; null for none, or an empty group. */
export function regexExtract(prog, pattern, s, charge) {
  oneGroupAtMost(prog, pattern)
  const { cps, at } = codePoints(s)
  const m = search(prog, cps, 0, charge)
  if (m === null) return null
  const g = prog.groups === 1 ? 2 : 0
  if (m[g] === -1) return null
  const text = s.slice(at[m[g]], at[m[g + 1]])
  return g === 2 && text === '' ? null : text
}

/** cel-go's regex.extractAll: every match, or its one group's text where it has a group and the text is not empty. */
export function regexExtractAll(prog, pattern, s, charge) {
  oneGroupAtMost(prog, pattern)
  const { cps, at } = codePoints(s)
  const out = []
  for (const m of searchAll(prog, cps, Infinity, charge)) {
    const g = prog.groups === 1 ? 2 : 0
    if (m[g] === -1) continue
    const text = s.slice(at[m[g]], at[m[g + 1]])
    if (g === 0 || text !== '') out.push(text)
  }
  return out
}
