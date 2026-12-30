import { differenceInDays, parseISO, addDays, format, startOfDay } from 'date-fns'
import type {
  PlayerState, ProjectionConfig, Patch,
  ForecastSnapshot, BreakdownItem,
  ChainStop, ChainStopResult, PatchModifier, PatchType, WishBannerType,
} from '@/types'
import { bannerOdds } from './probability'
import {
  averageSpent, expireGuarantee, forgetState, limitSize, percentile, playBanner, pullsToGuarantee,
  spentOf, startingDistribution, statesOf, worstShortfall, type PityState,
} from './chainDistribution'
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
// What earlier banners leave behind is a probability distribution (see
// chainDistribution.ts), not one assumed result.

function bannerTypeFor(stop: ChainStop): WishBannerType {
  return stop.bannerType ?? 'character'
}

function bannerCopiesFor(stop: ChainStop): number {
  return Math.max(1, Math.min(7, stop.copies ?? 1))
}

/** Most pulls to spend on a stop. Unset or unusable (hand-edited saves) means all-in. */
function bannerBudgetFor(stop: ChainStop): number | undefined {
  const { budget } = stop
  return typeof budget === 'number' && Number.isFinite(budget) && budget >= 0 ? Math.floor(budget) : undefined
}

function walletPityStates(player: PlayerState): Record<WishBannerType, PityState> {
  const clamp = (pity: number, type: WishBannerType) =>
    Math.min(GAME_RULES.hardPity[type] - 1, Math.max(0, Math.floor(pity || 0)))
  return {
    character: { pity: clamp(player.characterBannerPity, 'character'), guaranteed: player.characterBannerGuaranteed },
    weapon: { pity: clamp(player.weaponBannerPity, 'weapon'), guaranteed: player.weaponBannerFatePoints > 0 },
    chronicled: { pity: clamp(player.chronicleBannerPity, 'chronicled'), guaranteed: (player.chronicleBannerFatePoints ?? 0) > 0 },
  }
}

export function runChain(input: {
  player: PlayerState
  config: ProjectionConfig
  patches: Patch[]
  chain: ChainStop[]
  today?: Date
  /** Detail kept between banners; only tests change it. */
  maxOutcomes?: number
}): ChainStopResult[] {
  const { player, config, patches, chain } = input
  const today = startOfDay(input.today ?? new Date())

  const results: ChainStopResult[] = []
  let dist = startingDistribution(walletPityStates(player))

  // Chronicled Fate Points expire when a Chronicled Wish ends (pity carries over).
  // The player's current Fate Point belongs to the phase running today.
  const phaseKey = (patchId: string, phase: number) => `${patchId}:${phase}`
  let chronicledPhase: string | null = null
  for (const p of patches) {
    for (const ph of p.phases) {
      if (parseISO(ph.startDate) <= today && today < parseISO(ph.endDate)) chronicledPhase = phaseKey(p.id, ph.phase)
    }
  }

  for (const [index, stop] of chain.entries()) {
    const patch = patches.find((p) => p.id === stop.patchId)
    if (!patch) continue
    const ph = patch.phases.find((p) => p.phase === stop.phase)
    if (!ph) continue

    if (bannerTypeFor(stop) === 'chronicled') {
      const key = phaseKey(stop.patchId, stop.phase)
      if (key !== chronicledPhase) {
        dist = expireGuarantee(dist, 'chronicled')
        chronicledPhase = key
      }
    }

    const phaseDate = parseISO(ph.startDate)
    const phaseEnd = addDays(phaseDate, config.recurring.bannerDurationDays)
    const daysToStop = Math.max(0, differenceInDays(phaseDate, today))
    const daysToEnd = Math.max(0, differenceInDays(phaseEnd, today))

    const type = bannerTypeFor(stop)
    const copies = bannerCopiesFor(stop)
    const hard = GAME_RULES.hardPity[type]

    const snapStart = computeRoadmapSnapshot(player, config, patches, phaseDate, today, false)
    const snapEnd = computeRoadmapSnapshot(player, config, patches, phaseEnd, today)
    const total = snapEnd.totalPulls

    // Pull until every copy is in hand: spend up to every pull available by the
    // banner's end, or up to the budget if one is set. Later banners start from what each outcome really has
    // left, so two banners can never both count the same pulls.
    const before = dist
    const budget = bannerBudgetFor(stop)
    const { after, missChance } = playBanner(before, type, bannerOdds(config, type), copies, total, budget)

    const startStates = statesOf(before, type)
    const endStates = statesOf(after, type)
    const chanceGuaranteed = (states: typeof startStates) =>
      states.reduce((sum, s) => sum + (s.guaranteed ? s.probability : 0), 0)
    const spentAlready = spentOf(before)
    const pullsLeft = (s: { spent: number }) => Math.max(0, total - s.spent)

    // Worst cases look at every reachable outcome, however unlikely.
    const worstStart = startStates.reduce((worst, s) =>
      pullsToGuarantee(type, s, copies) > pullsToGuarantee(type, worst, copies) ? s : worst)
    const shortfall = worstShortfall(before, type, copies, total, budget)
    const secured = shortfall <= 0

    // Averages, rounded as running totals so the rows shown always add up.
    const spentBefore = Math.round(averageSpent(before))
    const actualSpend = Math.round(averageSpent(after)) - spentBefore
    const availableAtStart = snapStart.totalPulls - spentBefore
    const availableAtEnd = total - spentBefore

    // Only keep the state of banner kinds that a later banner still needs.
    const later = new Set(chain.slice(index + 1).map(bannerTypeFor))
    dist = limitSize(later.has(type) ? after : forgetState(after, type), input.maxOutcomes)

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
      pullsToNextFiveStar: Math.max(1, hard - worstStart.pity),
      pullsForGuarantee: pullsToGuarantee(type, worstStart, copies),
      worstStart: { pity: worstStart.pity, guaranteed: worstStart.guaranteed },
      worstShortfall: shortfall,
      secured,
      spentBefore,
      availableAtStart,
      rewardsDuringBanner: Math.max(0, availableAtEnd - availableAtStart),
      availableAtEnd,
      budget,
      spendable: Math.round(spentAlready.reduce((sum, s) =>
        sum + s.probability * Math.min(budget ?? Infinity, pullsLeft(s)), 0)),
      availableAtEndLow: percentile(spentAlready, pullsLeft, 0.1),
      availableAtEndHigh: percentile(spentAlready, pullsLeft, 0.9),
      actualSpend,
      remainingAfter: availableAtEnd - actualSpend,
      startStates,
      startVaries: before.size > 1,
      pityBefore: percentile(startStates, (s) => s.pity, 0.5),
      guaranteedBefore: chanceGuaranteed(startStates),
      pityAfter: percentile(endStates, (s) => s.pity, 0.5),
      guaranteedAfter: chanceGuaranteed(endStates),
      // 100% is reserved for a banner every outcome can guarantee.
      successChance: secured ? 1 : Math.min(1 - 1e-9, Math.max(0, 1 - missChance)),
    })
  }

  return results
}
