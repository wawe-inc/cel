// Expressions and bytecode written to break the sandbox, the cost limit or the VM, each as it was found.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Environment, evaluate, run, EvaluationError, BytecodeError, CheckError } from '../src/index.js'
import { encode, OP } from '../src/bytecode.js'

const env = new Environment({ limits: { maxCost: 100_000 }, library: { exclude: ['matches'] } })

function costs(src, activation = {}, within = 1_000) {
  const start = performance.now()
  assert.throws(() => env.run(src, activation), (e) => e instanceof EvaluationError && /cost limit exceeded/.test(e.message), src)
  assert.ok(performance.now() - start < within, `${src} took ${performance.now() - start} ms`)
}

// a0 = leaf, a(k+1) = [ak, ak]: linear to build, exponential to walk
function doubled(depth, body, leaf = '[1, 1]') {
  let src = `cel.bind(a0, ${leaf}, `
  for (let i = 1; i <= depth; i++) src += `cel.bind(a${i}, [a${i - 1}, a${i - 1}], `
  return src + body + ')'.repeat(depth + 1)
}

describe('the activation is read by its own properties', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    it(`${name} is unbound in permissive mode`, () => {
      assert.throws(() => run(name), /no such variable/)
      assert.throws(() => env.run(name), /no such variable/)
    })
  }
})

describe('work that outgrows what is charged', () => {
  it('equality of a structure that shares its parts', () => {
    costs(doubled(40, '[a40] == [a40]'))
    costs(doubled(40, 'a40 in [a40]'))
  })

  it('stringifying nested lists is refused rather than done', () => {
    assert.throws(() => env.run(doubled(30, '"%s".format([a30])')), /format: %s requires/)
    assert.throws(() => env.run(doubled(30, 'dyn(a30).join(",")')), /join\(\) requires a list of strings/)
    assert.throws(() => env.run(doubled(30, 'math.max(dyn([a29, a29]))')), /requires numbers/)
  })

  it('a joined or replaced string is charged before it is built', () => {
    const s = 'cel.bind(s, "' + 'a'.repeat(1_000) + '", '
    costs(s + '[s, s, s, s, s, s, s, s, s, s].map(x, [s, s, s, s, s, s, s, s, s, s]).map(l, l.join("")).join("").size() > 0)', {}, 2_000)
    costs(s + 's.replace("a", s).size() > 0)')
    costs(s + '"%s%s%s%s%s%s%s%s%s%s".format([s, s, s, s, s, s, s, s, s, s]).replace("a", "bbbbbbbbbbbb").size() > 0)')
  })

  it('a comparison of plain objects', () => {
    const o = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, i]))
    costs('[1, 2, 3, 4, 5, 6, 7, 8].all(x, o == o)', { o })
  })
})

describe('replace', () => {
  it('runs once over its receiver whatever its limit', () => {
    const start = performance.now()
    assert.equal(run('"abc".replace("", "", 9223372036854775807)'), 'abc')
    assert.equal(run('"ab".replace("", "x", 1000000)'), 'axb')
    assert.ok(performance.now() - start < 200)
  })

  it('keeps its semantics', () => {
    assert.equal(run('"abc".replace("", "-")'), 'a-b-c')
    assert.equal(run('"aaa".replace("a", "b", 2)'), 'bba')
    assert.equal(run('"aaa".replace("a", "b", 0)'), 'aaa')
    assert.equal(run('"aaa".replace("aa", "b")'), 'ba')
  })
})

describe('integers that would grow without bound', () => {
  it('shifts are of 64-bit words', () => {
    assert.equal(run('math.bitShiftLeft(1, 1000000000)'), 0n)
    assert.equal(run('math.bitShiftLeft(1, 63)'), -9223372036854775808n)
    assert.equal(run('math.bitShiftRight(-1024, 3)'), 2305843009213693824n)
    assert.throws(() => run('math.bitShiftLeft(1, -1)'), /shift of 0 or more/)
  })

  it('a power past int64 is refused without being worked out', () => {
    const start = performance.now()
    assert.throws(() => run('cel.bind(x, 3, x ** 20000000 > 0)'), /integer overflow/)
    assert.throws(() => run('2 ** -1'), /negative exponent/)
    assert.equal(env.check('2 ** 4000000000 > 0'), 'bool')
    assert.equal(run('(-1) ** 1000001'), -1n)
    assert.ok(performance.now() - start < 200)
  })
})

describe('evaluations leave nothing behind', () => {
  it('a throw does not leak uint flags into the next evaluation', () => {
    const typed = new Environment({ limits: { maxCost: 100_000 } })
      .registerVariable('x', 'int').registerVariable('y', 'int').registerVariable('d', 'dyn')
    const victim = 'x - y == -5 && 1u == 1u'
    const activation = { x: 5n, y: 10n, d: 0n }
    assert.equal(typed.run(victim, activation), true)
    assert.throws(() => typed.run('[1u, 1u, d ? 1 : 2] == []', activation))
    assert.equal(typed.run(victim, activation), true)
  })

  it('uint flags hold past any stack depth', () => {
    assert.throws(() => run(`[${Array(300).fill('0u').join(', ')}, 1u - 2u][300]`), /unsigned integer overflow/)
  })
})

describe('values from data that look like the VM\'s own', () => {
  it('an object with its own toString is refused by format', () => {
    assert.throws(() => run('"%s".format([o])', { o: JSON.parse('{"toString": "x"}') }), (e) => e instanceof EvaluationError)
  })

  it('a timestamp or a duration forged out of range is none', () => {
    const o = JSON.parse('{"t": {"__celTimestamp": true, "ms": 1e300}, "d": {"__celDuration": true, "ms": 1e300}}')
    assert.throws(() => run('o.t.getFullYear()', { o }), (e) => e instanceof EvaluationError)
    assert.throws(() => run('string(o.t)', { o }), (e) => e instanceof EvaluationError)
    assert.throws(() => run('string(o.d)', { o }), (e) => e instanceof EvaluationError)
  })
})

describe('bytecode written by hand', () => {
  const prog = (instrs, consts = [], varTable = []) => encode({ consts, varTable, instrs, debugInfo: null })
  const ret = { op: OP.RETURN, operands: [] }

  it('a malformed program fails as an EvaluationError', () => {
    assert.throws(() => env.evaluate(prog([{ op: OP.ITER_NEXT, operands: [0] }, ret])), /malformed program/)
    assert.throws(() => env.evaluate(prog([{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.ITER_NEXT, operands: [0] }, ret], [{ tag: 5, value: 'x' }])), /malformed program/)
  })

  it('a custom call without a function table is an error', () => {
    const bc = prog([{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.CALL, operands: [200, 1] }, ret], [{ tag: 2, value: 1n }])
    assert.throws(() => evaluate(bc, {}), /unknown custom function id: 200/)
  })

  it('a jump back to no loop does not decode', () => {
    assert.throws(() => evaluate(prog([{ op: OP.JUMP, operands: [-1] }, ret]), {}), (e) => e instanceof BytecodeError && /Jump back to no loop/.test(e.message))
  })

  it('a body shorter than its counts does not decode', () => {
    const adler32 = (bytes) => { let a = 1, b = 0; for (const x of bytes) { a = (a + x) % 65521; b = (b + a) % 65521 } return ((b << 16) | a) >>> 0 }
    const body = new Uint8Array([0x43, 0x45, 2, 0, 0, 1, 5, 0xff, 0xff, 0xff, 0xff])
    const full = new Uint8Array(body.length + 4)
    full.set(body)
    new DataView(full.buffer).setUint32(body.length, adler32(body))
    assert.throws(() => evaluate(full, {}), (e) => e instanceof BytecodeError && /truncated/.test(e.message))
  })

  it('an error a custom function throws reaches the caller as it is', () => {
    class Mine extends Error {}
    const host = new Environment().registerFunction('boom(): int', () => { throw new Mine('mine') })
    assert.throws(() => host.run('boom()'), (e) => e instanceof Mine)
  })
})

describe('the checker on parameters bound twice', () => {
  for (const src of ['(false ? [1] : [1, "a"])[1]', '([1] + [2, "a"])[2]', '(false ? {"k": 1} : {"k": "x", "j": 2})["k"]']) {
    it(`${src} is dyn`, () => {
      assert.equal(new Environment({ library: { exclude: ['dyn'] } }).check(src), 'dyn')
    })
  }

  it('still refuses what does not fit at all', () => {
    assert.throws(() => new Environment().check('true ? 1 : "a"'), CheckError)
  })
})

describe('literals of errors', () => {
  it('a list or map holding an error is that error', () => {
    assert.throws(() => run('[1/0].size() == 1'), /division by zero/)
    assert.throws(() => run('{"a": 1/0}.size() == 1'), /division by zero/)
    assert.throws(() => run('[1u - 2u]'), /unsigned integer overflow/)
  })

  it('a map literal with a key twice is an error', () => {
    assert.throws(() => run('{"a": 1, "a": 2}'), /repeated key/)
    assert.throws(() => run('{1: "a", 1.0: "b"}'), /repeated key/)
  })
})

describe('conversions', () => {
  it('int() and uint() read decimal digits in range only', () => {
    assert.throws(() => run('int("")'), /cannot parse/)
    assert.throws(() => run('int("0x10")'), /cannot parse/)
    assert.throws(() => run('int(" 1")'), /cannot parse/)
    assert.throws(() => run('int("99999999999999999999999")'), /overflow/)
    assert.equal(run('int("-42")'), -42n)
    assert.throws(() => run('uint("-1")'), /cannot parse/)
    assert.throws(() => run('uint(18446744073709551615.0)'), /uint overflow/)
    assert.equal(run('uint("18446744073709551615")'), 18446744073709551615n)
  })

  it('math.round rounds half away from zero', () => {
    assert.equal(run('math.round(-2.5)'), -3)
    assert.equal(run('math.round(2.5)'), 3)
    assert.equal(run('math.round(-1.4)'), -1)
  })
})
