import { describe, expect, it } from 'vitest'
import { getRoadmapSnapshot, runChain } from './projectionEngine'
import { config, patches, player, stop } from '@/test/fixtures'

describe('runChain', () => {
  const today = new Date('2026-12-01T09:00:00')
  const rich = { ...player, intertwinedFates: 1000 }

  it('uses a character guarantee once, then every later banner is a 50/50', () => {
    const chain = ['p73', 'p74', 'p75'].map((p, i) => stop(`s${i}`, p, 1, 'character'))
    const r = runChain({ player: { ...rich, characterBannerGuaranteed: true }, config, patches, chain, today })
    expect(r.map((x) => x.pullsForGuarantee)).toEqual([90, 180, 180])
    expect(r.map((x) => x.guaranteedAfter)).toEqual([0, 0, 0])
  })

  it('consumes a chronicled Fate Point instead of keeping it forever', () => {
    // Player holds a Fate Point for the chronicled banner running today (v7.2 P2).
    const chain = [stop('a', 'p72', 2, 'chronicled'), stop('b', 'p72', 2, 'chronicled')]
    const r = runChain({ player: { ...rich, chronicleBannerFatePoints: 1 }, config, patches, chain, today })
    expect(r.map((x) => x.guaranteedBefore)).toEqual([1, 0])
    expect(r.map((x) => x.pullsForGuarantee)).toEqual([90, 180])
  })

  it('expires chronicled Fate Points when the Chronicled Wish ends', () => {
    // A Fate Point held today does not carry into a later patch's Chronicled Wish.
    const chain = [stop('a', 'p74', 1, 'chronicled')]
    const r = runChain({ player: { ...rich, chronicleBannerFatePoints: 1 }, config, patches, chain, today })
    expect(r[0].guaranteedBefore).toBe(0)
    expect(r[0].pullsForGuarantee).toBe(180)
  })

  it('keeps a Fate Point earned earlier in the same Chronicled Wish, and keeps pity across events', () => {
    const chain = [
      stop('a', 'p74', 1, 'chronicled'),
      stop('b', 'p74', 1, 'chronicled'),
      stop('c', 'p75', 1, 'chronicled'),
    ]
    const r = runChain({ player: { ...player, chronicleBannerPity: 10 }, config, patches, chain, today })
    expect(r[0].guaranteedAfter).toBeGreaterThan(0)
    // Stop b: same event, so an earned Fate Point still applies.
    expect(r[1].guaranteedBefore).toBeCloseTo(r[0].guaranteedAfter, 9)
    // Stop c: next event, Fate Points expired but pity carries.
    expect(r[1].guaranteedAfter).toBeGreaterThan(0)
    expect(r[2].guaranteedBefore).toBe(0)
    expect(r[2].pityBefore).toBe(r[1].pityAfter)
    expect(r[2].startStates.some((s) => s.pity > 0)).toBe(true)
  })

  it('weapon: a lost 5-star earns a Fate Point that secures the next one', () => {
    const chain = [stop('a', 'p73', 1, 'weapon', 2)]
    const r = runChain({ player: rich, config, patches, chain, today })
    // 2 copies worst case: lose, win, lose, win = 4 × 80.
    expect(r[0].pullsForGuarantee).toBe(320)
    expect(r[0].secured).toBe(true)
    expect(r[0].guaranteedAfter).toBe(0)
  })

  it('goes all-in, stops once it has the character, and never spends more than it has', () => {
    const chain = [stop('a', 'p73', 1, 'character')]
    const [poor] = runChain({ player, config, patches, chain, today })
    expect(poor.availableAtEnd).toBeLessThan(poor.pullsForGuarantee)
    expect(poor.actualSpend).toBeLessThanOrEqual(poor.availableAtEnd)
    expect(poor.remainingAfter).toBe(poor.availableAtEnd - poor.actualSpend)
    const [lots] = runChain({ player: rich, config, patches, chain, today })
    expect(lots.actualSpend).toBeGreaterThan(0)
    expect(lots.actualSpend).toBeLessThan(lots.pullsForGuarantee)
  })

  it('does not let two banners on the same phase count the same pulls', () => {
    const some = { ...player, intertwinedFates: 60 }
    const chain = [stop('a', 'p73', 1, 'character'), stop('b', 'p73', 1, 'weapon')]
    const [first, second] = runChain({ player: some, config, patches, chain, today })
    expect(second.availableAtEnd).toBe(first.availableAtEnd - first.actualSpend)
    expect(first.actualSpend + second.actualSpend).toBeLessThanOrEqual(first.availableAtEnd)
    // The weapon only sees what the character banner left, and nothing at all if that one was missed.
    const [alone] = runChain({ player: some, config, patches, chain: [stop('b', 'p73', 1, 'weapon')], today })
    expect(second.successChance).toBeLessThan(alone.successChance * first.successChance)
  })

  it('reports a chance of success for every stop', () => {
    const chain = [stop('a', 'p73', 1, 'character')]
    const none = runChain({ player, config, patches, chain, today })[0]
    const lots = runChain({ player: rich, config, patches, chain, today })[0]
    expect(none.successChance).toBeGreaterThan(0)
    expect(none.successChance).toBeLessThan(1)
    expect(lots.successChance).toBe(1)
  })
})

describe('rewards that reset today are assumed already cleared', () => {
  // Fixture: v7.2 runs Nov 4 – Dec 16, v7.3 starts Dec 16.
  const all = {
    ...config,
    commissionsIncluded: true,
    spiralAbyssEnabled: true,
    imaginariumTheatreEnabled: true,
    monthlyShopIncluded: true,
  }
  const income = (today: string, cutoff: string) => {
    const snap = getRoadmapSnapshot({ player, config: all, patches, cutoff, today: new Date(`${today}T09:00:00`) })
    const get = (source: string) => snap.breakdown.find((b) => b.source === source)
    return {
      theatre: get('Current-patch Imaginarium Theatre')?.primogems ?? 0,
      shop: get('Current-patch Monthly Shop')?.fates ?? 0,
      abyss: get('Current-patch Spiral Abyss')?.primogems ?? 0,
      commissions: get('Current-patch Daily Commissions')?.primogems ?? 0,
    }
  }
  const r = config.recurring

  it("doesn't count the Theatre and shop on the day they reset, but did the day before", () => {
    expect(income('2026-12-01', '2026-12-10')).toMatchObject({ theatre: 0, shop: 0 })
    expect(income('2026-11-30', '2026-12-10')).toMatchObject({ theatre: r.imaginariumTheatreMax, shop: r.monthlyShopIntertwined })
  })

  it("doesn't count the Abyss on its reset day", () => {
    expect(income('2026-11-16', '2026-11-30').abyss).toBe(0)
    expect(income('2026-11-15', '2026-11-30').abyss).toBe(r.spiralAbyssMax)
  })

  it("counts a reset on the banner's last day, since you can still pull with it", () => {
    expect(income('2026-11-20', '2026-12-01').theatre).toBe(r.imaginariumTheatreMax)
  })

  it('counts commissions from tomorrow, up to the day before the next patch', () => {
    // Dec 2 – Dec 10
    expect(income('2026-12-01', '2026-12-10').commissions).toBe(9 * r.dailyCommissions)
    // Dec 2 – Dec 15; from Dec 16 the v7.3 estimate covers it
    expect(income('2026-12-01', '2027-01-05').commissions).toBe(14 * r.dailyCommissions)
  })
})
