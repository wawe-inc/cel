// Source to bytecode: lex, parse, check, compile and encode, for compile() and Environment alike.

import { tokenize, LexError } from './lexer.js'
import { parse, ParseError } from './parser.js'
import { check, CheckError } from './checker.js'
import { compile, CompileError } from './compiler.js'
import { encode, link } from './bytecode.js'
import { format } from './types.js'
import { analyze as analyzeChecked, estimate as estimateChecked } from './analyze.js'

/**
 * Build an expression into bytecode, with the type of its result. An expression nested deeper than the
 * call stack reaches, which every pass walks recursively, is a ParseError rather than a RangeError.
 *
 * @param {string} src
 * @param {object|null} config - an environment's config, or null for the unchecked standalone API
 * @param {boolean} debugInfo
 * @returns {{ program: object, bytes: Uint8Array, type: string }} - the program the VM runs, and its bytes, written
 *   when first asked for
 */
export function build(src, config, debugInfo) {
  try {
    const checked = check(parseLimited(src, config), config)
    const compiled = compile(checked.ast, { debugInfo, env: config })
    let bytes = null
    return { program: link(compiled), type: format(checked.type), get bytes() { return bytes ??= encode(compiled) } }
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      throw new ParseError('expression is nested too deeply')
    }
    throw e
  }
}

function parseLimited(src, config) {
  const limits = config && config.limits ? config.limits : undefined
  // no expression within maxAstNodes needs more tokens than this: a node takes a few, and each may sit inside
  // maxDepth parentheses (64 where it is unset). Past it, lexing would only build tokens the parser refuses.
  const maxTokens = limits && limits.maxAstNodes != null
    ? limits.maxAstNodes * (8 + 2 * (limits.maxDepth ?? 64)) + 64
    : Infinity
  return parse(tokenize(src, maxTokens), limits)
}

/** What evaluating an expression may cost at most, given the sizes of what it reads (see src/analyze.js). */
export function estimate(src, config, sizes, stringSize, limit) {
  try {
    const checked = check(parseLimited(src, config), config, undefined, true)
    const loopBodies = new Map()
    compile(checked.ast, { debugInfo: false, env: config, loopBodies })
    return estimateChecked(checked.ast, config.constants ?? new Map(), config.objects ?? new Map(), loopBodies, sizes, stringSize, limit)
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message)) throw new ParseError('expression is nested too deeply')
    throw e
  }
}

/** What an expression reads, once it checks (see src/analyze.js). */
export function analyze(src, config) {
  try {
    return analyzeChecked(check(parseLimited(src, config), config, undefined, true).ast, config.constants ?? new Map())
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message)) throw new ParseError('expression is nested too deeply')
    throw e
  }
}

/**
 * Every issue of an expression, rather than the first as build() throws it, as cel-go's Compile reports them: the
 * checker goes on past an error it can, taking the node as dyn. A syntax error, or one the checker cannot go past,
 * is the last issue. The type is the result's where the expression checked.
 *
 * @returns {{ type: object | null, issues: object[] }}
 */
export function validate(src, config) {
  const issues = []
  let type = null
  try {
    const checked = check(parseLimited(src, config), config, issues)
    if (issues.length === 0) {
      compile(checked.ast, { debugInfo: false, env: config })
      type = checked.type
    }
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message)) issues.push(new ParseError('expression is nested too deeply'))
    else if (e instanceof LexError || e instanceof ParseError || e instanceof CheckError || e instanceof CompileError) issues.push(e)
    else throw e
  }
  return { type, issues: issues.map(issueOf) }
}

// an issue as plain data: its code, its message without where it is, where it is, and what it is about
function issueOf(e) {
  let message = e.message.replace(/^(LexError|ParseError) at \d+:\d+: |^ParseError: /, '')
  if (e.line !== undefined) message = message.replace(` at ${e.line}:${e.col}`, '')
  const issue = { code: e.code, message, line: e.line, col: e.col }
  for (const field of ['subject', 'type', 'args']) if (e[field] !== undefined) issue[field] = e[field]
  return issue
}
