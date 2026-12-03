import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertCel, assertCelError } from './helpers.js'
import { Environment } from '../src/index.js'

describe('duration accessor methods', () => {
  it('1h getHours', () => assertCel('duration("1h").getHours()', 1n))
  it('2h30m getHours', () => assertCel('duration("2h30m").getHours()', 2n))
  it('2h30m getMinutes', () => assertCel('duration("2h30m").getMinutes()', 150n))
  it('90s getSeconds', () => assertCel('duration("90s").getSeconds()', 90n))
  it('90s getMinutes', () => assertCel('duration("90s").getMinutes()', 1n))
  it('3723s getHours', () => assertCel('duration("3723s").getHours()', 1n))
  it('3723s getMinutes', () => assertCel('duration("3723s").getMinutes()', 62n))
  it('3723s getSeconds', () => assertCel('duration("3723s").getSeconds()', 3723n))
  it('500ms getSeconds', () => assertCel('duration("500ms").getSeconds()', 0n))
  it('negative duration', () => assertCel('duration("-1h").getHours()', -1n))

  describe('timestamp methods still work', () => {
    it('getFullYear', () => assertCel('timestamp("2023-06-15T00:00:00Z").getFullYear()', 2023n))
    it('getHours on timestamp', () => assertCel('timestamp("2023-06-15T14:30:00Z").getHours()', 14n))
    it('getMinutes on timestamp', () => assertCel('timestamp("2023-06-15T14:30:45Z").getMinutes()', 30n))
    it('getSeconds on timestamp', () => assertCel('timestamp("2023-06-15T14:30:45Z").getSeconds()', 45n))
  })
})

describe('nanoseconds', () => {
  it('keep a timestamp\'s whole fraction', () => {
    assertCel("string(timestamp('2009-02-13T23:31:30.123456789Z'))", '2009-02-13T23:31:30.123456789Z')
    assertCel("timestamp('2009-02-13T23:31:30.000000001Z') > timestamp('2009-02-13T23:31:30Z')", true)
    assertCel("timestamp('2009-02-13T23:31:30.123456789Z').getMilliseconds()", 123n)
  })
  it('carry between a timestamp and a duration', () => {
    assertCel("string(timestamp('2009-02-13T23:31:30.999999999Z') + duration('1ns'))", '2009-02-13T23:31:31Z')
    assertCel("string(timestamp('2009-02-13T23:31:31Z') - duration('1ns'))", '2009-02-13T23:31:30.999999999Z')
    assertCel("duration('1.000000001s') + duration('999999999ns') == duration('2s')", true)
  })
  it('take a duration\'s parts toward zero', () => {
    assertCel("duration('-1.5s').getSeconds()", -1n)
    assertCel("duration('-1.5s').getMilliseconds()", -500n)
    assertCel("duration('-500us').getMilliseconds()", 0n)
    assertCel("duration('-0.000000001s') < duration('0s')", true)
    assertCel("string(-duration('1.000000001s'))", '-1.000000001s')
  })
  it('make any two timestamps a duration, as cel-spec has it since its bounds follow protobuf\'s', () => {
    assertCel("string(timestamp('9999-12-31T23:59:59.999999999Z') - timestamp('0001-01-01T00:00:00Z'))", '315537897599.999999999s')
    assertCel("string(timestamp('2262-04-11T23:47:16.854775808Z') - timestamp('1970-01-01T00:00:00Z'))", '9223372036.854775808s')
  })
  it('bound a duration by 315,576,000,000.999999999 seconds', () => {
    assertCel("string(duration('315576000000.999999999s'))", '315576000000.999999999s')
    assertCel("string(-duration('315576000000.999999999s'))", '-315576000000.999999999s')
    assertCelError("duration('315576000000.999999999s') + duration('1ns')")
    assertCelError("duration('315576000001s')")
  })
})

describe('durations as numbers', () => {
  it('int() of a duration is its nanoseconds, as cel-go has it, and one past int64 overflows', () => {
    assertCel('int(duration("1.5s"))', 1500000000n)
    assertCel('int(duration("-1.5s"))', -1500000000n)
    assertCel('double(int(duration("30m"))) / double(int(duration("2h")))', 0.25)
    assertCelError('int(duration("315576000000s"))')
  })

  it('math.sum() adds up a list of durations, an empty one to zero', () => {
    assertCel('math.sum([duration("1s"), duration("2.5s")]) == duration("3.5s")', true)
    assertCel('math.sum([duration("90s"), duration("30s")]) == duration("2m")', true)
    assertCelError('math.sum([duration("1s"), 2])')
    assertCelError('math.sum([duration("315576000000s"), duration("1s")])')
    const env = new Environment().registerVariable('holds', 'list<duration>')
    assert.equal(env.check('math.sum(holds)'), 'duration')
    assert.equal(env.run('math.sum(holds) == duration("0s")', { holds: [] }), true)
    assert.equal(env.run('duration(string(int(math.sum(holds)) / size(holds)) + "ns") == duration("1m")', { holds: ['90s', '30s'] }), true)
  })
})
