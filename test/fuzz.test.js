// Random expressions of a typed environment, held to what the library promises of any expression: it checks or
// is refused with an error of the library's own, it evaluates to a value or an EvaluationError and nothing else, its
// time follows its cost, the estimate of its cost is no less than what it spends over data within the sizes given,
// and analyze(), validate() and an environment made of toJSON() agree with check(); and literals fold to what they
// evaluate to. A run in CI tries ten thousand; CEL_FUZZ_RUNS and CEL_FUZZ_SEED try more, or others.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  Environment, Budget, LexError, ParseError, CheckError, CompileError, EvaluationError, run,
} from '../src/index.js'

const RUNS = Number(process.env.CEL_FUZZ_RUNS ?? 10000)
const SEED = Number(process.env.CEL_FUZZ_SEED ?? 20261203)

const env = new Environment({ limits: { maxCost: 200_000 } })
  .registerEnum('Status', ['NEW', 'SHIPPED', 'LOST'])
  .registerType('Line', { sku: 'string', price: 'decimal', qty: 'int' })
  .registerType('Order', { id: 'string', status: 'Status', qty: 'int', ratio: 'double?', at: 'timestamp', lines: 'list<Line>', tags: 'list<string>' })
  .registerVariable('orders', 'list<Order>')
  .registerVariable('prices', 'map<string, decimal>')
  .registerVariable('name', 'string')
  .registerVariable('n', 'int')
  .registerFunction('fee(decimal): decimal', (d) => (Number(d) * 0.01).toFixed(4))

const SIZES = { orders: 12, 'orders[].lines': 4, 'orders[].tags': 3, prices: 6 }
const STRING_SIZE = 16
const PATTERNS = ['^a', 'b+$', '(a|b)*c', '(x+x+)+y', '[[:alpha:]]{2,}', '(?i)new', '\\d{2}', '(a|aa)+$', '.*.*.*z', '\\bs']

function data(random) {
  const word = () => Array.from({ length: random(STRING_SIZE + 1) }, () => 'abcxyNEW1 '[random(10)]).join('')
  return {
    orders: Array.from({ length: random(SIZES.orders + 1) }, (_, i) => ({
      id: `o${i}`, status: ['NEW', 'SHIPPED', 'LOST'][random(3)], qty: BigInt(random(50) - 10),
      ratio: random(3) === 0 ? null : random(100) / 10, at: new Date(1_751_378_400_000 + random(1e9)),
      lines: Array.from({ length: random(SIZES['orders[].lines'] + 1) }, () => ({ sku: word(), price: `${random(1000)}.${random(100)}`, qty: BigInt(random(5)) })),
      tags: Array.from({ length: random(SIZES['orders[].tags'] + 1) }, word),
    })),
    prices: Object.fromEntries(Array.from({ length: random(SIZES.prices + 1) }, (_, i) => [`k${i}`, `${random(500)}.5`])),
    name: word(),
    n: BigInt(random(40) - 5),
  }
}

// an expression of about the type asked, from the shop's vocabulary; now and then one of another type, which the
// checker is to refuse
function generator(random) {
  const pick = (xs) => xs[random(xs.length)]
  let vars = 0
  const fresh = () => `v${vars++}`
  function gen(type, depth, scope) {
    const deep = depth > 3
    const orderVar = scope.order
    const lineVar = scope.line
    switch (random(20) === 0 ? pick(['int', 'bool', 'string', 'decimal', 'list']) : type) {
      case 'int': return deep ? pick(['1', 'n', '0', '-3']) : pick([
        () => `${random(100)}`, () => 'n', () => 'size(orders)', () => `(${gen('int', depth + 1, scope)} + ${gen('int', depth + 1, scope)})`,
        () => `(${gen('int', depth + 1, scope)} * 2)`, () => `math.sum(${gen('ints', depth + 1, scope)})`,
        () => orderVar ? `${orderVar}.qty` : 'orders.size()', () => lineVar ? `${lineVar}.qty` : 'n',
        () => `(${gen('bool', depth + 1, scope)} ? ${gen('int', depth + 1, scope)} : 7)`, () => `size(${gen('string', depth + 1, scope)})`,
        () => { const [a, v] = [fresh(), fresh()]; return `orders.reduce(${a}, ${v}, 0, ${a} + ${v}.qty)` },
        () => { const [a, v] = [fresh(), fresh()]; return `orders.reduce(${a}, ${v}, [0, 0], ${v}.qty < 0 ? [${a}[0] + 1, math.greatest(${a}[1], ${a}[0] + 1)] : [0, ${a}[1]])[1]` },
      ])()
      case 'bool': return deep ? pick(['true', 'n > 1', 'size(orders) == 0']) : pick([
        () => `${gen('int', depth + 1, scope)} > ${gen('int', depth + 1, scope)}`,
        () => `${gen('bool', depth + 1, scope)} && ${gen('bool', depth + 1, scope)}`,
        () => `${gen('bool', depth + 1, scope)} || !${gen('bool', depth + 1, scope)}`,
        () => { const v = fresh(); return `orders.${pick(['exists', 'all', 'exists_one'])}(${v}, ${gen('bool', depth + 1, { ...scope, order: v })})` },
        () => orderVar ? (() => { const v = fresh(); return `${orderVar}.lines.exists(${v}, ${gen('bool', depth + 1, { ...scope, line: v })})` })() : 'true',
        () => orderVar ? `${orderVar}.status == ${pick(['"NEW"', 'Status.SHIPPED', '"LOST"'])}` : 'name == "x"',
        () => orderVar ? `has(${orderVar}.ratio) && ${orderVar}.ratio > 1.5` : 'has(prices.k1)',
        () => orderVar ? `${orderVar}.ratio == null` : '"k0" in prices',
        () => `${gen('string', depth + 1, scope)}.matches(${JSON.stringify(pick(PATTERNS))})`,
        () => `${gen('string', depth + 1, scope)}.contains(${gen('string', depth + 1, scope)})`,
        () => `${gen('decimal', depth + 1, scope)} > ${pick(['1', '0.5', 'decimal("2.25")'])}`,
        () => `${gen('ints', depth + 1, scope)} == ${gen('ints', depth + 1, scope)}`,
        () => `${gen('ints', depth + 1, scope)}.${pick(['hasAll', 'hasAny', 'hasExactly', 'hasOnly'])}(${gen('ints', depth + 1, scope)})`,
        () => { const v = fresh(); return `orders.transformMapEntry(i, ${v}, {${v}.id: i}).size() > 0` },
        () => `type(${gen(pick(['int', 'string', 'decimal']), depth + 1, scope)}) == ${pick(['int', 'string', 'decimal'])}`,
        () => `size(dyn(${gen('string', depth + 1, scope)})) > 2`, () => `prices[${gen('string', depth + 1, scope)}] > 1`,
        () => `${gen('string', depth + 1, scope)} in prices`,
        () => orderVar ? `${orderVar}.at < timestamp("2025-07-10T00:00:00Z")` : 'true',
        () => `${gen('string', depth + 1, scope)} in ${gen('strings', depth + 1, scope)}`,
      ])()
      case 'string': return deep ? pick(['name', '"ab"', '""']) : pick([
        () => JSON.stringify(pick(['a', 'NEW', 'xyz', ''])), () => 'name', () => orderVar ? `${orderVar}.id` : 'name',
        () => lineVar ? `${lineVar}.sku` : 'name', () => `${gen('string', depth + 1, scope)} + ${gen('string', depth + 1, scope)}`,
        () => `${gen('string', depth + 1, scope)}.upperAscii()`, () => `${gen('strings', depth + 1, scope)}.join(",")`,
        () => `string(${gen('int', depth + 1, scope)})`, () => `"%d-%s".format([${gen('int', depth + 1, scope)}, ${gen('string', depth + 1, scope)}])`,
        () => `${gen('string', depth + 1, scope)}.${pick(['lowerAscii()', 'trim()', 'substring(1)', 'charAt(0)', 'reverse()'])}`,
        () => `${gen('string', depth + 1, scope)}.replace(${pick(['"a"', '""', '"NEW"'])}, ${pick(['"bb"', '""', 'name'])})`,
        () => `strings.quote(${gen('string', depth + 1, scope)})`,
        () => { const [a, v] = [fresh(), fresh()]; return `orders.reduce(${a}, ${v}, "", ${a} + ${v}.id)` },
        () => `regex.replace(${gen('string', depth + 1, scope)}, ${JSON.stringify(pick(PATTERNS))}, ${pick(['"-"', '"<\\\\0>"', 'name'])})`,
        () => `regex.extract(${gen('string', depth + 1, scope)}, ${JSON.stringify(pick(PATTERNS))}).orValue("")`, () => `base64.encode(bytes(${gen('string', depth + 1, scope)}))`,
        () => `string(base64.decode(base64.encode(bytes(${gen('string', depth + 1, scope)}))))`,
      ])()
      case 'decimal': return deep ? pick(['decimal("1.5")', 'prices.k0']) : pick([
        () => 'decimal("2.5")', () => lineVar ? `${lineVar}.price` : 'decimal("0.1")', () => `prices[?"k1"].orValue(decimal("0"))`,
        () => `${gen('decimal', depth + 1, scope)} * ${pick(['1.05', '2', 'decimal("0.3")'])}`,
        () => `fee(${gen('decimal', depth + 1, scope)})`,
        () => orderVar ? `math.sum(${orderVar}.lines.map(${(() => { const v = fresh(); return `${v}, ${v}.price * ${v}.qty` })()}))` : 'decimal("3")',
      ])()
      case 'ints': return deep ? '[1, 2]' : pick([
        () => '[1, 2, 3]', () => { const v = fresh(); return `orders.map(${v}, ${v}.qty)` }, () => `lists.range(${random(20)})`,
        () => `${gen('ints', depth + 1, scope)}.sort()`, () => `${gen('ints', depth + 1, scope)}.distinct()`,
        () => { const v = fresh(); return `${gen('ints', depth + 1, scope)}.filter(${v}, ${v} > 2)` },
        () => { const [a, v] = [fresh(), fresh()]; return `${gen('ints', depth + 1, scope)}.reduce(${a}, ${v}, [], ${a} + [${v}])` },
      ])()
      case 'strings': return deep ? '["a"]' : pick([
        () => '["a", "NEW"]', () => orderVar ? `${orderVar}.tags` : '["x"]', () => { const v = fresh(); return `orders.map(${v}, ${v}.id)` },
        () => `${gen('strings', depth + 1, scope)}.reverse()`, () => `${gen('string', depth + 1, scope)}.split(${pick(['","', '""', '" "'])})`,
        () => `regex.extractAll(${gen('string', depth + 1, scope)}, ${JSON.stringify(pick(PATTERNS))})`,
        () => { const v = fresh(); return `orders.map(${v}, ${v}.id + ${gen('string', depth + 1, scope)})` },
      ])()
      default: return pick(['orders', 'prices', '[name]', 'orders.map(o, o.lines)'])
    }
  }
  return () => { vars = 0; return gen('bool', 0, {}) }
}

describe('fuzz: random expressions', () => {
  it(`hold to what the library promises (${RUNS} runs, seed ${SEED})`, () => {
    let seed = SEED >>> 0 || 1
    const random = (n) => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed % n }
    const next = generator(random)
    const copy = Environment.fromJSON(JSON.parse(JSON.stringify(env)), { 'fee(decimal): decimal': (d) => (Number(d) * 0.01).toFixed(4) })
    let checked = 0
    for (let i = 0; i < RUNS; i++) {
      const src = next()
      const at = `#${i}: ${src}`
      let type
      try {
        type = env.check(src)
      } catch (e) {
        assert.ok(e instanceof LexError || e instanceof ParseError || e instanceof CheckError || e instanceof CompileError, `${at} threw ${e}`)
        assert.ok(typeof e.code === 'string', at)
        assert.ok(env.validate(src).issues.length > 0, `${at}: validate() found nothing where check() threw`)
        continue
      }
      checked++
      assert.deepEqual(env.validate(src), { type, issues: [] }, at)
      assert.equal(copy.check(src), type, at)
      const reads = env.analyze(src)
      assert.ok(Array.isArray(reads.paths) && reads.variables.every(v => ['orders', 'prices', 'name', 'n'].includes(v)), at)
      const { max } = env.estimateCost(src, { sizes: SIZES, stringSize: STRING_SIZE })

      const budget = new Budget()
      const start = performance.now()
      try {
        env.run(src, data(random), { budget })
      } catch (e) {
        assert.ok(e instanceof EvaluationError, `${at} threw ${e}`)
        assert.ok(typeof e.code === 'string', at)
      }
      const elapsed = performance.now() - start
      // a unit of cost is some nanoseconds of work: what runs far longer than its cost ran uncharged
      assert.ok(elapsed < 250 + budget.spent * 0.02, `${at}: ${elapsed.toFixed(1)} ms for a cost of ${budget.spent}`)
      assert.ok(max >= budget.spent || budget.spent >= 200_000, `${at}: estimated ${max}, spent ${budget.spent}`)
    }
    assert.ok(checked > RUNS / 4, `only ${checked} of ${RUNS} checked`)
  })

  it(`fold operators of literals to what evaluating them gives (${RUNS / 5} runs)`, () => {
    let seed = SEED >>> 0 || 1
    const random = (n) => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed % n }
    const LITERALS = {
      int: ['0', '1', '-1', '3', '7', '9223372036854775807', '-9223372036854775808', '4611686018427387904'],
      uint: ['0u', '1u', '3u', '9223372036854775808u', '18446744073709551615u'],
      double: ['0.0', '-0.0', '1.5', '-2.5', '0.1', '1e308'],
      bool: ['true', 'false'],
      string: ['""', '"a"', '"b"'],
    }
    // a tree of literals, and the same tree of dyn() literals, which do not fold
    const gen = (kind, depth) => {
      if (depth === 0 || random(3) === 0) {
        const v = LITERALS[kind][random(LITERALS[kind].length)]
        return [v, `dyn(${v})`]
      }
      const pair = (k, op) => {
        const [a, b] = [gen(k, depth - 1), gen(k, depth - 1)]
        return [`(${a[0]} ${op} ${b[0]})`, `(${a[1]} ${op} ${b[1]})`]
      }
      if (kind === 'bool') {
        if (random(4) === 0) return gen('bool', depth - 1).map(x => `!${x}`)
        const k = ['int', 'uint', 'double', 'string', 'bool'][random(5)]
        const ops = k === 'string' || k === 'bool' ? ['==', '!='] : ['==', '!=', '<', '<=', '>', '>=']
        return pair(k, ops[random(ops.length)])
      }
      if (kind === 'string') return gen('string', 0)
      if (kind !== 'uint' && random(5) === 0) return gen(kind, depth - 1).map(x => `-${x}`)
      const ops = kind === 'double' ? ['+', '-', '*', '/'] : ['+', '-', '*', '/', '%']
      return pair(kind, ops[random(ops.length)])
    }
    const outcome = (src) => {
      try {
        const v = run(src)
        return Object.is(v, -0) ? '-0' : `${typeof v} ${v}`
      } catch (e) {
        return `${e.name} ${e.message}`
      }
    }
    for (let i = 0; i < RUNS / 5; i++) {
      const [folded, dynamic] = gen(['int', 'uint', 'double', 'bool'][random(4)], 4)
      assert.equal(outcome(folded), outcome(dynamic), folded)
    }
  })
})
