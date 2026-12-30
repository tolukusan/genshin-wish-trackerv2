// What earlier banners leave behind, as a probability distribution.
//
// Every banner has many possible endings: the 5★ came early and most pulls are
// left, or it never came and pity is high. Later banners start from all of
// those at once, each weighted by how likely it is. One outcome is one such
// ending: a pity/guarantee state per banner kind, plus the pulls spent so far.
//
// Pulls spent must be kept together with the pity states, because they depend
// on each other: a high pity means the pulls are gone, a win means some are left.

import type { WishBannerType } from '@/types'
import { stepPulls, type BannerOdds } from './probability'
import { GAME_RULES } from './gameRules'

export interface PityState {
  pity: number
  /** The next 5★ is the wanted item: a 50/50 guarantee, or a Fate Point. */
  guaranteed: boolean
}

export interface WeightedState extends PityState {
  probability: number
}

/**
 * Outcome → probability. An outcome is packed into one number, because mixed
 * plans can hold many thousands: one byte of state per banner kind (pity × 2,
 * plus 1 when guaranteed), then the pulls spent above those three bytes.
 */
export type Distribution = Map<number, number>

const SHIFT: Record<WishBannerType, number> = { character: 0, weapon: 8, chronicled: 16 }
const TYPES = Object.keys(SHIFT) as WishBannerType[]
const STATES = 2 ** 24

const spentIn = (key: number) => Math.floor(key / STATES)
const stateIn = (key: number, type: WishBannerType) => ((key % STATES) >> SHIFT[type]) & 255
const withState = (key: number, type: WishBannerType, state: number) =>
  key + (state - stateIn(key, type)) * 2 ** SHIFT[type]
const pack = (s: PityState) => s.pity * 2 + (s.guaranteed ? 1 : 0)
const unpack = (state: number): PityState => ({ pity: state >> 1, guaranteed: (state & 1) === 1 })

function add(dist: Distribution, key: number, probability: number) {
  dist.set(key, (dist.get(key) ?? 0) + probability)
}

/** The one outcome that is certain today: the pity in the wallet, nothing spent. */
export function startingDistribution(states: Record<WishBannerType, PityState>): Distribution {
  return new Map([[TYPES.reduce((key, t) => withState(key, t, pack(states[t])), 0), 1]])
}

/** Worst-case pulls to get every copy from a state: each 5★ at hard pity, each 50/50 lost. */
export function pullsToGuarantee(type: WishBannerType, state: PityState, copies: number): number {
  const hard = GAME_RULES.hardPity[type]
  return Math.max(1, hard - state.pity) + (state.guaranteed ? 0 : hard) + (copies - 1) * 2 * hard
}

function mapState(dist: Distribution, type: WishBannerType, change: (state: number) => number): Distribution {
  const out: Distribution = new Map()
  for (const [key, p] of dist) add(out, withState(key, type, change(stateIn(key, type))), p)
  return out
}

/** Drops a banner kind's state once no later banner needs it, which keeps the distribution small. */
export const forgetState = (dist: Distribution, type: WishBannerType) => mapState(dist, type, () => 0)

/** Takes away a guarantee or Fate Point but keeps pity. */
export const expireGuarantee = (dist: Distribution, type: WishBannerType) => mapState(dist, type, (s) => s & ~1)

/**
 * Plays one banner from every outcome: pull until every copy is in hand, the
 * budget is used up, or the pulls run out. `total` is all pulls earned by the banner's end, before any
 * spending, so an outcome can still use `total - spent`.
 *
 * Exact, not sampled. Outcomes that differ only in this banner's state and in
 * pulls spent share one pass, which walks along "pulls spent" and lets each
 * outcome join at its own starting point.
 */
export function playBanner(
  dist: Distribution,
  type: WishBannerType,
  odds: BannerOdds,
  copies: number,
  total: number,
  budget = Infinity,
): { after: Distribution; missChance: number } {
  const hard = odds.hardPity
  const after: Distribution = new Map()
  let missChance = 0

  // Outcomes by the state of the other banner kinds, which this banner leaves alone.
  const groups = new Map<number, [key: number, probability: number][]>()
  for (const [key, p] of dist) {
    if (spentIn(key) >= total || budget <= 0) {
      // Nothing to pull with.
      missChance += p
      add(after, key, p)
      continue
    }
    const others = withState(key, type, 0) % STATES
    const group = groups.get(others)
    if (group) group.push([key, p])
    else groups.set(others, [[key, p]])
  }

  let live = new Float64Array(copies * 2 * hard)
  let next = new Float64Array(copies * 2 * hard)
  for (const [others, group] of groups) {
    group.sort((a, b) => a[0] - b[0]) // by pulls spent
    const endOf = (i: number) => Math.min(total, spentIn(group[i][0]) + budget)
    // Without a budget everyone stops at `total`, in one pass. With one, each
    // starting point has its own stopping point, so it needs its own pass.
    for (let joined = 0; joined < group.length;) {
      const end = endOf(joined)
      live.fill(0)
      let top = 0 // highest pity in use
      for (let spent = spentIn(group[joined][0]); spent < end; spent++) {
        for (; joined < group.length && spentIn(group[joined][0]) === spent && endOf(joined) === end; joined++) {
          const { pity, guaranteed } = unpack(stateIn(group[joined][0], type))
          live[(guaranteed ? hard : 0) + pity] += group[joined][1]
          top = Math.max(top, pity)
        }
        const won = stepPulls(odds, live, next, copies, top)
        top = Math.min(top + 1, hard - 1)
        ;[live, next] = [next, live]
        // The last copy always resets pity and uses up any guarantee, so this kind's state is 0.
        if (won > 0) add(after, (spent + 1) * STATES + others, won)
      }
      for (let i = 0; i < live.length; i++) {
        if (live[i] === 0) continue
        missChance += live[i]
        const state = pack({ pity: i % hard, guaranteed: Math.floor(i / hard) % 2 === 1 })
        add(after, withState(end * STATES + others, type, state), live[i])
      }
    }
  }
  return { after, missChance }
}

/** Plans past this size are simplified. Only plans that mix all three banner kinds get there. */
export const MAX_OUTCOMES = 40_000

/**
 * Keeps a distribution small enough to stay fast. When it is too big, pity
 * values move onto a coarser grid: each is shared between its two nearest grid
 * points so that average pity is unchanged. Pulls spent, guarantees and total
 * probability stay exact. The lower grid point can only make a worst case look
 * worse, so this never makes a banner look secured when it isn't.
 */
export function limitSize(dist: Distribution, max = MAX_OUTCOMES): Distribution {
  let from = dist
  for (let step = 2; from.size > max && step <= 32; step *= 2) {
    for (const type of TYPES) {
      const top = GAME_RULES.hardPity[type] - 1
      const out: Distribution = new Map()
      for (const [key, p] of from) {
        const { pity, guaranteed } = unpack(stateIn(key, type))
        const low = Math.floor(pity / step) * step
        if (low === pity || pity === top) {
          add(out, key, p)
          continue
        }
        const high = Math.min(top, low + step)
        const share = (pity - low) / (high - low)
        add(out, withState(key, type, pack({ pity: low, guaranteed })), p * (1 - share))
        add(out, withState(key, type, pack({ pity: high, guaranteed })), p * share)
      }
      from = out
    }
  }
  return from
}

/** The states one banner kind can be in, with their probabilities, by pity. */
export function statesOf(dist: Distribution, type: WishBannerType): WeightedState[] {
  const totals = new Map<number, number>()
  for (const [key, p] of dist) add(totals, stateIn(key, type), p)
  return [...totals].sort((a, b) => a[0] - b[0]).map(([state, probability]) => ({ ...unpack(state), probability }))
}

/** How many pulls have been spent, with probabilities. */
export function spentOf(dist: Distribution): { spent: number; probability: number }[] {
  const totals = new Map<number, number>()
  for (const [key, p] of dist) add(totals, spentIn(key), p)
  return [...totals].map(([spent, probability]) => ({ spent, probability }))
}

export const averageSpent = (dist: Distribution) =>
  spentOf(dist).reduce((sum, s) => sum + s.spent * s.probability, 0)

/** The most pulls any outcome is short of its own guarantee, however unlikely. Zero or less: none is short. */
export function worstShortfall(dist: Distribution, type: WishBannerType, copies: number, total: number, budget = Infinity): number {
  let worst = -Infinity
  for (const key of dist.keys()) {
    const left = Math.min(budget, Math.max(0, total - spentIn(key)))
    worst = Math.max(worst, pullsToGuarantee(type, unpack(stateIn(key, type)), copies) - left)
  }
  return worst
}

/** The smallest value that at least a share `q` of the weight is at or below. */
export function percentile<T extends { probability: number }>(items: T[], value: (item: T) => number, q: number): number {
  const sorted = items.map((i) => ({ v: value(i), p: i.probability })).sort((a, b) => a.v - b.v)
  let seen = 0
  for (const { v, p } of sorted) {
    seen += p
    if (seen >= q - 1e-9) return v
  }
  return sorted.at(-1)?.v ?? 0
}
