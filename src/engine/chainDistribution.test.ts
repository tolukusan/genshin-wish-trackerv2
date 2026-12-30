import { describe, expect, it } from 'vitest'
import type { ChainStop, PlayerState, ProjectionConfig } from '@/types'
import { config, patches, player, stop } from '@/test/fixtures'
import { bannerOdds, fiveStarRate } from './probability'
import { runChain } from './projectionEngine'

const today = new Date('2026-12-01T09:00:00')
const plan = (p: PlayerState, chain: ChainStop[], cfg: ProjectionConfig = config) =>
  runChain({ player: p, config: cfg, patches, chain, today })

/** Small seeded generator, so the simulation gives the same answer every run. */
function mulberry32(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Plays the plan pull by pull: go all-in on each banner, stop once you have what you want. */
function simulate(p: PlayerState, chain: ChainStop[], totals: number[], runs: number) {
  const rand = mulberry32(7)
  const wins = chain.map(() => 0)
  const spentAfter = chain.map(() => 0)
  for (let i = 0; i < runs; i++) {
    let spent = 0
    const state = {
      character: { pity: p.characterBannerPity, sure: p.characterBannerGuaranteed },
      weapon: { pity: p.weaponBannerPity, sure: p.weaponBannerFatePoints > 0 },
      chronicled: { pity: p.chronicleBannerPity, sure: false },
    }
    chain.forEach((s, j) => {
      const type = s.bannerType ?? 'character'
      const odds = bannerOdds(config, type)
      const st = state[type]
      if (type === 'chronicled') st.sure = false // every chronicled stop below is a new event
      let left = s.copies ?? 1
      const stopAt = Math.min(totals[j], spent + (s.budget ?? Infinity))
      while (left > 0 && spent < stopAt) {
        spent++
        st.pity++
        if (rand() >= fiveStarRate(odds, st.pity)) continue
        st.pity = 0
        if (st.sure || rand() < odds.featuredChance) { st.sure = false; left-- } else st.sure = true
      }
      if (left === 0) wins[j]++
      spentAfter[j] += spent
    })
  }
  return { chance: wins.map((w) => w / runs), spent: spentAfter.map((s) => s / runs) }
}

describe('outcomes carry between banners as a distribution', () => {
  it('a >99% banner does not leave the next one at high pity', () => {
    // Guaranteed at pity 50 with 37 pulls: the v7.7 P2 case from the bug report.
    const start = { ...player, characterBannerPity: 50, characterBannerGuaranteed: true, intertwinedFates: 37 }
    const quiet = { ...config, commissionsIncluded: false, spiralAbyssEnabled: false, imaginariumTheatreEnabled: false,
      monthlyShopIncluded: false, stygianOnslaughtEnabled: false, characterTrialsEnabled: false, livestreamIncluded: false }
    const [a, b] = plan(start, [stop('a', 'p72', 2, 'character'), stop('b', 'p73', 1, 'character')], quiet)
    expect(a.availableAtEnd).toBe(37)
    expect(a.successChance).toBeGreaterThan(0.99)
    expect(a.successChance).toBeLessThan(1)
    expect(a.secured).toBe(false)
    expect(a.pityAfter).toBe(0)
    expect(b.pityBefore).toBe(0)
    expect(b.guaranteedBefore).toBeLessThan(0.01)
    const highPity = b.startStates.filter((s) => s.pity >= 80).reduce((t, s) => t + s.probability, 0)
    expect(highPity).toBeLessThan(0.01)
    // Was shown as certain; it is really close to a fresh 50/50 on that patch's income.
    expect(b.secured).toBe(false)
    expect(b.successChance).toBeLessThan(0.9)
  })

  it('a 50/50 guarantee does not survive a featured win', () => {
    // Enough pulls that the first banner always succeeds, using up the guarantee.
    const start = { ...player, characterBannerGuaranteed: true, intertwinedFates: 90 }
    const [a, b] = plan(start, [stop('a', 'p72', 2, 'character'), stop('b', 'p73', 1, 'character')])
    expect(a.secured).toBe(true)
    expect(a.guaranteedAfter).toBe(0)
    expect(b.startStates).toEqual([{ pity: 0, guaranteed: false, probability: expect.closeTo(1, 9) }])
  })

  it('a guarantee is kept exactly as often as the banner that would use it is missed', () => {
    const start = { ...player, characterBannerPity: 36, characterBannerGuaranteed: true }
    const [a, b] = plan(start, [stop('a', 'p72', 2, 'character'), stop('b', 'p73', 1, 'character')])
    expect(a.successChance).toBeGreaterThan(0)
    expect(b.guaranteedBefore).toBeCloseTo(1 - a.successChance, 9)
  })

  it('probabilities add up to one for every banner', () => {
    const chain = [stop('a', 'p73', 1, 'character'), stop('w', 'p73', 2, 'weapon'), stop('b', 'p74', 1, 'character', 2), stop('c', 'p75', 1, 'weapon')]
    for (const r of plan(player, chain)) {
      expect(r.startStates.reduce((t, s) => t + s.probability, 0)).toBeCloseTo(1, 9)
    }
  })

  it('is Secured only when every reachable state covers its own guarantee', () => {
    const chain = [stop('a', 'p73', 1, 'character'), stop('b', 'p74', 1, 'character')]
    const secured = plan({ ...player, intertwinedFates: 360 }, chain)
    expect(secured.map((r) => r.secured)).toEqual([true, true])
    expect(secured.map((r) => r.successChance)).toEqual([1, 1])
    const some = plan({ ...player, intertwinedFates: 150 }, chain)[1]
    // On average there are more pulls than the worst case needs, but bad luck first still leaves you short.
    expect(some.secured).toBe(false)
    expect(some.worstShortfall).toBeGreaterThan(0)
    expect(some.successChance).toBeLessThan(1)
  })

  it('a budget caps the spend and leaves the rest for later banners', () => {
    const start = { ...player, intertwinedFates: 100 }
    const chain = (budget?: number) => [{ ...stop('a', 'p73', 1, 'character'), budget }, stop('b', 'p74', 1, 'character')]
    const [allIn, laterAllIn] = plan(start, chain())
    const [capped, laterCapped] = plan(start, chain(40))
    expect(capped.spendable).toBe(40)
    expect(capped.actualSpend).toBeLessThanOrEqual(40)
    expect(capped.successChance).toBeLessThan(allIn.successChance)
    expect(laterCapped.availableAtEndLow).toBeGreaterThan(laterAllIn.availableAtEndLow)
    expect(laterCapped.successChance).toBeGreaterThan(laterAllIn.successChance)
  })

  it('a budget of 0 skips the banner, a budget below the worst case is never Secured, and bad values mean all-in', () => {
    const rich = { ...player, intertwinedFates: 1000 }
    const run = (budget?: number) => plan(rich, [{ ...stop('a', 'p73', 1, 'character'), budget }, stop('b', 'p74', 1, 'character')])
    const [skipped, next] = run(0)
    expect(skipped).toMatchObject({ successChance: 0, actualSpend: 0, secured: false })
    expect(next.startVaries).toBe(false)
    expect(run(179)[0].secured).toBe(false)
    expect(run(180)[0].secured).toBe(true)
    for (const bad of [-5, NaN, Infinity]) expect(run(bad)[0]).toMatchObject({ budget: undefined, secured: true })
  })

  it('budgets match a pull-by-pull simulation', () => {
    const start = { ...player, intertwinedFates: 80, characterBannerPity: 30 }
    const chain = [
      { ...stop('a', 'p73', 1, 'character'), budget: 50 }, { ...stop('w', 'p73', 2, 'weapon'), budget: 60 },
      { ...stop('b', 'p74', 1, 'character'), budget: 70 }, stop('c', 'p75', 1, 'character'),
    ]
    const results = plan(start, chain)
    const sim = simulate(start, chain, results.map((r) => r.availableAtEnd + r.spentBefore), 20_000)
    results.forEach((r, i) => {
      expect(Math.abs(r.successChance - sim.chance[i])).toBeLessThan(0.0125)
      expect(Math.abs(r.spentBefore + r.actualSpend - sim.spent[i])).toBeLessThan(1.5)
    })
  })

  it('simplifying a big plan barely moves the odds and never adds a Secured', () => {
    const kinds = ['character', 'weapon', 'chronicled'] as const
    const chain = [1, 2, 3, 4, 5, 6].map((n) => stop(`s${n}`, `p7${2 + Math.floor(n / 2)}`, n % 2 ? 2 : 1, kinds[n % 3]))
    const run = (maxOutcomes?: number) => runChain({ player, config, patches, chain, today, maxOutcomes })
    const exact = run(Infinity)
    run().forEach((r, i) => {
      expect(Math.abs(r.successChance - exact[i].successChance)).toBeLessThan(0.005)
      if (r.secured) expect(exact[i].secured).toBe(true)
    })
  })

  it('matches a pull-by-pull simulation, with every banner kind sharing one wallet', () => {
    const start = { ...player, intertwinedFates: 60, characterBannerPity: 40, weaponBannerPity: 30, chronicleBannerPity: 20 }
    const chain = [
      stop('a', 'p73', 1, 'character'), stop('w', 'p73', 2, 'weapon'), stop('h', 'p74', 1, 'chronicled'),
      stop('b', 'p74', 2, 'character', 2), stop('x', 'p75', 1, 'weapon'), stop('i', 'p75', 2, 'chronicled'),
    ]
    const results = plan(start, chain)
    const totals = results.map((r) => r.availableAtEnd + r.spentBefore)
    const sim = simulate(start, chain, totals, 20_000)
    results.forEach((r, i) => {
      expect(Math.abs(r.successChance - sim.chance[i])).toBeLessThan(0.0125)
      expect(Math.abs(r.spentBefore + r.actualSpend - sim.spent[i])).toBeLessThan(1.5)
    })
  })
})
