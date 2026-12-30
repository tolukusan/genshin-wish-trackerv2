// Chance of success: probability of getting N copies of the featured item
// within a given number of pulls, from the player's current pity state.
//
// Rates (HoYoverse publishes base rate, hard pity and the 50/50; the soft-pity
// ramp is a community-derived model from large pull datasets):
//   - Character / Chronicled: 0.6% base, +6% per pull from soft pity (74), 100% at hard pity (90).
//   - Weapon:                 0.7% base, +7% per pull from soft pity (63), 100% at hard pity (80).
// Featured chance on a 5-star (when not already guaranteed):
//   - Character: the "50/50 win rate" setting (default 55%). Capturing Radiance
//     (5.0+) lifts the effective rate above 50%; paimon.moe's global tally
//     shows ~59% across ~77k users.
//   - Weapon: 37.5% for the specific weapon (75% featured × 50% of the two).
//   - Chronicled: 50% for the chosen item.
// After an off-target 5-star the next 5-star is guaranteed (character
// "guaranteed", or one Fate Point on weapon/chronicled).

import type { ProjectionConfig, WishBannerType } from '@/types'
import { GAME_RULES } from './gameRules'

export interface BannerOdds {
  baseRate: number
  softPityStart: number // first pull number (since last 5-star) with a raised rate
  rateStep: number
  hardPity: number
  featuredChance: number
}

export function bannerOdds(config: ProjectionConfig, type: WishBannerType): BannerOdds {
  if (type === 'weapon') {
    return { baseRate: 0.007, softPityStart: GAME_RULES.softPity.weapon, rateStep: 0.07, hardPity: GAME_RULES.hardPity.weapon, featuredChance: 0.375 }
  }
  if (type === 'chronicled') {
    return { baseRate: 0.006, softPityStart: GAME_RULES.softPity.chronicled, rateStep: 0.06, hardPity: GAME_RULES.hardPity.chronicled, featuredChance: 0.5 }
  }
  const winPercent = config.fiftyFiftyWinPercent ?? 55
  const featuredChance = Math.min(1, Math.max(0, winPercent / 100))
  return { baseRate: 0.006, softPityStart: GAME_RULES.softPity.character, rateStep: 0.06, hardPity: GAME_RULES.hardPity.character, featuredChance }
}

// 5-star rate for the n-th pull since the last 5-star (n is 1-based).
export function fiveStarRate(odds: BannerOdds, n: number): number {
  if (n >= odds.hardPity) return 1
  if (n < odds.softPityStart) return odds.baseRate
  return Math.min(1, odds.baseRate + odds.rateStep * (n - odds.softPityStart + 1))
}

export interface OddsStart {
  pity: number        // pulls since the last 5-star
  guaranteed: boolean // next 5-star is the featured/chosen item
}

/**
 * Advances a distribution by one pull and returns the probability of getting
 * the last wanted copy on that pull. `live[(c * 2 + g) * hardPity + k]` is the
 * probability of having c copies, guaranteed g, and k pulls since the last
 * 5-star, without having succeeded yet. `next` is overwritten. `top` is the
 * highest k in use, if known, to skip the ones that can't be reached yet.
 */
export function stepPulls(odds: BannerOdds, live: Float64Array, next: Float64Array, copies: number, top = odds.hardPity - 1): number {
  const hard = odds.hardPity
  let success = 0
  next.fill(0)
  for (let k = 0; k <= top; k++) {
    const rate = fiveStarRate(odds, k + 1)
    for (let c = 0; c < copies; c++) {
      for (let g = 0; g < 2; g++) {
        const i = (c * 2 + g) * hard + k
        const p = live[i]
        if (p === 0) continue
        const win = g === 1 ? 1 : odds.featuredChance
        // Featured 5-star
        const hit = p * rate * win
        if (c + 1 >= copies) success += hit
        else next[(c + 1) * 2 * hard] += hit
        // Off-target 5-star: next one is guaranteed
        next[(c * 2 + 1) * hard] += p * rate * (1 - win)
        // No 5-star
        if (rate < 1) next[i + 1] += p * (1 - rate)
      }
    }
  }
  return success
}

/**
 * Cumulative chance curve: element n is the probability of having at least
 * `copies` featured items within n pulls (element 0 is always 0). Starts from
 * one pity state, or from several weighted by probability.
 */
export function chanceCurve(
  odds: BannerOdds,
  start: OddsStart | readonly (OddsStart & { probability: number })[],
  maxPulls: number,
  copies = 1,
): number[] {
  const want = Math.max(1, Math.floor(copies))
  const n = Math.max(0, Math.floor(maxPulls))
  const hard = odds.hardPity
  const curve = new Array<number>(n + 1).fill(0)
  let live = new Float64Array(want * 2 * hard)
  let next = new Float64Array(want * 2 * hard)
  const starts = 'pity' in start ? [{ ...start, probability: 1 }] : start
  for (const s of starts) {
    live[(s.guaranteed ? hard : 0) + Math.min(Math.max(0, Math.floor(s.pity)), hard - 1)] += s.probability
  }

  let success = 0
  for (let pull = 0; pull < n; pull++) {
    success += stepPulls(odds, live, next, want)
    ;[live, next] = [next, live]
    // Snap floating-point dust so a certain outcome reads as 100%, not ">99%".
    curve[pull + 1] = success > 1 - 1e-9 ? 1 : Math.max(0, success)
  }
  return curve
}

/** Probability of getting at least `copies` featured items within `pulls` pulls. */
export function chanceOfSuccess(odds: BannerOdds, start: OddsStart, pulls: number, copies = 1): number {
  const want = Math.max(1, Math.floor(copies))
  const n = Math.max(0, Math.floor(pulls))
  // Every copy needs at most two 5-stars, each within hard pity.
  if (n >= want * 2 * Math.max(1, Math.floor(odds.hardPity))) return 1
  if (n === 0) return 0
  return chanceCurve(odds, start, n, want)[n]
}

export function formatChance(p: number): string {
  if (p >= 0.995 && p < 1) return '>99%'
  if (p > 0 && p < 0.01) return '<1%'
  return `${Math.round(p * 100)}%`
}
