import type { ModelCost } from './model-metadata'
import type { StepUsage, Usage, UsageCost } from './models'

type Rates = Omit<ModelCost, 'context_over_200k' | 'tiers'>
type Counts = Pick<StepUsage, 'prompt' | 'completion' | 'cached' | 'cache_write' | 'reasoning'>

const PER_TOKEN = 1 / 1_000_000

/**
 * The rates one request is billed at. Tiers are chosen by that request's own input size, never the
 * turn's sum: a tool loop resends the conversation, and each round trip lands in its own tier.
 * A field a tier leaves out keeps the base rate.
 */
function ratesFor(cost: ModelCost, prompt: number): Rates {
  const { context_over_200k: over200k, tiers, ...base } = cost
  const tier = (tiers ?? [])
    .filter(candidate => prompt > candidate.tier.size)
    .sort((a, b) => b.tier.size - a.tier.size)[0]
  if (tier) {
    const { tier: _threshold, ...rates } = tier
    return { ...base, ...rates }
  }
  if (over200k && prompt > 200_000) return { ...base, ...over200k }
  return base
}

/**
 * USD for one round trip, or null when it cannot be priced: no price on the model, no input or
 * output rate, or counts the provider did not report. Unknown is never reported as free.
 * `prompt` includes cache reads and writes (AI SDK totals), so they are taken out of the full-rate part.
 */
export function priceStep(step: Counts, cost: ModelCost | null | undefined): Omit<UsageCost, 'total'> | null {
  if (!cost || step.prompt === undefined || step.completion === undefined) return null
  const rates = ratesFor(cost, step.prompt)
  if (rates.input === undefined || rates.output === undefined) return null
  const cached = step.cached ?? 0
  const written = step.cache_write ?? 0
  const uncached = Math.max(0, step.prompt - cached - written)
  const reasoning = rates.reasoning !== undefined ? Math.min(step.reasoning ?? 0, step.completion) : 0
  return {
    input: uncached * rates.input * PER_TOKEN,
    cache_read: cached * (rates.cache_read ?? rates.input) * PER_TOKEN,
    cache_write: written * (rates.cache_write ?? rates.input) * PER_TOKEN,
    output: ((step.completion - reasoning) * rates.output + reasoning * (rates.reasoning ?? 0)) * PER_TOKEN,
  }
}

/**
 * The turn's usage with its cost frozen in: every step priced on its own, then summed. A turn with
 * any step that cannot be priced gets no cost at all rather than a partial one that reads as whole.
 */
export function priceUsage(usage: Usage, cost: ModelCost | null | undefined): Usage {
  const steps = usage.steps && usage.steps.length > 0 ? usage.steps : null
  const priced = (steps ?? [usage]).map(step => priceStep(step, cost))
  if (priced.some(entry => entry === null)) return usage
  const totals: UsageCost = { total: 0, input: 0, cache_read: 0, cache_write: 0, output: 0 }
  for (const entry of priced as Omit<UsageCost, 'total'>[]) {
    totals.input += entry.input
    totals.cache_read += entry.cache_read
    totals.cache_write += entry.cache_write
    totals.output += entry.output
  }
  totals.total = totals.input + totals.cache_read + totals.cache_write + totals.output
  const out: Usage = { ...usage, cost: totals }
  if (steps) {
    out.steps = steps.map((step, index) => {
      const entry = priced[index]!
      return { ...step, cost: entry.input + entry.cache_read + entry.cache_write + entry.output }
    })
  }
  return out
}
