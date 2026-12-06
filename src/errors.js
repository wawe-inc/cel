// What the error classes share: a stable code for each kind of error, read from its message where it is made, and a
// location kept as an enumerable field. JavaScriptCore gives every Error a non-enumerable `line` of its own, which a
// plain assignment would keep non-enumerable.

/** `error` with `line` and `col` as its own enumerable fields. */
export function locate(error, line, col) {
  Object.defineProperty(error, 'line', { value: line, enumerable: true, writable: true, configurable: true })
  Object.defineProperty(error, 'col', { value: col, enumerable: true, writable: true, configurable: true })
  return error
}

/** The code of the first pattern the message matches, or `fallback`; what it quotes, which data or the source wrote, is not read. */
export function codeOf(message, table, fallback) {
  const own = message.includes("'") ? message.replace(/'[^']*'/g, "''") : message
  for (const [pattern, code] of table) {
    if (pattern.test(own)) return code
  }
  return fallback
}

export const SYNTAX_CODES = [
  [/limit exceeded|too long|nested too deeply/, 'too_large'],
]

export const CHECK_CODES = [
  [/^invalid regular expression/, 'invalid_pattern'],
  [/^invalid literal/, 'invalid_literal'],
  [/is no value of /, 'enum_value'],
  [/^no field '/, 'unknown_field'],
  [/^unknown (function|method) /, 'unknown_function'],
  [/^unknown type /, 'unknown_type'],
  [/is not available in this environment/, 'not_allowed'],
  [/^cannot compare .* whole/, 'whole_comparison'],
  [/literal must be of one type/, 'mixed_literal'],
  [/no such overload|no matching overload|no overload of|ambiguous/, 'no_such_overload'],
  [/out of range/, 'out_of_range'],
  [/reserved word/, 'reserved_word'],
]

export const COMPILE_CODES = [
  [/^undeclared variable|^Undeclared variable/, 'unknown_variable'],
  [/^Unknown (function|method)/, 'unknown_function'],
]

export const EVALUATION_CODES = [
  [/^invalid regular expression/, 'invalid_pattern'],
  [/^cost limit exceeded/, 'cost_exceeded'],
  [/^(division|modulo|modulus) by zero/, 'division_by_zero'],
  [/^no such field|^cannot select field/, 'no_such_field'],
  [/^no such key/, 'no_such_key'],
  [/^index out of|^substring: index out of|^cannot slice/, 'index_out_of_bounds'],
  [/^[a-z.() ]*overflow/, 'overflow'],
  [/^no value|null_type/, 'null_value'],
  [/^no such overload/, 'no_such_overload'],
  [/^no such variable/, 'no_such_variable'],
  [/^malformed program|^unknown opcode|^unknown builtin|^unknown custom function/, 'malformed_program'],
  [/^a value is nested too deeply/, 'too_deep'],
]

/** Of `candidates`, the one `name` most likely misspells, as `qtty` of `qty`; null where none is near. */
export function nearest(name, candidates) {
  if (name.length < 2) return null
  let best = null
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - name.length) >= bestDistance) continue
    const d = distance(name, candidate)
    if (d < bestDistance) { best = candidate; bestDistance = d }
  }
  return best
}

// Levenshtein's, with a swap of two neighbours one edit, as a typo makes it
function distance(a, b) {
  const rows = [[], [], Array.from({ length: b.length + 1 }, (_, j) => j)]
  for (let i = 1; i <= a.length; i++) {
    rows.push(rows.shift())
    const [before, previous, current] = rows
    current[0] = i
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) current[j] = Math.min(current[j], before[j - 2] + 1)
    }
  }
  return rows[2][b.length]
}

/** ` (did you mean 'qty'?)`, or nothing where no candidate is near. */
export function didYouMean(name, candidates) {
  const near = nearest(name, candidates)
  return near === null ? '' : ` (did you mean '${near}'?)`
}
