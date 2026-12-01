import { differenceInDays, parseISO, addDays, format, startOfDay } from 'date-fns'
import type {
  PlayerState, ProjectionConfig, Patch,
  ForecastSnapshot, BreakdownItem,
  ChainStop, ChainStopResult, PatchModifier, PatchType, WishBannerType,
} from '@/types'
import { bannerOdds, chanceOfSuccess } from './probability'
import { GAME_RULES } from './gameRules'

function getPatchRewardDrivers(patch: Patch): { baseType: PatchType; modifiers: PatchModifier[] } {
  // Defensive compatibility for manually imported pre-v12 planner JSON.
  const rawType = patch.patchType as string
  const legacyLantern = rawType === 'lantern-rite'
  const baseType = (legacyLantern ? 'standard' : rawType) as PatchType
  const modifiers = [...(patch.modifiers ?? [])]
  if (legacyLantern && !modifiers.includes('lantern-rite')) modifiers.push('lantern-rite')
  return { baseType, modifiers }
}

function getPatchRoadmapPhaseWishes(patch: Patch, phase: 1 | 2, config: ProjectionConfig): number {
  const r = config.recurring
  const { baseType, modifiers } = getPatchRewardDrivers(patch)
  const baseHalf = (r.patchTypeTotalWishes[baseType] ?? 0) / 2
  if (phase === 2) return baseHalf
  const bonuses = modifiers.reduce((sum, modifier) => sum + (r.patchModifierTotalWishes[modifier] ?? 0), 0)
  return baseHalf + bonuses
}

// Optional estimate of starglitter refunded by spending pulls (4★/5★ duplicates).
// Community F2P bookkeeping puts it at roughly +10% of pulls. Off by default.
function withStarglitterRefund(
  pulls: number,
  config: ProjectionConfig,
  push: (item: BreakdownItem) => void,
): number {
  if (!config.starglitterRefundIncluded || pulls <= 0) return pulls
  const percent = Math.max(0, config.recurring.starglitterRefundPercent ?? 10)
  const refund = Math.floor((pulls * percent) / 100)
  if (refund > 0) push({ source: `Starglitter refunds (est. ${percent}%)`, primogems: 0, fates: refund })
  return pulls + refund
}

// Roadmap (long-term chain) snapshot — each future patch contributes its base
// all-inclusive estimate split across phases, with special bonuses in Phase 1.
// The current patch is excluded because the player tracks it directly via Data Entry.
function computeRoadmapSnapshot(
  player: PlayerState,
  config: ProjectionConfig,
  patches: Patch[],
  cutoff: Date,
  today: Date,
  includePhasesStartingAtCutoff = true,
): ForecastSnapshot {
  const r = config.recurring
  const daysToTarget = Math.max(0, differenceInDays(cutoff, today))
  const breakdown: BreakdownItem[] = []

  const push = (item: BreakdownItem) => {
    if (item.primogems > 0 || item.fates > 0) breakdown.push(item)
  }

  const currentPrimos = player.primogems + player.genesisCrystals
  const currentFates = player.intertwinedFates
  if (currentPrimos > 0) push({ source: 'Current Primogems', primogems: currentPrimos, fates: 0 })
  if (currentFates > 0) push({ source: 'Current Intertwined Fates', primogems: 0, fates: currentFates })

  let gainedPrimos = 0
  let gainedFates = 0

  // Bridge Data Entry to the first future patch. Generic active-patch event
  // rewards stay excluded because claimed rewards cannot be inferred.
  //
  // One rule for every reward with a date: it counts if it lands after today
  // and on or before the last bridge day. Anything that reset today is assumed
  // already cleared and in the Wallet; a reward on the banner's last day can
  // still be pulled with. From the first future patch's start day on, that
  // patch's all-inclusive estimate covers the rewards instead.
  const firstFuturePatchStart = patches
    .map((p) => parseISO(p.startDate))
    .filter((date) => date > today)
    .sort((a, b) => a.getTime() - b.getTime())[0]
  const bridgeLast = firstFuturePatchStart && firstFuturePatchStart <= cutoff
    ? addDays(firstFuturePatchStart, -1)
    : cutoff
  const inBridge = (date: Date) => date > today && date <= bridgeLast
  const bridgeDays = Math.max(0, differenceInDays(bridgeLast, today))

  if (config.commissionsIncluded) {
    const primos = bridgeDays * r.dailyCommissions
    gainedPrimos += primos
    push({ source: 'Current-patch Daily Commissions', primogems: primos, fates: 0 })
  }

  const bridgeMonthlyOccurrences = (day: number) => {
    let count = 0
    for (let d = 1; d <= bridgeDays; d++) {
      if (addDays(today, d).getDate() === day) count++
    }
    return count
  }
  if (config.spiralAbyssEnabled) {
    const primos = bridgeMonthlyOccurrences(16) * r.spiralAbyssMax
    gainedPrimos += primos
    push({ source: 'Current-patch Spiral Abyss', primogems: primos, fates: 0 })
  }
  if (config.imaginariumTheatreEnabled) {
    const primos = bridgeMonthlyOccurrences(1) * r.imaginariumTheatreMax
    gainedPrimos += primos
    push({ source: 'Current-patch Imaginarium Theatre', primogems: primos, fates: 0 })
  }
  if (config.monthlyShopIncluded) {
    const fates = bridgeMonthlyOccurrences(1) * r.monthlyShopIntertwined
    gainedFates += fates
    push({ source: 'Current-patch Monthly Shop', primogems: 0, fates })
  }
  if (config.stygianOnslaughtEnabled) {
    const hits = patches.map((p) => addDays(parseISO(p.startDate), 7)).filter(inBridge).length
    const primos = hits * r.stygianOnslaughtMax
    gainedPrimos += primos
    push({ source: 'Current-patch Stygian Onslaught', primogems: primos, fates: 0 })
  }
  if (config.characterTrialsEnabled) {
    const phases = patches.flatMap((p) => p.phases).filter((phase) => inBridge(parseISO(phase.startDate))).length
    const primos = phases * r.trialPrimosPerPhase
    gainedPrimos += primos
    push({ source: 'Current-patch Character Trials', primogems: primos, fates: 0 })
  }
  if (config.livestreamIncluded) {
    const hits = patches.slice(1).filter((patch) => inBridge(addDays(parseISO(patch.startDate), -12))).length
    const primos = hits * r.livestreamPrimos
    gainedPrimos += primos
    push({ source: 'Current-patch Livestream Codes', primogems: primos, fates: 0 })
  }

  // Welkin Moon — only if actually active right now, capped to remaining days
  if (player.welkinActive) {
    const welkinDays = Math.min(daysToTarget, player.welkinDaysRemaining)
    const primos = welkinDays * r.welkinDaily
    if (primos > 0) {
      gainedPrimos += primos
      push({ source: 'Welkin Moon', primogems: primos, fates: 0 })
    }
  }

  // Battle Pass — only if a mode is actually set
  if (player.battlePassMode !== 'off') {
    let bpPrimos = 0
    let bpFates = 0
    let bpCount = 0
    for (const p of patches) {
      const ph2 = p.phases.find((ph) => ph.phase === 2)
      if (!ph2) continue
      const ph2Start = parseISO(ph2.startDate)
      if (ph2Start > today && (ph2Start < cutoff || (includePhasesStartingAtCutoff && ph2Start <= cutoff))) {
        bpCount++
        if (player.battlePassMode === 'paid') {
          bpPrimos += GAME_RULES.battlePassPaid.primogems
          bpFates += GAME_RULES.battlePassPaid.fates
        }
      }
    }
    if (bpCount > 0) {
      gainedPrimos += bpPrimos
      gainedFates += bpFates
      push({
        source: `Battle Pass ${player.battlePassMode === 'paid' ? 'Paid' : 'Free'} (${bpCount}×)`,
        primogems: bpPrimos,
        fates: bpFates,
      })
    }
  }

  // Patch estimate — base all-inclusive wishes + additive modifiers, split 50/50 across phases.
  let wishEstimate = 0
  let wishHits = 0
  for (const p of patches) {
    const pStart = parseISO(p.startDate)
    if (pStart <= today) continue
    for (const ph of p.phases) {
      const phStart = parseISO(ph.startDate)
      if (phStart > today && (phStart < cutoff || (includePhasesStartingAtCutoff && phStart <= cutoff))) {
        wishEstimate += getPatchRoadmapPhaseWishes(p, ph.phase, config)
        wishHits++
      }
    }
  }
  if (wishEstimate > 0) {
    gainedFates += wishEstimate
    push({ source: `Patch Estimate + Bonuses (${wishHits} phases)`, primogems: 0, fates: wishEstimate })
  }

  // Starglitter
  const starglitterFates = Math.floor(player.starglitter / GAME_RULES.starglitterPerFate)
  if (starglitterFates > 0) {
    gainedFates += starglitterFates
    push({ source: 'Starglitter', primogems: 0, fates: starglitterFates })
  }

  const totalPrimos = currentPrimos + gainedPrimos
  const totalFates = currentFates + Math.floor(totalPrimos / GAME_RULES.primogemsPerFate) + gainedFates
  const totalPulls = withStarglitterRefund(Math.floor(totalFates), config, push)

  return {
    cutoffDate: format(cutoff, 'yyyy-MM-dd'),
    daysToTarget,
    totalPrimos,
    totalPulls,
    breakdown,
  }
}

/** Roadmap-model balance and income breakdown at a cutoff date (the same model runChain uses). */
export function getRoadmapSnapshot(input: {
  player: PlayerState
  config: ProjectionConfig
  patches: Patch[]
  cutoff: string
  today?: Date
}): ForecastSnapshot {
  const today = startOfDay(input.today ?? new Date())
  return computeRoadmapSnapshot(input.player, input.config, input.patches, parseISO(input.cutoff), today)
}

// ── Chain Planner (Roadmap) ───────────────────────────────────────────────────
// Each stop uses computeRoadmapSnapshot(today → stop.phaseStart), the lump per-patch
// estimate rather than the granular short-term engine.
// A running deficit tracks cumulative pulls spent at prior stops.

interface ChainPityState {
  pity: number
  guaranteed: boolean
  fatePoints: number
}

function bannerTypeFor(stop: ChainStop): WishBannerType {
  return stop.bannerType ?? 'character'
}

function bannerCopiesFor(stop: ChainStop): number {
  return Math.max(1, Math.min(7, stop.copies ?? 1))
}

function bannerPityState(player: PlayerState, type: WishBannerType): ChainPityState {
  if (type === 'weapon') {
    return { pity: player.weaponBannerPity, guaranteed: false, fatePoints: player.weaponBannerFatePoints }
  }
  if (type === 'chronicled') {
    return {
      pity: player.chronicleBannerPity,
      guaranteed: false,
      fatePoints: player.chronicleBannerFatePoints ?? 0,
    }
  }
  return { pity: player.characterBannerPity, guaranteed: player.characterBannerGuaranteed, fatePoints: 0 }
}

function bannerHardPity(type: WishBannerType): number {
  return GAME_RULES.hardPity[type]
}

// A roadmap stop spends only at a meaningful 5-star milestone. This prevents
// an unaffordable 180-pull guarantee from consuming/carrying every pull when
// the player has enough to reach the next 5-star (for example, 117 available
// with an 80-pull hard pity spends 80 and carries 37).
function bannerThresholds(
  type: WishBannerType,
  copies: number,
  state: ChainPityState,
): { nextFiveStar: number; targetGuarantee: number } {
  const hard = bannerHardPity(type)
  const nextFiveStar = Math.max(1, hard - state.pity)
  const nextFeatured = state.guaranteed || ((type === 'weapon' || type === 'chronicled') && state.fatePoints > 0)
    ? nextFiveStar
    : nextFiveStar + hard
  const extraCopies = Math.max(0, copies - 1)
  return {
    nextFiveStar,
    targetGuarantee: nextFeatured + extraCopies * 2 * hard,
  }
}

function applyChainSpend(
  type: WishBannerType,
  state: ChainPityState,
  spend: number,
): ChainPityState {
  const hard = bannerHardPity(type)
  const pity = state.pity
  let guaranteed = state.guaranteed
  let fatePoints = state.fatePoints
  let remaining = pity + spend

  while (remaining >= hard) {
    remaining -= hard
    if (type === 'weapon' || type === 'chronicled') {
      // One Fate Point (or the chronicled "guaranteed" flag) secures the chosen
      // item on the next 5-star, which consumes it. Otherwise assume the worst
      // case: the 5-star is off-target and earns a Fate Point.
      const secured = guaranteed || fatePoints > 0
      guaranteed = false
      fatePoints = secured ? 0 : 1
    } else {
      guaranteed = !guaranteed
    }
  }

  return { pity: remaining, guaranteed, fatePoints }
}

export function runChain(input: {
  player: PlayerState
  config: ProjectionConfig
  patches: Patch[]
  chain: ChainStop[]
  today?: Date
}): ChainStopResult[] {
  const { player, config, patches, chain } = input
  const today = startOfDay(input.today ?? new Date())

  const results: ChainStopResult[] = []
  let deficit = 0

  const pityCarry: Record<WishBannerType, ChainPityState> = {
    character: bannerPityState(player, 'character'),
    weapon: bannerPityState(player, 'weapon'),
    chronicled: bannerPityState(player, 'chronicled'),
  }

  // Chronicled Fate Points expire when a Chronicled Wish ends (pity carries over).
  // The player's current Fate Point belongs to the phase running today.
  const phaseKey = (patchId: string, phase: number) => `${patchId}:${phase}`
  let chronicledPhase: string | null = null
  for (const p of patches) {
    for (const ph of p.phases) {
      if (parseISO(ph.startDate) <= today && today < parseISO(ph.endDate)) chronicledPhase = phaseKey(p.id, ph.phase)
    }
  }

  for (const stop of chain) {
    const patch = patches.find((p) => p.id === stop.patchId)
    if (!patch) continue
    const ph = patch.phases.find((p) => p.phase === stop.phase)
    if (!ph) continue

    if (bannerTypeFor(stop) === 'chronicled') {
      const key = phaseKey(stop.patchId, stop.phase)
      if (key !== chronicledPhase) {
        pityCarry.chronicled = { ...pityCarry.chronicled, guaranteed: false, fatePoints: 0 }
        chronicledPhase = key
      }
    }

    const phaseDate = parseISO(ph.startDate)
    const phaseEnd = addDays(phaseDate, config.recurring.bannerDurationDays)
    const daysToStop = Math.max(0, differenceInDays(phaseDate, today))
    const daysToEnd = Math.max(0, differenceInDays(phaseEnd, today))

    const type = bannerTypeFor(stop)
    const copies = bannerCopiesFor(stop)
    const stateBefore = { ...pityCarry[type] }
    const thresholds = bannerThresholds(type, copies, stateBefore)

    const snapStart = computeRoadmapSnapshot(player, config, patches, phaseDate, today, false)
    const snapEnd = computeRoadmapSnapshot(player, config, patches, phaseEnd, today)

    const availableAtStart = snapStart.totalPulls - deficit
    const availableAtEnd = snapEnd.totalPulls - deficit

    // All-in up to the guarantee: spend every pull available by the banner's
    // end, but never more than the worst case needs. The chance below is
    // computed on this same spend, and later banners only get what is left, so
    // two banners can never both count the same pulls.
    const plannedSpend = Math.max(0, Math.min(availableAtEnd, thresholds.targetGuarantee))
    const actualSpend = plannedSpend
    const canAfford = availableAtEnd >= thresholds.nextFiveStar

    const spentBefore = deficit
    if (actualSpend > 0) {
      deficit += actualSpend
      pityCarry[type] = applyChainSpend(type, stateBefore, actualSpend)
    }

    const stateAfter = { ...pityCarry[type] }

    results.push({
      stop,
      bannerType: type,
      copies,
      patchVersion: patch.version,
      phaseDate: ph.startDate,
      phaseEndDate: format(phaseEnd, 'yyyy-MM-dd'),
      featured: ph.featuredCharacters.map((n) => n.trim()).filter(Boolean),
      daysToStop,
      daysToEnd,
      pullsToSpend: plannedSpend,
      pullsToNextFiveStar: thresholds.nextFiveStar,
      pullsForGuarantee: thresholds.targetGuarantee,
      spentBefore,
      availableAtStart,
      rewardsDuringBanner: Math.max(0, availableAtEnd - availableAtStart),
      availableAtEnd,
      actualSpend,
      canAfford,
      remainingAfter: availableAtEnd - actualSpend,
      pityBefore: stateBefore.pity,
      guaranteedBefore: stateBefore.guaranteed,
      fatePointsBefore: stateBefore.fatePoints,
      pityAfter: stateAfter.pity,
      guaranteedAfter: stateAfter.guaranteed,
      fatePointsAfter: stateAfter.fatePoints,
      successChance: chanceOfSuccess(
        bannerOdds(config, type),
        { pity: stateBefore.pity, guaranteed: stateBefore.guaranteed || stateBefore.fatePoints > 0 },
        actualSpend,
        copies,
      ),
    })
  }

  return results
}
