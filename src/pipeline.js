// Source to bytecode: lex, parse, check, compile and encode, for compile() and Environment alike.

import { tokenize } from './lexer.js'
import { parse, ParseError } from './parser.js'
import { check } from './checker.js'
import { compile } from './compiler.js'
import { encode } from './bytecode.js'
import { format } from './types.js'

/**
 * Build an expression into bytecode, with the type of its result. An expression nested deeper than the
 * call stack reaches, which every pass walks recursively, is a ParseError rather than a RangeError.
 *
 * @param {string} src
 * @param {object|null} config - an environment's config, or null for the unchecked standalone API
 * @param {boolean} debugInfo
 * @returns {{ bytes: Uint8Array, type: string }}
 */
export function build(src, config, debugInfo) {
  try {
    const ast = parse(tokenize(src), config && config.limits ? config.limits : undefined)
    const checked = check(ast, config)
    const program = compile(checked.ast, { debugInfo, env: config })
    return { bytes: encode(program), type: format(checked.type) }
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      throw new ParseError('expression is nested too deeply')
    }
    throw e
  }
}
