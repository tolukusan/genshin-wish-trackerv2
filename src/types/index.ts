// ── Player State ──────────────────────────────────────────────────────────────

export interface PlayerState {
  primogems: number
  intertwinedFates: number
  acquaintFates: number
  starglitter: number
  stardust: number
  genesisCrystals: number
  characterBannerPity: number
  characterBanner4Pity: number
  characterBannerGuaranteed: boolean
  weaponBannerPity: number
  weaponBannerFatePoints: number
  standardBannerPity: number
  chronicleBannerPity: number
  chronicleBannerFatePoints: number
  welkinActive: boolean
  welkinDaysRemaining: number
  battlePassMode: 'off' | 'free' | 'paid'
}

// ── Patches & reward drivers ─────────────────────────────────────────────────

export type PatchType = 'standard' | 'sub-area' | 'new-region'
export type PatchModifier = 'anniversary' | 'lantern-rite'

// ── Config (all user-editable per issues2.md) ────────────────────────────────

export interface RecurringConfig {
  dailyCommissions: number       // primos/day
  welkinDaily: number            // primos/day
  spiralAbyssMax: number         // primos per reset (resets on 16th)
  imaginariumTheatreMax: number  // primos per reset (resets on 1st)
  stygianOnslaughtMax: number    // primos per reset (patch_start + 7)
  monthlyShopIntertwined: number // fates per monthly reset (1st)
  trialPrimosPerPhase: number    // primos per phase (2 trials × 20)
  bannerDurationDays: number     // days from phase start to phase end (default 20)
  patchLengthDays: number        // days per patch
  phase2OffsetDays: number       // days from phase 1 start to phase 2
  patchAnchorVersion: string     // e.g. "6.6"
  patchAnchorDate: string        // ISO date
  starglitterRefundPercent: number // estimated extra pulls refunded as starglitter, % of pulls (when enabled)
  maintenancePrimos: number      // patch maintenance reward, applied to every patch
  livestreamPrimos: number      // livestream code reward, applied to every patch
  patchTypeRewards: Record<PatchType, number> // base EVENT-ONLY reward by content type (primos), used by Next Character
  patchModifierRewards: Record<PatchModifier, number> // additive EVENT-ONLY bonus by special patch modifier (primos)
  patchTypeTotalWishes: Record<PatchType, number> // base ALL-INCLUSIVE wishes by content type, used by Roadmap
  patchModifierTotalWishes: Record<PatchModifier, number> // additive ALL-INCLUSIVE wish bonus by special patch modifier
}

// Income sources a projection view can independently toggle on/off.
export interface IncomeToggles {
  commissionsIncluded: boolean
  welkinIncluded: boolean
  spiralAbyssEnabled: boolean
  imaginariumTheatreEnabled: boolean
  stygianOnslaughtEnabled: boolean
  characterTrialsEnabled: boolean
  monthlyShopIncluded: boolean
}

export interface ProjectionConfig extends IncomeToggles {
  recurring: RecurringConfig
  maintenanceIncluded: boolean
  livestreamIncluded: boolean
  fiftyFiftyWinPercent: number      // chance (%) to win the character 50/50; only affects chance of success
  starglitterRefundIncluded: boolean // add estimated starglitter refunds to projected pulls
}

// ── Patches & Banners ─────────────────────────────────────────────────────────

export interface BannerPhase {
  id: string
  phase: 1 | 2
  startDate: string
  endDate: string
  featuredCharacters: string[]
  notes?: string
}

export interface Patch {
  id: string
  version: string
  startDate: string
  endDate: string
  patchType: PatchType
  modifiers: PatchModifier[]
  phases: BannerPhase[]
}

// ── Target ────────────────────────────────────────────────────────────────────

export interface Target {
  patchId: string
  phase: 1 | 2
  label: string
  pullsNeeded: number
  copies: number // how many copies/constellations of this character are wanted (1 = C0)
}

// ── Forecast ──────────────────────────────────────────────────────────────────

export interface ForecastSnapshot {
  cutoffDate: string
  daysToTarget: number
  totalPrimos: number
  totalPulls: number
  breakdown: BreakdownItem[]
}

export interface BreakdownItem {
  source: string
  primogems: number
  fates: number
}

// ── Scenarios ─────────────────────────────────────────────────────────────────

export interface Scenario {
  id: string
  name: string
  pullsSpent: number
  pityAfter: number
  guaranteedAfter: boolean
  notes?: string
}

// ── Chain Planner ─────────────────────────────────────────────────────────────

export interface ChainStop {
  id: string
  patchId: string
  phase: 1 | 2
  label: string
  bannerType?: WishBannerType
  copies?: number // character copies or desired 5-star items; 1 = one copy
  budget?: number // most pulls to spend on this banner; unset = all-in
  /** @deprecated Legacy saved plans may still contain this field. */
  pullsToSpend?: number
}

export type WishBannerType = 'character' | 'weapon' | 'chronicled'

export interface ChainStopResult {
  stop: ChainStop
  bannerType: WishBannerType
  copies: number
  patchVersion: string
  phaseDate: string
  phaseEndDate: string
  featured: string[]        // names from Settings → Featured Characters for this phase (labels only)
  daysToStop: number
  daysToEnd: number
  // Earlier banners can go many ways. Pull counts below are averages over every
  // way, pity is the median, and "worst" fields cover every reachable case.
  pullsToNextFiveStar: number // worst case pulls to reach the next 5-star from worstStart
  pullsForGuarantee: number   // worst case pulls to secure every wanted copy from worstStart
  worstStart: { pity: number; guaranteed: boolean } // reachable start state that needs the most pulls
  worstShortfall: number      // most pulls any reachable case is short of its own guarantee; zero or less = none is short
  secured: boolean            // every reachable case gets every copy
  spentBefore: number       // average pulls spent on earlier banners (already taken out of the figures below)
  availableAtStart: number  // average pulls on hand when the banner opens (after prior spending)
  rewardsDuringBanner: number // estimated pulls earned during this banner phase
  availableAtEnd: number    // average pulls on hand at the banner's end, if none were spent on it
  budget?: number           // most pulls to spend here; undefined = all-in
  spendable: number         // average pulls this banner may use: what is on hand, up to the budget
  availableAtEndLow: number  // 10th percentile of the same
  availableAtEndHigh: number // 90th percentile of the same
  actualSpend: number       // average pulls spent here: all-in or up to the budget, stopping once every copy is in hand
  remainingAfter: number    // availableAtEnd - actualSpend: average pulls carried forward
  startStates: { pity: number; guaranteed: boolean; probability: number }[]
  startVaries: boolean      // false when the start is known exactly (no earlier banner has spent pulls)
  pityBefore: number        // median
  guaranteedBefore: number  // chance of starting with a 50/50 guarantee or Fate Point
  pityAfter: number         // median
  guaranteedAfter: number   // chance of leaving with a 50/50 guarantee or Fate Point
  successChance: number     // chance of getting all copies, weighted over every case; 1 only when secured
}

// ── Nav ───────────────────────────────────────────────────────────────────────

// 'roadmap' is the Plan tab and 'data-entry' is the Wallet tab; the ids are kept
// so saved state from older versions still opens the right screen.
export type NavTab = 'next-character' | 'data-entry' | 'patches' | 'roadmap' | 'settings' | 'guide' | 'more'
