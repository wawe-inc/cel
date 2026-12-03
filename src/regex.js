// Regular expressions as cel-spec has them: RE2's syntax and its guarantee, a match found in time linear in the
// string, whatever the pattern. A pattern compiles to a program of a few instructions a node, which a Pike VM runs over
// the string's code points with every thread at once, so no input makes it backtrack. `charge` is called with the
// threads each step runs, so the cost limit stops a long string against a large pattern as it goes.
//
// What RE2 refuses is refused: backreferences, lookaround, possessive and atomic forms. Unicode classes (\p{Greek})
// are tested a code point at a time by JavaScript's, which no single code point can make backtrack.

export class RegexError extends Error {}

const MAX_REPEAT = 1000
export const MAX_PROGRAM = 10_000

// instructions
const CHAR = 0, CLASS = 1, ANY = 2, SPLIT = 3, JMP = 4, ASSERT = 5, MATCH = 6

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

function isWord(cp) {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || cp === 0x5f || (cp >= 0x61 && cp <= 0x7a)
}

// the code points a case-insensitive match of `cp` takes: itself and its simple upper and lower case
function folds(cp) {
  const s = String.fromCodePoint(cp)
  const out = [cp]
  for (const other of [s.toLowerCase(), s.toUpperCase()]) {
    const o = other.codePointAt(0)
    if (other.length === String.fromCodePoint(o).length && !out.includes(o)) out.push(o)
  }
  return out
}

// ---------------------------------------------------------------------------
// Parsing: pattern → tree of { t: 'empty' | 'char' | 'class' | 'any' | 'cat' | 'alt' | 'repeat' | 'assert' }
// ---------------------------------------------------------------------------

function parse(pattern) {
  const cps = Array.from(pattern, c => c.codePointAt(0))
  let i = 0
  const fail = (why) => { throw new RegexError(`invalid regular expression: ${why}`) }
  const peek = (k = 0) => cps[i + k]
  const is = (ch, k = 0) => cps[i + k] === ch.codePointAt(0)

  // flags a group sets, (?i), hold to its end, across the alternatives after them
  function alternation(outer) {
    const flags = { ...outer }
    const parts = [sequence(flags)]
    while (is('|')) { i++; parts.push(sequence(flags)) }
    return parts.length === 1 ? parts[0] : { t: 'alt', parts }
  }

  function sequence(flags) {
    const parts = []
    while (i < cps.length && !is('|') && !is(')')) {
      // (?flags) changes the flags of what follows in this group
      if (is('(') && is('?', 1) && flagGroup(flags)) continue
      let atom = single(flags)
      atom = quantified(atom)
      parts.push(atom)
    }
    return parts.length === 0 ? { t: 'empty' } : parts.length === 1 ? parts[0] : { t: 'cat', parts }
  }

  // `(?i)`, `(?-s)`: flags for the rest of the group; false where the group is of another kind
  function flagGroup(flags) {
    let k = 2
    let on = true
    const changes = []
    while (i + k < cps.length) {
      const c = String.fromCodePoint(cps[i + k])
      if (c === ')') { for (const [f, v] of changes) flags[f] = v; i += k + 1; return true }
      if (c === ':') return false
      if (c === '-') { on = false; k++; continue }
      if (!'imsU'.includes(c)) return false
      changes.push([c, on])
      k++
    }
    return false
  }

  function quantified(atom) {
    let quantifiers = 0
    for (;;) {
      let min, max
      if (is('*')) { min = 0; max = Infinity; i++ }
      else if (is('+')) { min = 1; max = Infinity; i++ }
      else if (is('?')) { min = 0; max = 1; i++ }
      else if (is('{')) {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(String.fromCodePoint(...cps.slice(i, i + 16)))
        if (m === null) return atom
        min = Number(m[1])
        max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3])
        if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) fail(`a repeat count above ${MAX_REPEAT}`)
        if (max < min) fail('a repeat count whose maximum is below its minimum')
        i += m[0].length
      } else return atom
      // lazy matching finds a match where greedy does; only whether one exists is asked
      if (is('?')) i++
      if (is('+')) fail('a possessive repeat, which RE2 does not take')
      // two in a row, as a**, RE2 refuses; a group of a repeat, as (a+)+, it takes
      if (quantifiers++ > 0) fail('a repeat of a repeat')
      atom = { t: 'repeat', node: atom, min, max }
    }
  }

  function single(flags) {
    const c = String.fromCodePoint(peek())
    switch (c) {
      case '(': return group(flags)
      case '[': return bracket(flags)
      case '.': i++; return { t: 'any', newline: flags.s === true }
      case '^': i++; return { t: 'assert', kind: flags.m ? 'bol' : 'bot' }
      case '$': i++; return { t: 'assert', kind: flags.m ? 'eol' : 'eot' }
      case '\\': return escape(flags, false)
      case '*': case '+': case '?': return fail(`a repeat of nothing at ${i}`)
      case ')': return fail('an unopened )')
      default: i++; return literal(peek(-1), flags)
    }
  }

  function literal(cp, flags) {
    return flags.i ? { t: 'class', ranges: folds(cp).map(c => [c, c]), negated: false, tests: [] } : { t: 'char', cp }
  }

  function group(flags) {
    i++
    if (is('?')) {
      if (is('P', 1) && is('<', 2)) { i += 3; name() }
      else if (is('<', 1) && !is('=', 2) && !is('!', 2)) { i += 2; name() }
      else if (is(':', 1)) i += 2
      else if (is('=', 1) || is('!', 1) || (is('<', 1) && (is('=', 2) || is('!', 2)))) fail('lookaround, which RE2 does not take')
      else if (is('>', 1)) fail('an atomic group, which RE2 does not take')
      else {
        // (?flags:re)
        const inner = { ...flags }
        let k = 1
        let on = true
        for (;;) {
          const ch = peek(k) === undefined ? '' : String.fromCodePoint(peek(k))
          if (ch === ':') { i += k + 1; break }
          if (ch === '-') { on = false; k++; continue }
          if (!'imsU'.includes(ch) || ch === '') fail('an unknown group flag')
          inner[ch] = on
          k++
        }
        const node = alternation(inner)
        if (!is(')')) fail('a missing )')
        i++
        return node
      }
    }
    const node = alternation(flags)
    if (!is(')')) fail('a missing )')
    i++
    return node
  }

  function name() {
    const start = i
    while (i < cps.length && !is('>')) i++
    if (i >= cps.length || i === start) fail('a group name')
    i++
  }

  function escape(flags, inClass) {
    i++
    if (i >= cps.length) fail('a trailing \\')
    const c = String.fromCodePoint(peek())
    i++
    if (Object.hasOwn(ESCAPES, c)) return literal(ESCAPES[c], flags)
    if (c === 'x') return literal(hex(), flags)
    if (c >= '0' && c <= '7') {
      if (c !== '0' && !(peek() >= 0x30 && peek() <= 0x37)) fail(`a backreference \\${c}, which RE2 does not take`)
      let v = c.codePointAt(0) - 0x30
      for (let k = 0; k < 2 && peek() >= 0x30 && peek() <= 0x37; k++) v = v * 8 + (cps[i++] - 0x30)
      return literal(v, flags)
    }
    if (c === '8' || c === '9') fail(`a backreference \\${c}, which RE2 does not take`)
    const perl = PERL[c.toLowerCase()]
    if (perl !== undefined) return { t: 'class', ranges: perl, negated: c !== c.toLowerCase(), tests: [] }
    if (c === 'p' || c === 'P') return unicodeClass(c === 'P')
    if (!inClass) {
      if (c === 'A') return { t: 'assert', kind: 'bot' }
      if (c === 'z') return { t: 'assert', kind: 'eot' }
      if (c === 'b') return { t: 'assert', kind: 'word' }
      if (c === 'B') return { t: 'assert', kind: 'notword' }
      if (c === 'Q') {
        const parts = []
        while (i < cps.length && !(is('\\') && is('E', 1))) parts.push(literal(cps[i++], flags))
        if (i < cps.length) i += 2
        return parts.length === 0 ? { t: 'empty' } : { t: 'cat', parts }
      }
    }
    // punctuation stands for itself; a letter or digit RE2 gives no meaning is refused
    if (/[A-Za-z0-9]/.test(c)) fail(`an unknown escape \\${c}`)
    return literal(c.codePointAt(0), flags)
  }

  function hex() {
    let digits
    if (is('{')) {
      const end = cps.indexOf(0x7d, i)
      if (end < 0) fail('a missing } in \\x{…}')
      digits = String.fromCodePoint(...cps.slice(i + 1, end))
      i = end + 1
    } else {
      digits = String.fromCodePoint(...cps.slice(i, i + 2))
      i += 2
    }
    if (!/^[0-9A-Fa-f]{1,8}$/.test(digits) || parseInt(digits, 16) > 0x10ffff) fail(`a bad hex escape '${digits}'`)
    return parseInt(digits, 16)
  }

  function unicodeClass(negated) {
    let nameText
    if (is('{')) {
      const end = cps.indexOf(0x7d, i)
      if (end < 0) fail('a missing } in \\p{…}')
      nameText = String.fromCodePoint(...cps.slice(i + 1, end))
      i = end + 1
    } else {
      nameText = String.fromCodePoint(cps[i++] ?? 0)
    }
    if (nameText.startsWith('^')) { negated = !negated; nameText = nameText.slice(1) }
    if (nameText === 'Any') return { t: 'class', ranges: [[0, 0x10ffff]], negated, tests: [] }
    // RE2 names a general category (L, Lu) or a script (Greek) alike; JavaScript writes a script Script=Greek
    let test = null
    for (const property of [nameText, `Script=${nameText}`]) {
      try { test = new RegExp(`^\\p{${property}}$`, 'u'); break } catch { /* the next spelling */ }
    }
    if (test === null || !/^[A-Za-z_]+$/.test(nameText)) fail(`an unknown Unicode class '${nameText}'`)
    return { t: 'class', ranges: [], negated, tests: [test] }
  }

  function bracket(flags) {
    i++
    let negated = false
    if (is('^')) { negated = true; i++ }
    const ranges = []
    const tests = []
    let first = true
    while (i < cps.length && (first || !is(']'))) {
      first = false
      if (is('[') && is(':', 1)) {
        const end = String.fromCodePoint(...cps.slice(i)).indexOf(':]')
        if (end < 0) fail('a missing :] in a POSIX class')
        let posix = String.fromCodePoint(...cps.slice(i + 2, i + end))
        const not = posix.startsWith('^')
        if (not) posix = posix.slice(1)
        if (!Object.hasOwn(POSIX, posix)) fail(`an unknown POSIX class '${posix}'`)
        i += end + 2
        if (not) tests.push({ test: (ch) => !inRanges(POSIX[posix], ch.codePointAt(0)) })
        else ranges.push(...POSIX[posix])
        continue
      }
      let lo
      if (is('\\')) {
        const e = escape({}, true)
        if (e.t === 'class') {
          if (e.negated) tests.push({ test: (ch) => !classHas(e, ch.codePointAt(0)) })
          else { ranges.push(...e.ranges); tests.push(...e.tests) }
          continue
        }
        lo = e.cp
      } else {
        lo = cps[i++]
      }
      let hi = lo
      if (is('-') && i + 1 < cps.length && !is(']', 1)) {
        i++
        if (is('\\')) {
          const e = escape({}, true)
          if (e.t !== 'char') fail('a range that ends in a class')
          hi = e.cp
        } else hi = cps[i++]
        if (hi < lo) fail('a range out of order')
      }
      ranges.push([lo, hi])
    }
    if (!is(']')) fail('a missing ]')
    i++
    if (flags.i) {
      for (const [lo, hi] of [...ranges]) {
        if (hi - lo > 0x2000) continue
        for (let cp = lo; cp <= hi; cp++) for (const f of folds(cp)) if (f !== cp) ranges.push([f, f])
      }
    }
    return { t: 'class', ranges, negated, tests }
  }

  const tree = alternation({})
  if (i < cps.length) fail(is(')') ? 'an unopened )' : `an unexpected '${String.fromCodePoint(peek())}'`)
  return tree
}

function inRanges(ranges, cp) {
  for (const [lo, hi] of ranges) if (cp >= lo && cp <= hi) return true
  return false
}

function classHas(node, cp) {
  let has = inRanges(node.ranges, cp)
  if (!has && node.tests.length > 0) {
    const ch = String.fromCodePoint(cp)
    for (const t of node.tests) if (t.test(ch)) { has = true; break }
  }
  return has !== node.negated
}

// ---------------------------------------------------------------------------
// Compiling: tree → program of [op, a, b] instructions
// ---------------------------------------------------------------------------

function compileProgram(tree) {
  const prog = []
  const emit = (op, a, b) => {
    if (prog.length >= MAX_PROGRAM) throw new RegexError('invalid regular expression: too large')
    prog.push([op, a, b])
    return prog.length - 1
  }
  function gen(node) {
    switch (node.t) {
      case 'empty': return
      case 'char': emit(CHAR, node.cp); return
      case 'class': emit(CLASS, node); return
      case 'any': emit(ANY, node.newline); return
      case 'assert': emit(ASSERT, node.kind); return
      case 'cat': for (const p of node.parts) gen(p); return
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
        for (let k = 0; k < node.min; k++) gen(node.node)
        if (node.max === Infinity) {
          const split = emit(SPLIT, 0, 0)
          prog[split][1] = prog.length
          gen(node.node)
          emit(JMP, split)
          prog[split][2] = prog.length
        } else {
          const splits = []
          for (let k = node.min; k < node.max; k++) {
            const split = emit(SPLIT, 0, 0)
            prog[split][1] = prog.length
            splits.push(split)
            gen(node.node)
          }
          for (const s of splits) prog[s][2] = prog.length
        }
        return
      }
    }
  }
  gen(tree)
  emit(MATCH)
  return prog
}

const compiled = new Map()

/** A pattern's program, compiled once: patterns repeat, as an expression's literal does. Throws RegexError. */
export function compilePattern(pattern) {
  let prog = compiled.get(pattern)
  if (prog === undefined) {
    prog = compileProgram(parse(pattern))
    if (compiled.size >= 256) compiled.delete(compiled.keys().next().value)
    compiled.set(pattern, prog)
  }
  return prog
}

/**
 * Whether `pattern` matches anywhere in `s`, as RE2's partial match: every thread run at once over the code
 * points, each step charged the threads it runs.
 */
export function regexMatch(pattern, s, charge) {
  const prog = compilePattern(pattern)
  const cps = Array.from(s, c => c.codePointAt(0))
  const seen = new Int32Array(prog.length).fill(-1)
  let stamp = 0

  // the threads `pc` leads to at position `at` without reading a code point; true where one matches
  function add(list, pc, at) {
    const stack = [pc]
    while (stack.length > 0) {
      const p = stack.pop()
      if (seen[p] === stamp) continue
      seen[p] = stamp
      const [op, a, b] = prog[p]
      switch (op) {
        case MATCH: return true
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
    charge(current.length + 1)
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
