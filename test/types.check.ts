// Type-level smoke test — verifies .d.ts accuracy.
// Run: bun run typecheck

import {
  compile, evaluate, run, fromBase64, toBase64,
  Environment, Budget,
  LexError, ParseError, CheckError, CompileError, EvaluationError,
  EnvironmentError, BytecodeError,
  type CelTimestamp, type CelDuration,
} from '../src/index.js'

// --- Core API ---

const bytecode: Uint8Array = compile('1 + 2')
const bytecode2: Uint8Array = compile('x > 0', { debugInfo: true, cache: false })
const result: unknown = evaluate(bytecode, { x: 10n })
const b64: string = toBase64(bytecode)
const loaded: Uint8Array = fromBase64(b64)
const quick: unknown = run('1 + 2', { x: 1n })

// --- Environment API ---

const env = new Environment({ limits: { maxDepth: 32 } })
  .enableDebug()
  .registerConstant('MAX', 'int', 100n)
  .registerFunction('double', 1, (x) => (x as bigint) * 2n)
  .registerMethod('upper', 0, (s) => (s as string).toUpperCase())
  .registerVariable('x', 'int')

const envBytecode: Uint8Array = env.compile('double(x) + MAX')
const envResult: unknown = env.evaluate(envBytecode, { x: 5n })
const envQuick: unknown = env.run('double(x)', { x: 3n })

// toConfig returns the right shape
const config = env.toConfig()
const _constants: Map<string, { tag: number; value: unknown }> = config.constants
const _fns: Map<string, Array<{ id: number; impl: Function; arity: number }>> = config.customFunctions
const _ft: Function[] = config.functionTable

// --- Error types ---

const lexErr = new LexError('bad', 1, 1)
const _line: number = lexErr.line
const _col: number = lexErr.col

const parseErr = new ParseError('bad', 1, 1)
const _pline: number | undefined = parseErr.line
const _pcol: number | undefined = parseErr.col

const _checkErr: CheckError = new CheckError('bad')
const _checkAt: CheckError = new CheckError('bad', 1, 5)
const _checkLine: number | undefined = _checkAt.line
const _compErr: CompileError = new CompileError('bad')
const _evalErr: EvaluationError = new EvaluationError('bad')

const _envErr: EnvironmentError = new EnvironmentError('bad')
const _bcErr: BytecodeError = new BytecodeError('bad')

// All errors extend Error
const errors: Error[] = [lexErr, parseErr, _checkErr, _compErr, _evalErr, _envErr, _bcErr]

// --- Typed environment ---

const typed = new Environment({
  limits: { maxAstNodes: 500, maxCost: 100_000 },
  library: { exclude: ['matches'] },
})
  .registerType('Order', { qty: 'double', status: 'string' })
  .registerVariable('orders', 'list<Order>')
  .registerVariable('counters', 'map<string, double>')
  .registerFunction('clamp(double, double, double): double', (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi))
  .registerOperator('string * int', (s: string, n: bigint) => s.repeat(Number(n)))
  .registerEnum('Status', ['NEW', 'SHIPPED'])
  .registerFunction('Order.total(double): double', (o: { qty: number }, price: number) => o.qty * price)
  .registerMethod('string.shout(): string', (s: string) => s.toUpperCase())

const declared: Record<string, string> = typed.toJSON().variables
const copied: Environment = Environment.fromJSON(JSON.parse(JSON.stringify(typed)), { 'clamp(double, double, double): double': (v: number) => v })
const spent: number = new Budget(1000).remaining
const counted: unknown = typed.run('size(orders)', { orders: [] }, { budget: new Budget() })

const resultType: string = typed.check('orders.exists(o, o.qty > 1.0)')
const call: (activation?: Record<string, unknown>) => unknown = typed.program('size(orders)')
const narrowed = new Environment({ library: { include: ['size', 'exists'] } })

// --- Decimals and values in the host's forms ---

const money = new Environment({ homogeneousAggregateLiterals: true })
  .registerType('Stock', { qty: 'decimal', receivedAt: 'timestamp' })
  .registerVariable('stock', 'Stock')
const total: unknown = money.run('stock.qty * 2', { stock: { qty: '1.5', receivedAt: '1751378410000000000' } })
const opened: CelTimestamp = { __celTimestamp: true, ms: 1751378410000, ns: 1 }
const held: CelDuration = { __celDuration: true, ms: 1500 }
const _patternCode: EvaluationError['code'] = 'invalid_pattern'
const costly: { type: string | null } = money.validate('stock.qty > 1', { sizes: { stock: 1 }, stringSize: 16, maxCost: 1000 })
const estimated: { max: number; unbounded: string[] } = money.estimateCost('stock.qty > 1', { sizes: { stock: 1 } })
