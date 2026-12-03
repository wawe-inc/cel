import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { encode, decode, BytecodeError, OP } from '../src/bytecode.js'
import { compile, evaluate } from '../src/index.js'
import { cel } from './helpers.js'

describe('BytecodeError — decode error paths', () => {
  it('rejects bytecode that is too short', () => {
    assert.throws(
      () => decode(new Uint8Array(2)),
      (err) => err instanceof BytecodeError && err.message.includes('too short')
    )
  })

  it('rejects invalid magic bytes', () => {
    // 8 bytes: 2 magic + 1 version + 1 flags + 4 checksum = minimum viable
    const buf = new Uint8Array(8)
    const view = new DataView(buf.buffer)
    view.setUint16(0, 0xDEAD, false) // wrong magic
    view.setUint8(2, 1)              // version
    view.setUint8(3, 0)              // flags
    // write a valid checksum for the first 4 bytes
    view.setUint32(4, adler32(buf.subarray(0, 4)), false)
    assert.throws(
      () => decode(buf),
      (err) => err instanceof BytecodeError && err.message.includes('Invalid CEL magic')
    )
  })

  it('rejects unsupported bytecode version', () => {
    const buf = new Uint8Array(8)
    const view = new DataView(buf.buffer)
    view.setUint16(0, 0x4345, false) // correct magic "CE"
    view.setUint8(2, 99)             // unsupported version
    view.setUint8(3, 0)              // flags
    view.setUint32(4, adler32(buf.subarray(0, 4)), false)
    assert.throws(
      () => decode(buf),
      (err) => err instanceof BytecodeError && err.message.includes('Unsupported CEL bytecode version')
    )
  })

  it('rejects checksum mismatch', () => {
    // Build valid bytecode then corrupt the body
    const program = {
      consts: [],
      varTable: [],
      instrs: [{ op: 3, operands: [] }], // RETURN
      debugInfo: null,
    }
    const valid = encode(program)
    // Corrupt one byte in the body (not the checksum)
    const corrupted = new Uint8Array(valid)
    corrupted[4] ^= 0xFF
    assert.throws(
      () => decode(corrupted),
      (err) => err instanceof BytecodeError && err.message.includes('checksum mismatch')
    )
  })

  it('rejects unknown const tag during decode', () => {
    // Build a valid bytecode, then patch a const tag to an unknown value
    const program = {
      consts: [{ tag: 0, value: null }], // TAG_NULL
      varTable: [],
      instrs: [{ op: 0, operands: [0] }, { op: 3, operands: [] }], // PUSH_CONST 0, RETURN
      debugInfo: null,
    }
    const valid = encode(program)

    // Patch: const pool starts at byte 6 (2 magic + 1 ver + 1 flags + 2 count)
    // First entry tag is at byte 6
    const patched = new Uint8Array(valid)
    patched[6] = 0xFF // unknown tag

    // Recompute checksum
    const bodyLen = patched.length - 4
    const body = patched.subarray(0, bodyLen)
    const view = new DataView(patched.buffer)
    view.setUint32(bodyLen, adler32(body), false)

    assert.throws(
      () => decode(patched),
      (err) => err instanceof BytecodeError && err.message.includes('Unknown const tag')
    )
  })

  it('encode and decode round-trip succeeds', () => {
    const program = {
      consts: [
        { tag: 0, value: null },
        { tag: 1, value: true },
        { tag: 2, value: 42n },
        { tag: 5, value: 'hello' },
      ],
      varTable: ['x', 'y'],
      instrs: [{ op: 0, operands: [0] }, { op: 3, operands: [] }],
      debugInfo: null,
    }
    const bytes = encode(program)
    const decoded = decode(bytes)
    assert.equal(decoded.consts.length, 4)
    assert.equal(decoded.varTable.length, 2)
    assert.equal(decoded.opcodes.length, 2)
  })
})

// Inline Adler-32 for test bytecode construction (matches src/bytecode.js)
function adler32(bytes) {
  const MOD_ADLER = 65521
  let a = 1, b = 0
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD_ADLER
    b = (b + a) % MOD_ADLER
  }
  return ((b << 16) | a) >>> 0
}

describe('decode checks every operand', () => {
  const program = (instrs, consts = [], varTable = []) => ({ consts, varTable, instrs, debugInfo: null })

  it('rejects a constant out of the pool', () => {
    const bytes = encode(program([{ op: OP.PUSH_CONST, operands: [3] }, { op: OP.RETURN, operands: [] }]))
    assert.throws(() => decode(bytes), /Constant 3 out of range/)
  })

  it('rejects a field name that is no string', () => {
    const bytes = encode(program(
      [{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.SELECT, operands: [0] }, { op: OP.RETURN, operands: [] }],
      [{ tag: 2, value: 1n }],
    ))
    assert.throws(() => decode(bytes), /no string constant/)
  })

  it('rejects a variable out of the table', () => {
    const bytes = encode(program([{ op: OP.LOAD_VAR, operands: [0] }, { op: OP.RETURN, operands: [] }]))
    assert.throws(() => decode(bytes), /Variable 0 out of range/)
  })

  it('rejects an ADAPT of no kind, or of a type that is no string constant', () => {
    const bytes = (operand, consts) => encode(program(
      [{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.ADAPT, operands: [operand] }, { op: OP.RETURN, operands: [] }],
      consts,
    ))
    assert.throws(() => decode(bytes(4, [{ tag: 5, value: '1' }])), /ADAPT of no kind 4/)
    assert.throws(() => decode(bytes(3, [{ tag: 2, value: 1n }])), /ADAPT of no kind 3/)
    assert.throws(() => evaluate(bytes(3, [{ tag: 5, value: 'list<' }]), {}), /malformed program/)
    assert.equal(evaluate(bytes(3, [{ tag: 5, value: 'list<decimal>' }]), {}), 'list<decimal>')
  })

  it('runs an ADAPT a program was written with by hand on anything, as an error where it is none', () => {
    for (const [kind, value, out] of [[0, '1.50', '1.5'], [1, 'soon', /not a timestamp/], [2, '1.5s', null], [0, 'x', /not a decimal/]]) {
      const bytes = encode(program(
        [{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.ADAPT, operands: [kind] }, { op: OP.RETURN, operands: [] }],
        [{ tag: 5, value }],
      ))
      if (out instanceof RegExp) assert.throws(() => evaluate(bytes, {}), out)
      else if (out !== null) assert.equal(evaluate(bytes, {}), out)
      else assert.equal(evaluate(bytes, {}).ms, 1500)
    }
  })

  it('rejects a jump out of the program', () => {
    const bytes = encode(program([{ op: OP.JUMP, operands: [5] }, { op: OP.RETURN, operands: [] }]))
    assert.throws(() => decode(bytes), /Jump out of the program/)
  })

  it('counts the local slots the program uses', () => {
    const bytes = encode(program([
      { op: OP.PUSH_CONST, operands: [0] }, { op: OP.STORE_LOCAL, operands: [3] },
      { op: OP.LOAD_LOCAL, operands: [3] }, { op: OP.RETURN, operands: [] },
    ], [{ tag: 1, value: true }]))
    assert.equal(decode(bytes).localCount, 4)
  })
})

describe('link', () => {
  it('makes of the compiler\'s output the program decode() makes of its bytes', async () => {
    const { tokenize } = await import('../src/lexer.js')
    const { parse } = await import('../src/parser.js')
    const { check } = await import('../src/checker.js')
    const { compile: compileAst } = await import('../src/compiler.js')
    const { encode, decode, link } = await import('../src/bytecode.js')
    const { Environment } = await import('../src/index.js')
    const config = new Environment().registerVariable('xs', 'list<int>').registerVariable('m', 'map<string, uint>').toConfig()
    for (const src of [
      'xs.all(x, x > 0) && m.exists(k, v, v > 1u)', '"\\uFEFFa" + "b" != "c" && [null][0] == null', 'b"\\x00\\xff".size() > 0 ? 1.5 : -0.0',
      'xs.map(x, x * 2).filter(y, y % 3 == 0)', '[?m[?"k"], 1u].size()', 'cel.bind(a, 1, a + 2) == 3 || "x".matches("^a")',
    ]) {
      for (const debugInfo of [false, true]) {
        const compiled = compileAst(check(parse(tokenize(src)), config).ast, { debugInfo, env: config })
        assert.deepEqual(link(compiled), decode(encode(compiled)), `${src}${debugInfo ? ' with debug info' : ''}`)
      }
    }
  })
})

describe('the dispatch loops', () => {
  // they switch on integer literals, which JavaScriptCore makes a jump table of, each named in a comment
  const src = readFileSync(new URL('../src/vm.js', import.meta.url), 'utf8')
  const body = (name) => {
    const at = src.indexOf(`function ${name}(`)
    return src.slice(at, src.indexOf('\n}\n', at))
  }
  for (const fn of ['evaluateDispatch', 'evaluateDispatchNoUint']) {
    it(`${fn} has a case of each opcode, its number named in a comment`, () => {
      const labels = [...body(fn).matchAll(/case ([^:]+):/g)].map(m => m[1])
      assert.deepEqual(labels.filter(l => {
        const m = /^(\d+) \/\* ([A-Z0-9_]+) \*\/$/.exec(l)
        return m === null || OP[m[2]] !== Number(m[1])
      }), [])
      assert.deepEqual(new Set(labels.map(l => Number.parseInt(l))), new Set(Object.values(OP)))
    })
  }
})

describe('constant folding', () => {
  const opcodesOf = (src) => Array.from(decode(compile(src, { cache: false })).opcodes)

  it('folds operators of literals to one constant, however deep', () => {
    for (const src of ['1.5 + 2.5 * 3.0', '(1.5 + 2.5) * (3.0 + 4.0)', '9223372036854775806 + (1 + 0)', '-(2 * 3) + 1', '!(1 == 1)']) {
      assert.deepEqual(opcodesOf(src), [OP.PUSH_CONST, OP.RETURN], src)
    }
    assert.strictEqual(cel('1.5 + 2.5 * 3.0'), 9.0)
    assert.strictEqual(cel('(1.5 + 2.5) * (3.0 + 4.0)'), 28.0)
    assert.strictEqual(cel('9223372036854775806 + (1 + 0)'), 9223372036854775807n)
    assert.strictEqual(cel('(1.5 + 2.5 * 3.0) + x', { x: 1.0 }), 10.0)
  })

  it('leaves an operation that fails to the evaluation', () => {
    for (const src of ['9223372036854775807 + 1', '-9223372036854775808 % -1', '(-9223372036854775807 - 1) % -1', '-(-9223372036854775807 - 1)', '1 / (2 - 2)']) {
      assert.throws(() => cel(src), /overflow|division by zero/, src)
    }
  })

  it('compiles an operand that is no literal as it is', () => {
    assert.ok(opcodesOf('x + 1.0').includes(OP.ADD))
    assert.ok(opcodesOf('x * (60 * 60 * 24)').includes(OP.MUL))
  })
})
