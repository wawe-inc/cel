// Expressions and bytecode written to break the sandbox, the cost limit or the VM, each as it was found.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Environment, compile, evaluate, run, EvaluationError, BytecodeError, CheckError, ParseError, LexError } from '../src/index.js'
import { encode, decode, OP } from '../src/bytecode.js'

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

  it('stringifying nested lists is charged as it goes', () => {
    costs(doubled(30, '"%s".format([a30])'))
    costs(doubled(30, '"%s".format([a30])', '["' + 'x'.repeat(1_000) + '"]'))
    costs(doubled(30, '"%s".format([{"k": a30}])'))
    assert.throws(() => env.run(doubled(30, 'dyn(a30).join(",")')), /join\(\) requires a list of strings/)
    assert.throws(() => env.run(doubled(30, 'math.greatest(dyn([a29, a29]))')), /requires numbers/)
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
    assert.equal(run('"ab".replace("", "x", 1000000)'), 'xaxbx')
    assert.ok(performance.now() - start < 200)
  })

  it('keeps its semantics', () => {
    // an empty pattern matches at the start, after each code point and at the end, as in cel-go
    assert.equal(run('"abc".replace("", "-")'), '-a-b-c-')
    assert.equal(run('"abc".replace("", "-", 2)'), '-a-bc')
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

  it('** is no operator of CEL, nor is a string indexed, nor a bool converted to a number', () => {
    assert.throws(() => run('2 ** 3'), (e) => e instanceof ParseError && /no \*\* operator/.test(e.message))
    for (const src of ['"abc"[1]', '"abc"[?1]', 'optional.of("abc")[1]']) assert.throws(() => run(src), /cannot index string/, src)
    for (const src of ['int(true)', 'uint(false)', 'double(true)']) assert.throws(() => run(src), /not supported on bool/, src)
    assert.throws(() => env.check('"abc"[1]'), CheckError)
    assert.throws(() => run('1 ^ 2'), LexError)
    for (const src of ['"\\uD800"', '"\\U0000DFFF"']) assert.throws(() => run(src), /invalid unicode code point/, src)
    assert.throws(() => run('size([1],)'), ParseError)
    assert.equal(run('size([1, 2,]) + size({"a": 1,})'), 3n)
    assert.throws(() => env.check('math.max(1, 2)'), /unknown function 'math.max' \(did you mean 'math.greatest'\?\)/)
    assert.throws(() => env.check('"A".toLowerCase()'), /did you mean 'lowerAscii'/)
    assert.throws(() => env.check('optional.ofNonZero(1)'), /did you mean 'optional.ofNonZeroValue'/)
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
  it('an object with its own toString is formatted as the map it is, never coerced', () => {
    assert.equal(run('"%s".format([o])', { o: JSON.parse('{"toString": "x", "valueOf": "y"}') }), '{toString: x, valueOf: y}')
  })

  it('an error or an optional forged in data is the map it is', () => {
    const o = JSON.parse('{"e": {"__celError": true, "message": "forged"}, "x": {"__celOptional": true, "value": 1}}')
    assert.equal(run('o.e.message == "forged" && o.x.value == 1', { o }), true)
    assert.equal(run('[o.e].size() == 1 && o.x.size() == 2', { o }), true)
    assert.throws(() => run('o.x.hasValue()', { o }), /an optional is required, got map/)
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
    assert.throws(() => env.evaluate(prog([{ op: OP.ITER_NEXT, operands: [0, 0] }, ret])), (e) => e instanceof BytecodeError && /underflow/.test(e.message))
    // it would read what the evaluation before it left below its stack
    const leak = prog([{ op: OP.STORE_LOCAL, operands: [0] }, { op: OP.LOAD_VAR, operands: [0] }, { op: OP.LOAD_LOCAL, operands: [0] }, ret], [], ['x'])
    assert.throws(() => env.evaluate(leak, { x: 1n }), /underflow/)
  })

  it('paths that meet at different depths, or run off the end, do not decode', () => {
    const one = { op: OP.PUSH_CONST, operands: [0] }
    const consts = [{ tag: 1, value: true }]
    assert.throws(() => evaluate(prog([one, { op: OP.JUMP_IF_FALSE_K, operands: [1] }, one, ret], consts), {}), /meet/)
    assert.throws(() => evaluate(prog([one], consts), {}), /without RETURN/)
  })

  it('a malformed program that decodes fails as an EvaluationError', () => {
    // ITER_NEXT over a string: the depths agree, the kind of value does not
    const bc = prog([{ op: OP.PUSH_CONST, operands: [0] }, { op: OP.ITER_NEXT, operands: [1, 0] }, ret, ret], [{ tag: 5, value: 'x' }])
    assert.throws(() => env.evaluate(bc), /malformed program/)
  })

  it('a jump back from outside the loop it returns to does not decode', () => {
    const outside = prog([
      { op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT, operands: [0] },
      { op: OP.ITER_NEXT, operands: [1, 0] }, { op: OP.JUMP, operands: [-2] }, { op: OP.JUMP, operands: [-3] },
    ])
    assert.throws(() => env.evaluate(outside, {}), /from outside its loop/)
  })

  it('a loop that makes itself a new iterator each pass is charged each pass', () => {
    const one = { op: OP.PUSH_CONST, operands: [0] }
    const spin = prog([
      one, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [0] },
      { op: OP.ITER_NEXT, operands: [5, 0] }, { op: OP.POP, operands: [] },
      one, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [0] }, { op: OP.JUMP, operands: [-6] },
      ret,
    ], [{ tag: 1, value: true }])
    assert.throws(() => env.evaluate(spin, {}), /cost limit exceeded/)
    const self = prog([{ op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT, operands: [0] }, { op: OP.ITER_NEXT, operands: [-1, 0] }, ret])
    assert.throws(() => evaluate(self, {}), /Jump back to no loop/)
  })

  it('the end of a pass jumps back only into its loop, and an accumulator never written is no value', () => {
    const t = { op: OP.PUSH_CONST, operands: [0] }
    const consts = [{ tag: 1, value: true }]
    assert.throws(() => evaluate(prog([t, { op: OP.LOOP_STORE, operands: [-1, 0] }, ret], consts), {}), /Jump back to no loop/)
    const outside = prog([
      { op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT, operands: [0] },
      { op: OP.ITER_NEXT, operands: [1, 0] }, { op: OP.JUMP, operands: [-2] }, t, { op: OP.LOOP_AND, operands: [-4, 1] }, ret,
    ], consts)
    assert.throws(() => evaluate(outside, {}), /from outside its loop/)
    const unwritten = prog([
      t, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [5] },
      { op: OP.ITER_NEXT, operands: [2, 0] }, t, { op: OP.LOOP_AND, operands: [-3, 1] },
      { op: OP.ITER_POP, operands: [] }, { op: OP.LOAD_LOCAL, operands: [1] }, ret,
    ], consts)
    assert.throws(() => evaluate(unwritten, {}), /read before it is written/)
    // ITER_NEXT2 writes the slot after its own
    const pair = prog([
      { op: OP.BUILD_LIST, operands: [0] }, { op: OP.ITER_INIT2, operands: [3] },
      { op: OP.ITER_NEXT2, operands: [0, 4] }, { op: OP.ITER_POP, operands: [] }, t, ret,
    ], consts)
    assert.equal(decode(pair).localCount, 6)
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
    const body = new Uint8Array([0x43, 0x45, 3, 0, 0, 1, 5, 0xff, 0xff, 0xff, 0xff])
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
    assert.throws(() => run('{1: "a", 1u: "b"}'), /repeated key/)
    assert.throws(() => run('{1: "a", 1.0: "b"}'), /a map key must be/)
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
    assert.throws(() => run('null.orValue(1)'), /an optional is required, got null_type/)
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
    // listing 100,000 keys takes milliseconds: the limit stops at the tenth listing, where all hundred took seconds
    assert.ok(performance.now() - start < 2_000)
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
    for (const src of ['cel.bind(z, 1u, z - 2u)', '[1u][0] - 2u', 'math.greatest(1u, 2u) - 3u', 'x - y', '(true ? 1u : 2u) - 3u']) {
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
    const advance = prog([{ op: OP.LOAD_VAR, operands: [0] }, { op: OP.ITER_NEXT, operands: [1, 0] }, ret, ret], ['x'])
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
    assert.throws(() => run('optional.of(counters["missing"]).hasValue() ? "allow" : "deny"', { counters: {} }), /no such key/)
  })

  it('or and orValue evaluate their alternative only where there is no value, as cel-go has it', () => {
    assert.equal(run('optional.of(1).orValue(1/0)'), 1n)
    assert.equal(run('optional.of(1).or(optional.of(1/0)).value()'), 1n)
    assert.throws(() => run('optional.none().orValue(1/0)'), /division by zero/)
    assert.equal(run('optional.none().or(optional.of(2)).value()'), 2n)
    assert.equal(run('optional.none().orValue(optional.none().orValue(3))'), 3n)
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
    assert.equal(run('[1, 2][?1].value()'), 2n)
    assert.equal(run('[1, 2][?5].hasValue()'), false)
    assert.equal(run('dyn(5).?a.hasValue()'), false)
  })

  it('a year before 100 is not read as 19xx', () => {
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfYear()'), 59n)
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfWeek("UTC") == timestamp("0050-03-01T00:00:00Z").getDayOfWeek()'), true)
    assert.equal(run('timestamp("0050-03-01T00:00:00Z").getDayOfYear("+01:00")'), 59n)
  })
})

describe('fifth review: against cel-go and the cel-spec tests', () => {
  it('double() and timestamp() read what cel-go reads, and nothing more', () => {
    assert.equal(run('double("-Inf")'), -Infinity)
    assert.ok(Number.isNaN(run('double("NaN")')))
    assert.equal(run('double("1_000")'), 1000)
    for (const s of [' 1', '0x10', '1e', '']) assert.throws(() => run(`double("${s}")`), /cannot parse/, s)
    assert.equal(run('int(timestamp("2024-01-01T00:00:00+01:00"))'), 1704063600n)
    for (const s of ['2024-02-30T00:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01T00:00:00', '2024-1-01T00:00:00Z']) {
      assert.throws(() => run(`timestamp("${s}")`), /cannot parse/, s)
    }
    assert.equal(run('int(timestamp("1969-12-31T23:59:59.5Z"))'), -1n)
  })

  it('reads an RFC 3339 timestamp at its fixed places, its date by the proleptic Gregorian calendar', () => {
    const env = new Environment().registerVariable('at', 'timestamp')
    const read = (s) => [run('string(timestamp(s))', { s }), env.run('string(at)', { at: s })]
    for (const [s, want] of [
      ['2000-02-29T00:00:00Z', '2000-02-29T00:00:00Z'],
      ['0000-12-31T23:30:00-01:00', '0001-01-01T00:30:00Z'],
      ['9999-12-31T23:59:59.999999999Z', '9999-12-31T23:59:59.999999999Z'],
      ['2024-07-01T09:30:00.123456789123+02:00', '2024-07-01T07:30:00.123456789Z'],
      ['2024-07-01T09:30:00.1-23:59', '2024-07-02T09:29:00.1Z'],
      ['1969-12-31T23:59:59.0000001Z', '1969-12-31T23:59:59.0000001Z'],
    ]) assert.deepEqual(read(s), [want, want], s)
    for (const s of ['1900-02-29T00:00:00Z', '2023-02-29T00:00:00Z', '2024-04-31T00:00:00Z', '2024-13-01T00:00:00Z', '2024-00-01T00:00:00Z',
      '2024-01-00T00:00:00Z', '2024-01-01T23:60:00Z', '2024-01-01T23:00:60Z', '0000-12-31T23:59:59Z', '9999-12-31T23:59:59-00:01',
      '2024-01-01T00:00:00.Z', '2024-01-01T00:00:00+24:00', '2024-01-01T00:00:00+23:60', '2024-01-01T00:00:00+0100', '2024-01-01T00:00:00Z ',
      '2024-01-01T00:00:00+01:00x', '2024-01-01T00:00:0٣Z', '2024-01-01 00:00:00Z', '2024-01-01T00:00:00z', '+2024-01-01T00:00:00Z']) {
      assert.throws(() => run('timestamp(s)', { s }), /cannot parse/, s)
      assert.throws(() => env.run('at', { at: s }), /not a timestamp/, s)
    }
  })

  it('string() writes a double and a timestamp as cel-go does', () => {
    assert.equal(run('string(1234567.0)'), '1.234567e+06')
    assert.equal(run('string(123456.0)'), '123456')
    assert.equal(run('string(0.00001)'), '1e-05')
    assert.equal(run('string(-0.0)'), '-0')
    assert.equal(run('string(timestamp("2024-02-29T23:30:15.250Z"))'), '2024-02-29T23:30:15.25Z')
    assert.equal(run('string(timestamp("2024-02-29T23:30:15.000Z"))'), '2024-02-29T23:30:15Z')
  })

  it('string functions keep to ASCII, code points and Go\'s splitting', () => {
    assert.equal(run('"ÀB".lowerAscii()'), 'Àb')
    assert.equal(run('"àb".upperAscii()'), 'àB')
    assert.equal(run('strings.quote("a\\x01b")'), '"a\\x01b"')
    assert.equal(run('"abcabc".lastIndexOf("c", 4)'), 2n)
    assert.equal(run('"abcabc".lastIndexOf("c", 1)'), -1n)
    assert.equal(run('"héllo".reverse()'), 'olléh')
    assert.throws(() => run('"abc".indexOf("b", 4)'), /index out of range: 4/)
    assert.throws(() => run('"abc".lastIndexOf("b", -1)'), /index out of range: -1/)
    assert.deepEqual(run('"a,b,c".split(",", 2)'), ['a', 'b,c'])
    assert.deepEqual(run('"a,b,c".split(",", -1)'), ['a', 'b', 'c'])
    assert.deepEqual(run('"h😀y".split("")'), ['h', '😀', 'y'])
    assert.equal(run('" \\u0085a\\ufeff ".trim()'), 'a﻿')
  })

  it('a trim of a long run of spaces is linear', () => {
    const start = performance.now()
    assert.equal(run('s.trim()', { s: ' '.repeat(200_000) + 'x' }), 'x')
    assert.ok(performance.now() - start < 200)
  })

  it('strings order by code point, folded or not', () => {
    assert.equal(run('"\\U0001F600" < "\\uFFFF"'), false)
    assert.equal(run('"\\uFFFF" < "\\U0001F600"'), true)
    assert.equal(run('a < b', { a: '\u{1F600}', b: '￿' }), false)
    assert.equal(run('a >= b', { a: '\u{1F600}', b: '￿' }), true)
  })

  it('== and != share one level with the other relations', () => {
    assert.equal(run('1 < 2 == true'), true)
    assert.throws(() => run('true == 1 < 2'), /no such overload/)
    assert.equal(run('1 == 1 in [true]'), true)
  })

  it('arithmetic and the math functions fail where cel-go does', () => {
    assert.throws(() => run('(-9223372036854775807 - 1) % -1'), /overflow/)
    assert.equal(run('-duration("1s") == duration("-1s")'), true)
    assert.throws(() => run('math.greatest(1.0, double("NaN"))'), /NaN/)
    assert.equal(run('duration("1.5s").getMilliseconds()'), 500n)
  })

  it('undefined from the host is no value, as a list element, a map entry or a custom function result', () => {
    assert.throws(() => run('l[0]', { l: [undefined] }), /no value/)
    assert.equal(run('l[?0].hasValue()', { l: [undefined] }), false)
    const m = new Map([['a', undefined], ['n', null]])
    assert.deepEqual(['has(m.a)', 'm.?a.hasValue()', '"a" in m', 'has(m.n)', 'm.?n.hasValue()'].map(src => run(src, { m })), [false, false, false, true, true])
    assert.throws(() => run('m["a"]', { m }), /no such key/)
    const env = new Environment().registerFunction('nothing(): int', () => undefined)
    assert.throws(() => env.run('nothing()'), (e) => e instanceof EvaluationError && /a custom function gave undefined/.test(e.message))
  })

  it('format refuses an argument no clause takes, as cel-go does', () => {
    assert.throws(() => run('"%s".format(["a", "b"])'), (e) => e.code === 'invalid_argument' && /too many arguments \(expected 1, got 2\)/.test(e.message))
    assert.throws(() => run('"x".format([1])'), /too many arguments/)
    assert.equal(run('"%s-%d".format(["a", 1])'), 'a-1')
  })

  it('a time zone is an IANA name or an offset of hours and minutes, as cel-go reads one', () => {
    for (const [tz, hour] of [['+5:30', 5n], ['5:30', 5n], ['-0:30', 23n], ['+005:30', 5n]]) {
      assert.equal(run('timestamp("2024-01-01T00:00:00Z").getHours(tz)', { tz }), hour, tz)
    }
    for (const tz of ['+0530', '+05', '+24:00', '+5:60', '+:30', 'Nowhere/Zone', 'Local']) {
      assert.throws(() => run('timestamp("2024-01-01T00:00:00Z").getHours(tz)', { tz }), /invalid timezone/, tz)
    }
    assert.throws(() => run('timestamp("2024-01-01T00:00:00Z").getMilliseconds("Nowhere/Zone")'), /invalid timezone/)
    assert.equal(run('timestamp("2024-01-01T00:00:00Z").getHours("-23:59")'), 0n)
  })

  it('selecting through an optional is optional selection, of a map or an object only', () => {
    assert.equal(run('optional.of({"a": 1})["b"].hasValue()'), false)
    assert.equal(run('{"a": {"b": 1}}.?a.c.hasValue()'), false)
    assert.equal(run('has(optional.of({"a": 1}).a)'), true)
    assert.throws(() => run('optional.of(1).a'), /cannot select field/)
    assert.throws(() => run('optional.of(1)["a"]'), /cannot index/)
    assert.equal(run('has(dyn(5).a)'), false)
    assert.equal(run('dyn(5).?a.hasValue()'), false)
    const env = new Environment().registerType('Box', { qty: 'double' }).registerVariable('p', 'optional<Box>')
    assert.equal(env.check('p.qty'), 'optional<double>')
    assert.equal(env.check('has(p.qty)'), 'bool')
  })

  it('optMap and optFlatMap bind their target once, so a chain of them stays linear', () => {
    assert.equal(run('optional.of(42).optMap(y, y + 1).value()'), 43n)
    assert.equal(run('{"k": {"s": 1}}.?k.optFlatMap(k, k.?s).value()'), 1n)
    assert.equal(run('optional.none().optMap(y, y + 1).hasValue()'), false)
    assert.throws(() => run('dyn(5).optMap(x, x)'), /an optional is required/)
    assert.throws(() => new Environment().registerVariable('o', 'optional<int>').check('o.optFlatMap(x, x)'), /must be optional/)
    const chain = 'optional.of(1)' + '.optMap(x, x + 1)'.repeat(40)
    const start = performance.now()
    assert.equal(run(chain + '.value()'), 41n)
    assert.ok(performance.now() - start < 200)
  })

  it('optional map entries, quoted field names and the literals around them', () => {
    assert.deepEqual(run('{?"k": optional.none(), "j": 1}'), new Map([['j', 1n]]))
    assert.deepEqual(run('{?"k": optional.of(2)}'), new Map([['k', 2n]]))
    assert.throws(() => run('{?"k": 1}'), /requires optional/)
    assert.equal(run('{"content-type": 1}.`content-type`'), 1n)
    assert.equal(run('has({"a.b": 1}.`a.b`)'), true)
    assert.throws(() => run('{"x": 1}.`x`()'), /cannot be called/)
    assert.throws(() => run('{}.?a(1)'), /cannot be called/)
    assert.equal(run('2.?b.hasValue()'), false)
    assert.throws(() => run('{1.5: 1}'), /a map key must be/)
    assert.throws(() => run('{null: 1}'), /a map key must be/)
  })

  it('a built-in called with arguments none of its overloads takes is refused, unchecked or by hand', () => {
    assert.throws(() => run('"xyz" + string("abc".contains())'), (e) => e instanceof CheckError && /takes 0 arguments/.test(e.message))
    assert.throws(() => run('"42".split("2", 1, 1)'), /takes 3 arguments/)
    const prog = (instrs, consts) => encode({ consts, varTable: [], instrs, debugInfo: null })
    const s = { op: OP.PUSH_CONST, operands: [0] }
    // CONTAINS of one argument would take the value beneath it as its receiver
    const bc = prog([s, s, { op: OP.CALL, operands: [0, 1] }, { op: OP.POP, operands: [] }, { op: OP.RETURN, operands: [] }], [{ tag: 5, value: 'x' }])
    assert.throws(() => evaluate(bc, {}), (e) => e instanceof BytecodeError && /cannot take 1 arguments/.test(e.message))
    assert.throws(() => evaluate(prog([s, { op: OP.CALL, operands: [99, 1] }, { op: OP.RETURN, operands: [] }], [{ tag: 5, value: 'x' }]), {}), BytecodeError)
  })

  it('filter and map append in place, so their cost grows with the list, not its square', () => {
    const full = new Environment({ limits: { maxCost: 1_000_000 } }).registerVariable('l', 'list<int>')
    const l = Array.from({ length: 20_000 }, (_, i) => BigInt(i))
    assert.equal(full.run('l.filter(x, x % 2 == 0).size()', { l }), 10_000n)
    assert.equal(full.run('l.map(x, x * 2).size()', { l }), 20_000n)
    assert.equal(full.run('l.map(x, x > 5, x).size()', { l }), 19_994n)
    assert.throws(() => run('[1, 0].map(x, 2 / x)'), /division by zero/)
    assert.deepEqual(run('[[1, 2], [3]].map(a, a.map(x, x * 10))'), [[10n, 20n], [30n]])
  })

  it('no program appends to a list it did not make', () => {
    const prog = (instrs, consts, varTable) => encode({ consts, varTable, instrs, debugInfo: null })
    const given = [1n]
    // a loop over [2] whose accumulator is the host's list
    const bc = prog([
      { op: OP.PUSH_CONST, operands: [0] }, { op: OP.BUILD_LIST, operands: [1] }, { op: OP.ITER_INIT, operands: [7] },
      { op: OP.LOAD_VAR, operands: [0] }, { op: OP.STORE_LOCAL, operands: [1] },
      { op: OP.ITER_NEXT, operands: [2, 0] }, { op: OP.LOAD_LOCAL, operands: [0] }, { op: OP.LOOP_APPEND, operands: [-3, 1] },
      { op: OP.ITER_POP, operands: [] }, { op: OP.LOAD_LOCAL, operands: [1] }, { op: OP.RETURN, operands: [] },
    ], [{ tag: 2, value: 2n }], ['l'])
    assert.throws(() => evaluate(bc, { l: given }), /LOOP_APPEND to no list being built/)
    assert.deepEqual(given, [1n])
  })

  it('two-variable comprehensions take a list\'s indices or a map\'s keys with their values, typed', () => {
    const env = new Environment()
      .registerVariable('counters', 'map<string, double>')
      .registerVariable('lines', 'list<string>')
    assert.equal(env.check('counters.all(k, v, v >= 0.0)'), 'bool')
    assert.equal(env.check('counters.transformMap(k, v, v * 2.0)'), 'map<string, double>')
    assert.equal(env.check('lines.transformList(i, s, i > 0, s.size())'), 'list<int>')
    assert.equal(env.check('lines.transformMap(i, s, s)'), 'map<int, string>')
    assert.throws(() => env.check('counters.exists(k, v, k == 1)'), /no such overload/)
    assert.throws(() => env.check('lines.all(i, i, true)'), /must differ/)
    assert.deepEqual(env.run('counters.transformMap(k, v, k != "b", v * 2.0)', { counters: { a: 1, b: 2 } }), new Map([['a', 2]]))
    assert.equal(env.run('lines.existsOne(i, s, i == 1 && s == "y")', { lines: ['x', 'y'] }), true)
  })

  it('no program inserts into a map it did not make, and a map\'s keys and values are charged as they are listed', () => {
    const prog = (instrs, consts, varTable) => encode({ consts, varTable, instrs, debugInfo: null })
    const given = new Map()
    const k = { op: OP.PUSH_CONST, operands: [0] }
    const bc = prog([{ op: OP.LOAD_VAR, operands: [0] }, k, k, { op: OP.INSERT, operands: [] }, { op: OP.RETURN, operands: [] }], [{ tag: 5, value: 'k' }], ['m'])
    assert.throws(() => evaluate(bc, { m: given }), /INSERT into no map being built/)
    assert.equal(given.size, 0)
    const big = new Map(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, i]))
    costs('m.exists(k, v, false)', { m: big })
  })

  it('base64 of bytes, read back with its padding or without', () => {
    assert.equal(run('base64.encode(b"ab")'), 'YWI=')
    assert.deepEqual(run('base64.decode("YWI")'), new Uint8Array([97, 98]))
    // as Go reads it: line breaks skipped, the bits past the last byte unchecked, padding all or nothing
    assert.deepEqual(run('base64.decode("YR==\\n")'), new Uint8Array([97]))
    for (const s of ['Y', 'a$b=', 'YQ=', 'YQ===', 'Y Q==']) assert.throws(() => run(`base64.decode("${s}")`), /cannot read/, s)
  })

  it('the lists and sets extensions and math.sqrt, as cel-go has them', () => {
    assert.deepEqual(run('[3, 1, 2].sort()'), [1n, 2n, 3n])
    assert.deepEqual(run('["b", "a", "é"].sort()'), ['a', 'b', 'é'])
    assert.throws(() => run('[1, 2.0].sort()'), /same type/)
    assert.throws(() => run('[[1]].sort()'), /comparable/)
    assert.deepEqual(run('[3, 1, 2].sortBy(x, -x)'), [3n, 2n, 1n])
    assert.deepEqual(run('[1, 1.0, 1u, 2].distinct()'), [1n, 2n])
    assert.deepEqual(run('[1, [2, [3, 4]]].flatten()'), [1n, 2n, [3n, 4n]])
    assert.throws(() => run('[1].flatten(-1)'), /non-negative/)
    assert.deepEqual(run('[1, 2, 3, 4].slice(1, 3)'), [2n, 3n])
    assert.throws(() => run('[1, 2, 3].slice(0, 4)'), /list is length 3/)
    assert.deepEqual(run('[1, 2].reverse()'), [2n, 1n])
    assert.deepEqual(run('lists.range(3)'), [0n, 1n, 2n])
    assert.throws(() => run('lists.range(1000001)'), /exceeds maximum/)
    assert.equal(run('sets.contains([1, 2.0, 3u], [1.0, 2u, 3])'), true)
    assert.equal(run('sets.equivalent([1], [1u, 1.0])'), true)
    assert.equal(run('sets.intersects([[1], [2, 3]], [[1, 2], [2, 3.0]])'), true)
    assert.equal(run('math.sqrt(81)'), 9)
    assert.ok(Number.isNaN(run('math.sqrt(-15)')))
    const env = new Environment().registerType('Order', { qty: 'double', at: 'timestamp' }).registerVariable('orders', 'list<Order>')
    assert.equal(env.check('orders.sortBy(o, o.at).map(o, o.qty)'), 'list<double>')
    assert.throws(() => env.check('orders.sortBy(o, o)'), /must be comparable/)
  })

  it('a sort, a range, a set product or a distinct is charged before it runs', () => {
    const big = Array.from({ length: 200_000 }, (_, i) => i / 7)
    costs('l.sort().size() > 0', { l: big })
    costs('sets.intersects(l, l)', { l: big.slice(0, 5_000) })
    costs('lists.range(1000000).size() > 0')
    costs('l.distinct().size() > 0', { l: big })
  })

  it('a variable is named by an identifier or a dotted name, and a constant by an identifier', () => {
    assert.throws(() => new Environment().registerVariable('a-b', 'int'), /cannot name a variable/)
    assert.throws(() => new Environment().registerConstant('a.b', 'int', 1n), /cannot name a constant/)
    assert.throws(() => new Environment().registerConstant('a-b', 'int', 1n), /cannot name a constant/)
  })

  it('format() takes every clause of cel-spec, and pays for nested values as it writes them', () => {
    assert.equal(run('"%.2f".format([2.5])'), '2.50')
    assert.equal(run('"%.0f %.0f".format([2.5, 3.5])'), '2 4')
    assert.equal(run('"%e".format([1052.032911275])'), '1.052033e+03')
    assert.equal(run('"%x %X %o %b".format([255, "hi", 8, 5])'), 'ff 6869 10 101')
    assert.equal(run('"%s".format([{"b": [1, 2.5], "a": duration("90s")}])'), '{a: 90s, b: [1, 2.5]}')
    assert.equal(run('"%s".format([1e21])'), '1000000000000000000000')
    assert.throws(() => run('"%.101f".format([1.0])'), /precision 101 exceeds 100/)
    assert.throws(() => run('"%d".format([null])'), /cannot take/)
  })
})

describe('sixth review: the work of the new functions charged, and their types held', () => {
  const doubled = (k, body) => {
    let src = 'cel.bind(a0, "aa", '
    for (let i = 1; i <= k; i++) src += `cel.bind(a${i}, a${i - 1} + a${i - 1}, `
    return src + body + ')'.repeat(k + 1)
  }

  it('ordering long strings reads no further than where they differ, and a sort pays for their length', () => {
    const full = new Environment({ limits: { maxCost: 1_000_000 } }).registerVariable('x', 'string')
    const start = performance.now()
    assert.equal(full.run('lists.range(20000).exists(i, "a" > x)', { x: 'a'.repeat(1_000_000) }), false)
    assert.ok(performance.now() - start < 500)
    costs(doubled(16, 'lists.range(100000).exists(i, "a" > a16)'))
    costs(doubled(15, 'lists.range(16000).map(i, i % 2 == 0 ? a15 : a15 + "b").sort().size() > 0'))
  })

  it('indexing a list in an optional gives an optional', () => {
    assert.equal(run('optional.of(["a", "b"])[1].value()'), 'b')
    assert.equal(new Environment().check('optional.of(["a", "b"])[1]'), 'optional<string>')
  })

  it('optional.ofNonZeroValue of an object is charged its keys', () => {
    const o = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, BigInt(i)]))
    costs('lists.range(1000).exists(i, !optional.ofNonZeroValue(o).hasValue())', { o })
  })

  it('%s pays for what it writes, a double of 326 characters included', () => {
    costs('cel.bind(l, lists.range(1000).map(i, 5e-324), "%s".format([lists.range(800).map(i, l)]).size() > 0)')
  })

  it('selecting through an optional of an optional is refused, as in cel-go', () => {
    assert.throws(() => run('optional.of(optional.of({"a": 1})).a'), /cannot select field/)
    assert.throws(() => new Environment().check('optional.of(optional.of({"a": 1})).a'), /cannot select field/)
  })

  it('what the compiler makes never fails as a malformed program', () => {
    assert.throws(() => run('{1: 2}.sortBy(x, x)'), /sortBy\(\) requires a list, got map/)
    assert.throws(() => run('math.greatest()'), (e) => e instanceof CheckError)
    assert.throws(() => run('l.map(x, x)', { l: [1n, undefined] }), /no value: an element left undefined/)
    let deep = []
    for (let i = 0; i < 200_000; i++) deep = [deep]
    assert.throws(() => run('l.flatten(1000000)', { l: deep }), /nested too deeply/)
  })

  it('a leading U+FEFF is a character, and -0.0 a constant of its own', () => {
    assert.equal(run('"\\ufeffa".size()'), 2n)
    assert.equal(run('x == "\\ufeffa"', { x: '﻿a' }), true)
    assert.equal(run('string(b"\\xef\\xbb\\xbfa").size()'), 2n)
    assert.equal(run('string(0.0) + string(-0.0)'), '0-0')
  })

  it('%s formats a map of the activation\'s objects as it does a Map', () => {
    assert.equal(run('"%s".format([m])', { m: { b: 2n, a: 1n } }), '{a: 1, b: 2}')
  })

  it('double(), timestamp() and base64.decode() read what cel-go reads', () => {
    assert.equal(run('double("0x1p3")'), 8)
    assert.equal(run('double("1e1_0")'), 1e10)
    assert.throws(() => run('double("-nan")'), /cannot parse/)
    assert.equal(run('int(timestamp("2024-01-01T00:00:00.1234567891Z"))'), 1704067200n)
    assert.throws(() => run('timestamp("2024-01-01t00:00:00z")'), /cannot parse/)
    assert.deepEqual(run('base64.decode("aGVsbG9=")'), new TextEncoder().encode('hello'))
  })
})

describe('cel-go\'s list, optional, encoder and comprehension extensions', () => {
  it('relates lists as sets: hasAll, hasAny, hasExactly, hasOnly', () => {
    for (const [src, want] of [
      ['[1, 2, 3].hasAll([])', true], ['[1, 2.0, 3u].hasAll([1.0, 2u, 3])', true], ['[1, 2, 3].hasAll([2, 4])', false],
      ['[[1], [2, 3]].hasAny([[1, 2], [2, 3.0]])', true], ['[1].hasAny([])', false], ['[1].hasExactly([1u, 1.0])', true],
      ['[1, 2].hasExactly([1, 2, 3])', false], ['[1, 1, 2].hasOnly([1, 2, 3])', true], ['[1].hasOnly([])', false], ['[].hasOnly([1])', true],
    ]) assert.equal(run(src), want, src)
  })

  it('unwraps a list of optionals, and writes base64url', () => {
    assert.deepEqual(run('optional.unwrap([optional.of(1), optional.none(), optional.of(2)])'), [1n, 2n])
    assert.deepEqual(run('[optional.of(1), optional.none()].unwrapOpt()'), [1n])
    assert.equal(run('base64.encodeUrl(b"\\xff\\xff\\xff") + base64.encodeUrl(b"hello")'), '____aGVsbG8=')
    assert.deepEqual(run('base64.decodeUrl("____")'), new Uint8Array([255, 255, 255]))
    assert.deepEqual(run('base64.decodeUrl("aGVsbG8")'), new TextEncoder().encode('hello'))
    assert.throws(() => run('base64.decodeUrl("+/")'), /cannot read/)
  })

  it('builds a map of the entries each element gives, a repeated key an error', () => {
    assert.deepEqual(run('{"greeting": "hello"}.transformMapEntry(k, v, {v: k})'), new Map([['hello', 'greeting']]))
    assert.deepEqual(run('[1, 2, 3].transformMapEntry(i, v, v > 1, {v: i})'), new Map([[2n, 1n], [3n, 2n]]))
    assert.deepEqual(run('[1, 2].transformMapEntry(i, v, {v: i, v * 10: i})').size, 4)
    assert.throws(() => run('{"a": "x", "b": "x"}.transformMapEntry(k, v, {v: k})'), /repeated key/)
    assert.throws(() => new Environment().check('[1].transformMapEntry(i, v, v)'), /takes an expression of a map/)
  })
})

describe('lists: first, last and math.sum', () => {
  const env = new Environment()
    .registerVariable('ints', 'list<int>').registerVariable('us', 'list<uint>').registerVariable('ds', 'list<double>').registerVariable('xs', 'list<dyn>')
  it('give the first and the last element as an optional, none of an empty list', () => {
    assert.deepEqual(env.run('[ints.first().value(), ints.last().value()]', { ints: [3n, 5n, 7n] }), [3n, 7n])
    assert.equal(env.run('ints.first().hasValue() || ints.last().hasValue()', { ints: [] }), false)
    assert.equal(env.check('ints.last()'), 'optional<int>')
  })
  it('sums a list of one kind of number to that kind, an empty one to its zero', () => {
    assert.equal(env.run('math.sum(ints)', { ints: [1n, 2n, 3n] }), 6n)
    assert.equal(env.run('math.sum(ds)', { ds: [0.5, 0.25] }), 0.75)
    assert.equal(env.run('math.sum(ds)', { ds: [] }), 0)
    assert.equal(env.run('type(math.sum(us)) == uint && math.sum(us) == 3u', { us: [1n, 2n] }), true)
    assert.equal(env.check('math.sum(ds)'), 'double')
  })
  it('refuses what is no list of numbers, mixes CEL does not add, and overflow', () => {
    assert.throws(() => env.check('math.sum(["a"])'), CheckError)
    assert.throws(() => env.run('math.sum(xs)', { xs: [1n, 2.5] }), /no such overload/)
    assert.throws(() => env.run('math.sum(xs)', { xs: ['a'] }), /takes numbers/)
    assert.throws(() => env.run('math.sum(ints)', { ints: [9223372036854775807n, 1n] }), /overflow/)
    assert.throws(() => env.run('math.sum(us)', { us: [18446744073709551615n, 1n] }), /overflow/)
  })
  it('charges the list it sums', () => {
    const tight = new Environment({ limits: { maxCost: 1000 } }).registerVariable('ints', 'list<int>')
    assert.throws(() => tight.run('math.sum(ints)', { ints: Array(5000).fill(1n) }), /cost limit/)
  })
})

describe('error codes', () => {
  const env = new Environment({ limits: { maxCost: 1000, maxAstNodes: 50 } })
    .registerEnum('Status', ['NEW', 'SHIPPED'])
    .registerType('Order', { qty: 'int', status: 'Status', ratio: 'decimal' })
    .registerVariable('orders', 'list<Order>').registerVariable('m', 'map<string, int>')
    .registerFunction('boom(): int', () => { throw new RangeError('host') })
  const activation = { orders: [{ qty: 1n, status: 'NEW', ratio: null }], m: {} }
  const error = (src) => { try { env.run(src, activation) } catch (e) { return e } assert.fail(`${src} threw nothing`) }

  it('tells each kind of error by a code, and where an expression has it, its line and column as fields', () => {
    const cases = {
      'orders[0].qtty': ['CheckError', 'unknown_field'], 'orders[0].status == "SHIPED"': ['CheckError', 'enum_value'],
      'sizee(orders)': ['CheckError', 'unknown_function'], 'orders.exist(o, true)': ['CheckError', 'unknown_function'],
      'orders[0].qty + 1.5': ['CheckError', 'no_such_overload'], 'order[0].qty': ['CompileError', 'unknown_variable'],
      '1 +': ['ParseError', 'syntax'], '"abc': ['LexError', 'syntax'], [`[${'1,'.repeat(60)}1]`]: ['ParseError', 'too_large'],
      '1 / 0 == 1': ['EvaluationError', 'division_by_zero'], 'orders[5].qty == 1': ['EvaluationError', 'index_out_of_bounds'],
      'm["x"] == 1': ['EvaluationError', 'no_such_key'], 'orders[0].ratio > 1': ['EvaluationError', 'null_value'],
      'lists.range(5000).all(i, true)': ['EvaluationError', 'cost_exceeded'], '9223372036854775807 + 1 > 0': ['EvaluationError', 'overflow'],
      'int("x") > 0': ['EvaluationError', 'invalid_argument'],
    }
    for (const [src, [name, code]] of Object.entries(cases)) {
      const e = error(src)
      assert.equal(e.name, name, src)
      assert.equal(e.code, code, src)
      if (name !== 'EvaluationError') assert.ok(Object.keys(e).includes('line') && Number.isInteger(e.line) && Number.isInteger(e.col), src)
      else assert.equal(e.line, undefined, src)
    }
  })

  it('gives an evaluation error a stack of its name and message, without the VM\'s frames, and no line unless in debug mode', () => {
    const e = error('1 / 0 == 1')
    assert.equal(e.stack, 'EvaluationError: division by zero')
    assert.equal(e.line, undefined)
    assert.deepEqual(Object.keys(e), ['name', 'code', 'instrIndex'])
    assert.deepEqual(JSON.parse(JSON.stringify(e)), { name: 'EvaluationError', code: 'division_by_zero', instrIndex: e.instrIndex })
    const debug = new Environment().registerVariable('a', 'int').enableDebug()
    assert.throws(() => debug.run('a / 0', { a: 1n }), (d) => d.stack === 'EvaluationError: division by zero at 1:3' && d.line === 1 && d.col === 3)
  })

  it('leaves Error.stackTraceLimit as it found it, however making an evaluation error ends', () => {
    const limit = Error.stackTraceLimit
    // as the stack running out inside the Error constructor ends it, which an expression can bring about
    const unreadable = { toString() { throw new RangeError('Maximum call stack size exceeded') } }
    assert.throws(() => new EvaluationError(unreadable), RangeError)
    assert.equal(Error.stackTraceLimit, limit)
  })

  it('fails as an evaluation error where the host made Error.stackTraceLimit read-only after loading the library', () => {
    const before = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')
    Object.defineProperty(Error, 'stackTraceLimit', { ...before, writable: false })
    try {
      assert.throws(() => run('1 / 0'), (e) => e instanceof EvaluationError && e.code === 'division_by_zero')
    } finally {
      Object.defineProperty(Error, 'stackTraceLimit', before)
    }
  })

  it('places an unknown function or method found without an environment, with its code', () => {
    for (const [src, col] of [['foo(1)', 1], ['"a".nope()', 5]]) {
      assert.throws(() => compile(src, { cache: false }), (e) => e.name === 'CompileError' && e.code === 'unknown_function' && e.line === 1 && e.col === col, src)
    }
  })

  it('names what an unknown name is about and what it may misspell', () => {
    for (const [src, subject, near] of [['orders[0].qtty', 'qtty', 'qty'], ['order[0].qty', 'order', 'orders'], ['sizee(orders)', 'sizee', 'size'], ['orders.exist(o, true)', 'exist', 'exists'], ['Status.SHIPED', 'SHIPED', 'SHIPPED']]) {
      const e = error(src)
      assert.equal(e.subject, subject, src)
      assert.match(e.message, new RegExp(`did you mean '${near}'\\?`), src)
    }
    assert.deepEqual(error('math.abs("x")').args, ['string'])
  })

  it('reads a code from what the VM wrote, never from what the expression or its data did', () => {
    for (const [src, code] of [['m["by zero"] == 1', 'no_such_key'], ['m["x\' by zero \'y"] == 1', 'no_such_key'], ['"x".matches("\\\\p{overflow}")', 'invalid_pattern'], ['"x".matches("[[:by zero:]]")', 'invalid_pattern']]) {
      assert.equal(error(src).code, code, src)
    }
  })

  it('leaves an error a custom function throws as it is', () => {
    const e = error('boom() == 1')
    assert.ok(e instanceof RangeError && e.code === undefined)
  })
})

describe('matches: RE2 in linear time', () => {
  const env = new Environment({ limits: { maxCost: 100_000 } }).registerVariable('s', 'string').registerVariable('p', 'string')
  const m = (pattern, text) => env.run('s.matches(p)', { s: text, p: pattern })

  it('takes RE2\'s syntax, as cel-spec has it', () => {
    for (const [pattern, text, want] of [
      ['(?i)hello', 'HeLLo', true], ['\\Ahello\\z', 'hello', true], ['\\Ahello\\z', 'hello\n', false], ['(?m)^b$', 'a\nb\nc', true], ['^b$', 'a\nb\nc', false],
      ['(?s)a.c', 'a\nc', true], ['a.c', 'a\nc', false], ['\\Qa.b\\E', 'axb', false], ['(?P<year>\\d{4})-(?<month>\\d{2})', '2026-12', true],
      ['[[:alpha:]]+\\d', 'ab1', true], ['[[:^digit:]]', '123', false], ['\\p{Greek}+', 'αβγ', true], ['\\pL', '123', false], ['\\bword\\b', 'swordfish', false],
      ['(?i:AB)c', 'abC', false], ['(?i)a|B', 'b', true], ['x{2,3}y', 'xxxy', true], ['\\x{1F600}', '😀', true], ['(a+)+$', 'aaa', true],
    ]) assert.equal(m(pattern, text), want, `${pattern} on ${JSON.stringify(text)}`)
  })

  it('holds to RE2 where JavaScript parts from it, as Go\'s regexp answers', () => {
    for (const [pattern, text, want] of [
      ['(?i)k', '\u212a', true], ['(?i)S', 'ſ', true], ['(?i)[^k]', '\u212a', false], ['(?i)\\W', 'ſ', false], ['(?i)[[:^lower:]]', 'A', false],
      ['(?i)\\p{Lu}', 'a', true], ['(?i)\\P{Lu}', 'a', false], ['(?i)ı', 'I', false], ['(?i)İ', 'i', false], ['(?i)ß', 'ẞ', true], ['(?i)σ', 'ς', true],
      ['(?i)[a-z]', '\u212a', true], ['(?i)ǅ', 'ǆ', true], ['(?i)\\x{1F80}', 'ᾈ', true], ['(?i)θ', 'ϴ', true], ['(?i)\\w', '\u212a', true], ['(?i)[\\W]', '\u212a', false],
      ['^\\Qa.b\\E*$', 'a.', true], ['^\\Qa.b\\E*$', 'a.bbb', true], ['^\\Qa.b\\E*$', 'a.ba.b', false], ['^x(?i)*y$', 'y', true], ['^x\\Q\\E*y$', 'xxy', true],
      ['^x{01}$', 'x{01}', true], ['^(?)a$', 'a', true], ['^\\x{000041}$', 'A', true], ['^[[:alpha:]-z]+$', 'a-z', true], ['^[a-b-c]$', '-', true], ['^[]a]$', ']', true],
      ['\\p{^Greek}', 'α', false], ['\\PL', '1', true], ['\\pN', '٣', true], ['^\\101\\0$', 'A\u0000', true], ['(?m)$', 'a\nb', true], ['(?U)a+?b', 'aab', true],
    ]) assert.equal(m(pattern, text), want, `${pattern} on ${JSON.stringify(text)}`)
  })

  it('refuses what RE2 refuses, as an error of its own code', () => {
    for (const pattern of [
      '(?=a)', '(?<!a)b', '\\1', 'a**', '(?>a)', 'a{1001}', '\\p{Nope}', '(a', '[z-a]', '(?i-)', '(?-)', '(?--i)', '{2}', 'a|{2}', '\\xA', '\\x{}',
      '\\x{110000}', '\\é', '\\C', '\\Z', '(?P<a-b>x)', '(?P=a)', '[[:foo:]]', '[[:foo', '\\p{Grek}', '\\p{Letter}', '\\p{Alphabetic}', 'a*+', 'x{2}{3}',
      'a{2,1}', '[\\Q]', '(?#c)', '(?:a{100}){100}', '(?:(?:(?:){1000}){1000}){1000}', '('.repeat(1_001) + ')'.repeat(1_001), '('.repeat(50_000),
    ]) {
      assert.throws(() => m(pattern, 'a'), (e) => e instanceof EvaluationError && e.code === 'invalid_pattern', pattern.slice(0, 40))
    }
  })

  it('takes cel-go\'s regex extension, its matches leftmost-first as Go\'s regexp finds them', () => {
    for (const [src, want] of [
      ["regex.replace('hello world hello', 'hello', 'hi')", 'hi world hi'], ["regex.replace('banana', 'a', 'x', 1)", 'bxnana'],
      ["regex.replace('banana', 'a', 'x', -12)", 'bxnxnx'], ["regex.replace('foo bar', '(fo)o (ba)r', '\\\\2 \\\\1')", 'ba fo'],
      ["regex.replace('test', '(.)', '$2')", '$2$2$2$2'], ["regex.replace('baaab', 'a*', '-')", '-b-b-'], ["regex.replace('abc', '', '-')", '-a-b-c-'],
      ["regex.replace('aé😀b', '.', '[\\\\0]')", '[a][é][😀][b]'], ["regex.extract('hello world', 'hello(.*)').value()", ' world'],
      ["regex.extract('item-A, item-B', 'item-(\\\\w+)').value()", 'A'], ["regex.extract('aaa', 'a+?').value()", 'a'], ["regex.extract('aaa', '(?U)a+').value()", 'a'],
      ["regex.extract('HELLO', 'hello').hasValue()", false], ["regex.extractAll('id:123, id:456', 'id:\\\\d+')", ['id:123', 'id:456']],
      ["regex.extractAll('baaab', 'a*')", ['', 'aaa', '']], ["regex.extractAll('bb', '\\\\b')", ['', '']], ["regex.extractAll('ab', '(a)|b')", ['a']],
    ]) assert.deepEqual(run(src), want, src)
    assert.throws(() => run("regex.replace('test', '(.)', '\\\\2')"), /references group 2 but regex has only 1/)
    assert.throws(() => new Environment().check("regex.extract('a', '(a)(b)')"), (e) => e.code === 'invalid_pattern')
    assert.throws(() => run("regex.extract('a', p)", { p: '(a)(b)' }), /more than one capturing group/)
  })

  it('charges a call its program, and each step the instructions it visits', () => {
    const wide = new Environment({ limits: { maxCost: 1_000_000 } }).registerVariable('s', 'string').registerVariable('p', 'string')
    let t = performance.now()
    assert.throws(() => wide.run('lists.range(40000).all(i, !"".matches("\\\\B{1000}x"))', {}), /cost limit/)
    assert.throws(() => wide.run('s.matches("(?:\\\\B{1000})*x")', { s: 'a'.repeat(10_000) }), /cost limit/)
    assert.ok(performance.now() - t < 1000)
    // a class of any width under (?i), folded by the RegExp of it, not a code point at a time
    t = performance.now()
    const wideClass = '(?i)[' + '\\x{0}-\\x{1fff}'.repeat(1_000) + ']'
    assert.equal(wide.run('s.matches(p)', { s: 'K', p: wideClass }), true)
    assert.equal(wide.run('s.matches(p)', { s: '\u{20000}', p: wideClass }), false)
    assert.ok(performance.now() - t < 500)
  })

  it('finds a match in time linear in the string, whatever the pattern, charged as it goes', () => {
    const wide = new Environment({ limits: { maxCost: 10_000_000 } }).registerVariable('s', 'string')
    let t = performance.now()
    assert.equal(wide.run('s.matches("(x+x+)+y")', { s: 'x'.repeat(20_000) }), false)
    assert.equal(wide.run('s.matches("(a|aa)+$")', { s: 'a'.repeat(5_000) + '!' }), false)
    assert.ok(performance.now() - t < 2000)
    t = performance.now()
    assert.throws(() => env.run('s.matches("(x+x+)+y")', { s: 'x'.repeat(200_000) }), /cost limit/)
    assert.ok(performance.now() - t < 2000)
  })

  it('agrees with JavaScript\'s RegExp on the syntax both take', () => {
    let seed = 42
    const pick = (n) => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed % n }
    const atom = (d) => {
      const r = pick(12)
      if (d > 3 || r < 4) return ['a', 'b', 'c', '.', '[ab]', '[^a]', '\\d', '\\w', 'x'][pick(9)]
      if (r < 7) return `(${pattern(d + 1)})`
      if (r < 9) return `(?:${pattern(d + 1)})`
      return ['^', '$', '\\b'][pick(3)]
    }
    const piece = (d) => { const a = atom(d); return /^(\^|\$|\\b)$/.test(a) ? a : a + ['', '', '', '*', '+', '?', '{1,2}', '{2}', '*?'][pick(9)] }
    function pattern(d = 0) { let s = ''; for (let i = 1 + pick(3); i > 0; i--) s += piece(d); return pick(5) === 0 ? `${s}|${pattern(d + 1)}` : s }
    for (let i = 0; i < 3000; i++) {
      const p = pattern()
      const flags = ['', 'i', 'm', 's', 'im'][pick(5)]
      let s = ''
      // short strings: JavaScript's backtracking is the reference, and gives up past a limit of its own
      for (let k = pick(8); k > 0; k--) s += 'abcxAB1 \n'[pick(9)]
      const want = new RegExp(p, `u${flags}`).test(s)
      assert.equal(m(flags ? `(?${flags})${p}` : p, s), want, `${flags} ${p} on ${JSON.stringify(s)}`)
    }
  })
})
