import { describe, expect, it } from 'vitest'
import { priceStep, priceUsage } from '@/shared/cost'

describe('priceStep', () => {
  it('takes cache reads and writes out of the full-rate input', () => {
    const cost = priceStep({ prompt: 1_000_000, cached: 600_000, cache_write: 100_000, completion: 10_000 },
      { input: 4, output: 20, cache_read: 0.2, cache_write: 5 })!
    expect(cost.input).toBeCloseTo(1.2)
    expect(cost.cache_read).toBeCloseTo(0.12)
    expect(cost.cache_write).toBeCloseTo(0.5)
    expect(cost.output).toBeCloseTo(0.2)
  })

  it('bills cache traffic at the input rate when the model lists no cache rates', () => {
    const cost = priceStep({ prompt: 1_000_000, cached: 500_000, cache_write: 500_000, completion: 0 }, { input: 2, output: 8 })!
    expect(cost.cache_read).toBeCloseTo(1)
    expect(cost.cache_write).toBeCloseTo(1)
    expect(cost.input).toBe(0)
  })

  it('bills reasoning at its own rate only when one is listed', () => {
    const step = { prompt: 0, completion: 1_000_000, reasoning: 400_000 }
    expect(priceStep(step, { input: 1, output: 10, reasoning: 5 })!.output).toBeCloseTo(8)
    expect(priceStep(step, { input: 1, output: 10 })!.output).toBeCloseTo(10)
  })

  it('picks the tier by this request\'s input size', () => {
    const cost = { input: 2, output: 6, tiers: [
      { input: 4, output: 12, tier: { size: 200_000 } },
      { input: 8, output: 24, tier: { size: 500_000 } },
    ] }
    expect(priceStep({ prompt: 200_000, completion: 0 }, cost)!.input).toBeCloseTo(0.4)
    expect(priceStep({ prompt: 300_000, completion: 0 }, cost)!.input).toBeCloseTo(1.2)
    expect(priceStep({ prompt: 600_000, completion: 0 }, cost)!.input).toBeCloseTo(4.8)
  })

  it('falls back to context_over_200k without tiers, keeping base fields it omits', () => {
    const cost = { input: 3, output: 15, cache_read: 0.3, context_over_200k: { input: 6, output: 22.5 } }
    const priced = priceStep({ prompt: 300_000, cached: 100_000, completion: 0 }, cost)!
    expect(priced.input).toBeCloseTo(1.2)
    expect(priced.cache_read).toBeCloseTo(0.03)
  })

  it('returns null rather than zero when a price or a count is unknown', () => {
    expect(priceStep({ prompt: 1, completion: 1 }, null)).toBeNull()
    expect(priceStep({ prompt: 1, completion: 1 }, { input: 1 })).toBeNull()
    expect(priceStep({ completion: 1 }, { input: 1, output: 1 })).toBeNull()
    expect(priceStep({ prompt: 1, completion: 1 }, { input: 0, output: 0 })).toEqual({ input: 0, cache_read: 0, cache_write: 0, output: 0 })
  })
})

describe('priceUsage', () => {
  it('prices each step on its own and sums them', () => {
    const usage = priceUsage({
      prompt: 300_000, completion: 0,
      steps: [{ prompt: 100_000, completion: 0 }, { prompt: 200_001, completion: 0 }],
    }, { input: 1, output: 1, context_over_200k: { input: 2 } })
    expect(usage.steps!.map(step => step.cost)).toEqual([expect.closeTo(0.1), expect.closeTo(0.400002)])
    expect(usage.cost!.total).toBeCloseTo(0.500002)
  })

  it('leaves the usage unpriced when any step cannot be priced', () => {
    const usage = { prompt: 2, completion: 2, steps: [{ prompt: 1, completion: 1 }, { completion: 1 }] }
    expect(priceUsage(usage, { input: 1, output: 1 })).toBe(usage)
  })
})
