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

  it('a program that runs its stack below where it starts does not decode', () => {
    assert.throws(() => env.evaluate(prog([{ op: OP.ITER_NEXT, operands: [0] }, ret])), (e) => e instanceof BytecodeError && /underflow/.test(e.message))
    // it would read what the evaluation before it left below its stack
    const leak = prog([{ op: OP.STORE_LOCAL, operands: [0] }, { op: OP.LOAD_VAR, operands: [0] }, { op: OP.LOAD_LOCAL, operands: [0] }, ret], [], ['x'])
    assert.throws(() => env.evaluate(leak, { x: 1n }), /underflow/)
  })

  it('paths that meet at different depths, or run off the end, do not decode', () => {
    const one = { op: OP.PUSH_CONST, operands: [0] }
    const consts = [{ tag: 1, value: true }]
    assert.throws(() => evaluate(prog([one, { op: OP.JUMP_IF_FALSE, operands: [1] }, one, ret], consts), {}), /meet/)
    assert.throws(() => evaluate(prog([one], consts), {}), /without RETURN/)
  })

  it('a malformed program that decodes fails as an EvaluationError', () => {
    // ITER_NEXT over a string: the depths agree, the kind of value does not
    const bc = prog([{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.ITER_NEXT, operands: [1] }, ret, ret], [{ tag: 5, value: 'x' }])
    assert.throws(() => env.evaluate(bc), /malformed program/)
  })

  it('a jump back from outside the loop it returns to does not decode', () => {
    const outside = prog([
      { op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT, operands: [0] },
      { op: OP.ITER_NEXT, operands: [2] }, { op: OP.POP, operands: [] }, { op: OP.JUMP, operands: [-3] },
      { op: OP.JUMP, operands: [-4] },
    ])
    assert.throws(() => env.evaluate(outside, {}), /from outside its loop/)
  })

  it('a loop that makes itself a new iterator each pass is charged each pass', () => {
    const one = { op: OP.PUSH_CONST, operands: [0] }
    const spin = prog([
      one, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [0] },
      { op: OP.ITER_NEXT, operands: [6] }, { op: OP.POP, operands: [] }, { op: OP.POP, operands: [] },
      one, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [0] }, { op: OP.JUMP, operands: [-7] },
      ret,
    ], [{ tag: 1, value: true }])
    assert.throws(() => env.evaluate(spin, {}), /cost limit exceeded/)
    const self = prog([{ op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT, operands: [0] }, { op: OP.ITER_NEXT, operands: [-1] }, ret])
    assert.throws(() => evaluate(self, {}), /Jump back to no loop/)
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

describe('reads that grew with their input, uncharged', () => {
  const big = new Environment({ limits: { maxCost: 1_000_000 } })
  const many = Array.from({ length: 16_384 }, (_, i) => i)

  it('a map literal of int keys is built in linear time', () => {
    const literal = `{${Array.from({ length: 20_000 }, (_, i) => `${i}: 0`).join(', ')}}`
    const start = performance.now()
    assert.equal(run(`size(${literal})`), 20_000n)
    assert.ok(performance.now() - start < 1_000)
  })

  it('a lookup by a key of another numeric type takes one step', () => {
    const m = new Map(Array.from({ length: 100_000 }, (_, i) => [BigInt(i), 0n]))
    const start = performance.now()
    for (let i = 0; i < 1_000; i++) assert.throws(() => run('m[0.5]', { m }), /no such key/)
    assert.equal(run('m[7.0]', { m }), 0n)
    assert.ok(performance.now() - start < 1_000)
  })

  it('indexing a string, comparing strings or bytes, and size() of an object are charged', () => {
    const s = 'a'.repeat(1_000_000)
    for (const src of ['l.all(i, s[0] == "a")', 'l.all(i, s == t)', 'l.all(i, s < t)', 'l.all(i, size(o) > 0)']) {
      assert.throws(() => big.run(src, { l: many, s, t: s, o: Object.fromEntries(many.map((i) => [`k${i}`, i])) }), /cost limit exceeded/, src)
    }
  })

  it('a search for a long pattern is linear', () => {
    const start = performance.now()
    const s = 'a'.repeat(600_000)
    const p = 'a'.repeat(299_999) + 'b'
    assert.equal(run('s.lastIndexOf(p)', { s, p }), -1n)
    assert.equal(run('s.indexOf(p)', { s, p }), -1n)
    assert.equal(run('s.contains(p)', { s, p }), false)
    assert.deepEqual(run('(s + p + s).split(p).size()', { s, p }), 2n)
    assert.ok(performance.now() - start < 1_000)
  })

  it('duration() and timestamp() refuse strings no value needs', () => {
    assert.throws(() => run(`duration("${'1'.repeat(2_000)}")`), /that long/)
    assert.throws(() => run(`timestamp("${'1'.repeat(2_000)}")`), /that long/)
    assert.equal(run('duration("1h30m") == duration("90m")'), true)
  })
})

describe('optionals nest as they are made', () => {
  it('only an element marked ? is unwrapped', () => {
    assert.deepEqual(run('[?optional.none(), ?optional.of(2)]'), [2n])
    assert.equal(run('size([optional.none()])'), 1n)
    assert.equal(run('[optional.of(1)][0].value()'), 1n)
    assert.throws(() => run('[?1]'), /optional element requires optional/)
  })

  it('an optional field holding an optional is one in another', () => {
    assert.equal(new Environment().check('{"a": optional.of(1)}.?a'), 'optional<optional<int>>')
    assert.equal(run('{"a": optional.of(1)}.?a.value().value()'), 1n)
  })

  it('null is no optional', () => {
    assert.throws(() => new Environment().check('null.orValue(1)'), CheckError)
    assert.throws(() => run('null.orValue(1)'), /orValue\(\) requires optional/)
  })
})

describe('uint flags', () => {
  it('do not outlive what overwrote them', () => {
    assert.equal(run('size([1u]) - size([1u, 2u])'), -1n)
    assert.equal(run('-int(5u)'), -5n)
  })

  it('follow uint() and type()', () => {
    assert.throws(() => run('uint(1) - uint(2)'), /unsigned integer overflow/)
    assert.equal(run('type(1u) == uint'), true)
    assert.equal(run('type(uint(1)) == uint'), true)
  })
})

describe('a dyn argument widens a type parameter', () => {
  it('bound before it', () => {
    const typed = new Environment().registerVariable('x', 'dyn')
    assert.equal(typed.check('([1] + x)[1]'), 'dyn')
    assert.equal(typed.run('([1] + x)[1]', { x: ['a'] }), 'a')
  })
})

describe('third review', () => {
  const full = new Environment({ limits: { maxAstNodes: 1_000, maxDepth: 32, maxCost: 1_000_000 }, library: { exclude: ['matches'] } })

  it('charAt and the other index arguments take ints only', () => {
    for (const src of ['"abc".charAt(["constructor", 1][0])', '"abc".charAt(["length", 1][0])', '"abc".charAt([1.5, 1][0])']) {
      assert.throws(() => full.run(src), /requires an int index/, src)
    }
    assert.throws(() => run('"abc".substring(dyn("1"))'), /int indexes/)
    assert.equal(run('"abc".charAt(1)'), 'b')
  })

  it('math.greatest and math.least take numbers only', () => {
    assert.throws(() => run('math.greatest(dyn(["a", "b"]))'), /requires numbers/)
    assert.equal(run('math.greatest([1, 3, 2])'), 3n)
    assert.equal(run('math.least(2.5, 1.5)'), 1.5)
  })

  it('a comparison of maps or objects is charged before their keys are listed', () => {
    const o = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i]))
    const start = performance.now()
    assert.throws(() => full.run('[0,1,2,3,4,5,6,7,8,9].all(i, [0,1,2,3,4,5,6,7,8,9].all(j, o != {"a": 1}))', { o }), /cost limit exceeded/)
    assert.ok(performance.now() - start < 500)
  })

  it('strings compared inside lists, and keys looked up by long strings, are charged', () => {
    const s = 'a'.repeat(1_000_000)
    const t = 'a'.repeat(1_000_000)
    assert.throws(() => full.run('[s] == [t]', { s, t }), /cost limit exceeded/)
    assert.throws(() => full.run('m[s]', { s, m: new Map([[t, 1n]]) }), /cost limit exceeded/)
    assert.throws(() => full.run('s in m', { s, m: new Map([[t, 1n]]) }), /cost limit exceeded/)
  })

  it('a fixed offset needs no time zone formatter, and a formatter built is charged', () => {
    const ts = 'timestamp("2026-01-01T00:30:00Z")'
    assert.equal(run(`${ts}.getHours("+05:30")`), 6n)
    assert.equal(run(`${ts}.getHours("-01:00")`), 23n)
    assert.equal(run(`${ts}.getDate("-01:00")`), 31n)
    assert.equal(run(`${ts}.getHours("05:30")`), 6n)
    // spellings of one zone, which a cache of 64 cannot hold: over 600 distinct ones
    const zones = Array.from({ length: 1_400 }, (_, i) => 'asia/kolkata'.split('').map((c, j) => ((i >> j) & 1 ? c.toUpperCase() : c)).join(''))
    assert.throws(() => full.run(`zones.all(z, ${ts}.getHours(z) >= 0)`, { zones }), /cost limit exceeded/)
  })

  it('a condition that is an error is the result of the ternary', () => {
    assert.throws(() => run('(user.role == "admin") ? "allow" : "deny"', { user: {} }), /no such field: 'role'/)
    assert.throws(() => run('(1/0 > 0) ? 10 : 20'), /division by zero/)
    assert.throws(() => run('"cows" ? 1 : 2'), (e) => e instanceof EvaluationError)
    assert.equal(run('(1/0 > 0 || true) ? 10 : 20'), 10n)
  })

  it('uint arithmetic the checker knows of runs as uint wherever its values come from', () => {
    const typed = new Environment().registerVariable('x', 'uint').registerVariable('y', 'uint')
    const a = { x: 1n, y: 2n }
    for (const src of ['cel.bind(z, 1u, z - 2u)', '[1u][0] - 2u', 'math.max(1u, 2u) - 3u', 'x - y', '(true ? 1u : 2u) - 3u']) {
      assert.throws(() => typed.run(src, a), /unsigned integer overflow/, src)
    }
    assert.equal(typed.run('math.bitNot(0u)', a), 18446744073709551615n)
    assert.equal(typed.run('math.bitShiftLeft(1u, 63)', a), 9223372036854775808n)
    assert.equal(typed.run('x * 9223372036854775808u', a), 9223372036854775808n)
    assert.equal(typed.run('type(x) == uint && type(x + y) == uint', a), true)
    assert.throws(() => typed.run('x / 0u', a), /division by zero/)
  })

  it('an integer literal out of range is refused', () => {
    assert.throws(() => run('9223372036854775808'), /integer literal out of range/)
    assert.throws(() => run('-9223372036854775809'), /integer literal out of range/)
    assert.throws(() => run('18446744073709551616u'), /unsigned integer literal out of range/)
    assert.equal(run('-9223372036854775808'), -9223372036854775808n)
    assert.equal(run('18446744073709551615u'), 18446744073709551615n)
  })

  it('bytecode cannot advance a host object or read a local never written', () => {
    const prog = (instrs, varTable = []) => encode({ consts: [], varTable, instrs, debugInfo: null })
    const ret = { op: OP.RETURN, operands: [] }
    const host = { items: [5n], idx: 0 }
    const advance = prog([{ op: OP.LOAD_VAR, operands: [0] }, { op: OP.ITER_NEXT, operands: [1] }, ret, ret], ['x'])
    assert.throws(() => env.evaluate(advance, { x: host }), /no iterator/)
    assert.equal(host.idx, 0)
    assert.throws(() => env.evaluate(prog([{ op: OP.LOAD_LOCAL, operands: [0] }, ret])), /read before it is written/)
  })

  it('a header that claims more than its bytes hold does not decode', () => {
    const bytes = encode({ consts: [], varTable: [], instrs: [{ op: OP.OPT_NONE, operands: [] }, { op: OP.RETURN, operands: [] }], debugInfo: null })
    const body = bytes.slice(0, bytes.length - 4)
    // the instruction count sits after the header (4), the const count (2) and the var count (2)
    new DataView(body.buffer).setUint32(8, 0x7fffffff)
    const adler32 = (b) => { let x = 1, y = 0; for (const v of b) { x = (x + v) % 65521; y = (y + x) % 65521 } return ((y << 16) | x) >>> 0 }
    const forged = new Uint8Array(body.length + 4)
    forged.set(body)
    new DataView(forged.buffer).setUint32(body.length, adler32(body))
    const start = performance.now()
    assert.throws(() => evaluate(forged, {}), (e) => e instanceof BytecodeError && /claims/.test(e.message))
    assert.ok(performance.now() - start < 50)
  })

  it('lexing stops where the node limit could no longer be met', () => {
    const start = performance.now()
    assert.throws(() => full.check('('.repeat(5_000_000) + '1'), /expression too long/)
    assert.ok(performance.now() - start < 200)
  })
})

describe('fourth review', () => {
  const full = new Environment({ limits: { maxAstNodes: 1_000, maxDepth: 32, maxCost: 1_000_000 }, library: { exclude: ['matches'] } })

  it('&& and || take bools: a right side of another kind is an error, not the result', () => {
    for (const [src, d] of [['true && d', 'false'], ['false || d', 'x'], ['[1].all(x, d)', 5n], ['[1].exists(x, d)', 'no']]) {
      assert.throws(() => run(src, { d }), /no such overload/, src)
    }
    assert.equal(run('false && d', { d: 'x' }), false)
    assert.equal(run('true || d', { d: 'x' }), true)
  })

  it('an optional of an error is the error', () => {
    assert.throws(() => run('optional.of(1/0).hasValue()'), /division by zero/)
    assert.throws(() => run('optional.ofNonZeroValue(1/0).hasValue()'), /division by zero/)
    assert.throws(() => run('size([?optional.of(1/0)])'), /division by zero/)
    assert.throws(() => run('optional.of(1).orValue(1/0)'), /division by zero/)
    assert.throws(() => run('optional.of(captured["missing"]).hasValue() ? "allow" : "deny"', { captured: {} }), /no such key/)
  })

  it('optionals compare by their values', () => {
    assert.equal(run('optional.of(1) == optional.of(1)'), true)
    assert.equal(run('optional.of(1) == optional.of(2)'), false)
    assert.equal(run('optional.none() == optional.none()'), true)
    assert.equal(run('m.?z != optional.none()', { m: {} }), false)
    assert.equal(run('m.?z == optional.none()', { m: { z: 1n } }), false)
  })

  it('duration() reads the whole string, in one pass', () => {
    assert.equal(run('duration("1h30m") == duration("5400s")'), true)
    assert.equal(run('duration(".5h") == duration("30m")'), true)
    assert.equal(run('duration("-1.5h") == duration("-90m")'), true)
    assert.throws(() => run('duration("1hxyz")'), /cannot parse/)
    assert.throws(() => run('duration("h")'), /cannot parse/)
    const start = performance.now()
    for (let i = 0; i < 2_000; i++) assert.throws(() => run(`duration("${'1'.repeat(64)}")`), /cannot parse/)
    assert.ok(performance.now() - start < 1_000)
  })

  it('an operand that would not fit its width in the bytecode is refused at compile time', () => {
    assert.throws(() => run(`math.greatest(${Array(256).fill(1).join(', ')})`), /255 arguments at most/)
    assert.equal(run(`math.greatest(${Array(255).fill(1).join(', ')})`), 1n)
    assert.throws(() => run(`[${Array(70_000).fill(1).join(', ')}]`), /too large for bytecode/)
  })

  it('uint arithmetic refuses a negative int behind dyn', () => {
    const typed = new Environment().registerVariable('d', 'dyn').registerVariable('u', 'uint')
    assert.throws(() => typed.run('d % 3u', { d: -1n, u: 1n }), /as uint/)
    assert.throws(() => typed.run('u / d', { d: -1n, u: 7n }), /as uint/)
  })

  it('a named time zone is charged per call', () => {
    const tens = '[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]'
    assert.throws(() => full.run(`cel.bind(t, timestamp("2026-01-01T00:00:00Z"), ${tens}.all(a, ${tens}.all(b, ${tens}.all(c, ${tens}.all(e, t.getDayOfWeek("NZ") >= 0)))))`), /cost limit exceeded/)
  })

  it('the token cap leaves room for every parenthesis the depth limit allows', () => {
    const env = new Environment({ limits: { maxAstNodes: 1_000, maxDepth: 32 } }).registerVariable('start', 'double')
    const term = '('.repeat(30) + 'start' + ')'.repeat(30)
    assert.equal(env.check(Array(200).fill(term).join(' + ')), 'double')
  })

  it('optional index and select', () => {
    assert.equal(run('"abc"[?1].value()'), 'b')
    assert.equal(run('"abc"[?5].hasValue()'), false)
    assert.throws(() => run('dyn(5).?a'), /cannot select field/)
  })

  it('a year before 100 is not read as 19xx', () => {
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfYear()'), 59n)
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfWeek("UTC") == timestamp("0050-03-01T00:00:00Z").getDayOfWeek()'), true)
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfYear("+01:00")'), 59n)
  })
})
