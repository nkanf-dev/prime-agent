/**
 * Route health of one conversation: the shadow-degradation fingerprint that
 * decides whether a degraded Gemini 4 flagship (Hydrogen, Neon, Carbon, or Argon)
 * answer is refused and re-asked.
 * @module pi-antigravity-acp/route-health
 */

import type { Effort } from './config.ts'
import {
  evaluateDegradeFingerprint, isGemini4Flagship,
  type DegradeFingerprintInput, type DegradeFingerprintResult, type DegradeSignal,
  type FastDecodeCeilings, type GenUsageBatch, type StepUsageBatch,
} from './usage-db.ts'

/** One recorded verdict together with the model and time that produced it. */
export interface RouteVerdictState {
  verdict: DegradeFingerprintResult
  model: string
  updatedAt: string
}

/** Health numbers of one session. */
export interface RouteHealthSnapshot {
  model: string
  degraded: boolean
  score: number
  signals: DegradeSignal[]
  streamTps: number
  wallTps: number
  ttftSeconds: number
  thoughtTokens: number
  contextTokens: number
  consecutiveDegradedTurns: number
  interceptedSteps: number
  hasHealthyArgonCache: boolean
  updatedAt: string
}

/** Fields a reset may carry over instead of clearing. */
export type RouteHealthKeptField = 'interceptedSteps' | 'lastInterceptedState'

/** One step's inputs to the fingerprint, minus the rolling state owned here. */
export interface ObservingStep {
  model: string
  effort: Effort
  step: DegradeFingerprintInput['step']
  cwmEstTokens: number | undefined
  isToolStep: boolean
  recordUninterceptedHit: boolean
}

/** Route-health state and the evaluations that advance it. */
export class RouteHealth {
  readonly main: boolean
  private readonly ceilings: () => FastDecodeCeilings
  hasHealthyArgonCache = false
  consecutiveDegradedTurns = 0
  consecutiveBlockAlignedCache = 0
  interceptedSteps = 0
  prevCacheRead: number | undefined = undefined
  prevTotalInput: number | undefined = undefined
  lastContextTokens = 0
  degradeState: RouteVerdictState | undefined = undefined
  lastInterceptedState: RouteVerdictState | undefined = undefined
  turnDegradeHit: DegradeFingerprintResult | undefined = undefined
  turnEvaluatedSteps = 0
  turnSawExactPrefixCache = false

  /**
   * @param main - whether this is the session's main conversation.
   * @param ceilings - reads the current per-family `fast_decode` ceilings on every evaluation.
   */
  constructor(main: boolean, ceilings: () => FastDecodeCeilings = () => ({})) {
    this.main = main
    this.ceilings = ceilings
  }

  /** Clear the per-turn marks at the start of one ACP turn; session-wide rolling state survives. */
  beginTurn(): void {
    this.turnDegradeHit = undefined
    this.turnEvaluatedSteps = 0
    this.turnSawExactPrefixCache = false
  }

  /**
   * A fresh object with the same `main` flag and ceiling source.
   * @param options - fields carried over instead of cleared.
   * @returns the replacement state.
   */
  reset(options: { keep?: readonly RouteHealthKeptField[] } = {}): RouteHealth {
    const next = new RouteHealth(this.main, this.ceilings)
    if (options.keep?.includes('interceptedSteps') === true) next.interceptedSteps = this.interceptedSteps
    if (options.keep?.includes('lastInterceptedState') === true) next.lastInterceptedState = this.lastInterceptedState
    return next
  }

  /** Evaluate one model step and fold its verdict into the rolling state. */
  observeEvaluatedStep(input: ObservingStep): DegradeFingerprintResult {
    const verdict = evaluateDegradeFingerprint({
      model: input.model,
      effort: input.effort,
      step: input.step,
      ...(input.cwmEstTokens !== undefined ? { cwmEstTokens: input.cwmEstTokens } : {}),
      isToolStep: input.isToolStep,
      ...(this.prevCacheRead !== undefined ? { prevCacheRead: this.prevCacheRead } : {}),
      ...(this.prevTotalInput !== undefined ? { prevTotalInput: this.prevTotalInput } : {}),
      priorBlockAlignedCount: this.consecutiveBlockAlignedCache,
      fastDecodeWallTps: this.ceilings(),
    })
    if (!verdict.evaluated) return verdict
    if (verdict.contextTokens > 0) this.lastContextTokens = verdict.contextTokens
    this.prevCacheRead = input.step.cachedReadTokens
    this.prevTotalInput = verdict.contextTokens
    this.turnEvaluatedSteps += 1
    this.consecutiveBlockAlignedCache = verdict.blockAlignedCache ? this.consecutiveBlockAlignedCache + 1 : 0
    if (verdict.degraded) {
      if (input.recordUninterceptedHit) {
        if (this.turnDegradeHit === undefined || verdict.score >= this.turnDegradeHit.score) {
          this.turnDegradeHit = verdict
        }
        if (this.main) {
          this.degradeState = { verdict: this.turnDegradeHit, model: input.model, updatedAt: new Date().toISOString() }
        }
      }
    } else {
      if (verdict.exactPrefixCache) {
        this.turnSawExactPrefixCache = true
        this.hasHealthyArgonCache = true
      }
      if (this.main && this.turnDegradeHit === undefined) {
        this.degradeState = undefined
      }
    }
    return verdict
  }

  /** Fold one decoded `gen_metadata` batch into the rolling state. */
  observeGenBatchHealth(
    model: string,
    effort: Effort,
    genBatch: Pick<GenUsageBatch, 'steps'>,
    isToolStep: boolean,
    isInterceptable = isToolStep,
  ): DegradeFingerprintResult | undefined {
    let latest: DegradeFingerprintResult | undefined
    for (const [idx, rec] of genBatch.steps.entries()) {
      const isLast = idx === genBatch.steps.length - 1
      latest = this.observeEvaluatedStep({
        model,
        effort,
        step: rec,
        cwmEstTokens: rec.cwmEstTokens,
        isToolStep: isLast && isToolStep,
        recordUninterceptedHit: !(isLast && isInterceptable),
      })
    }
    return latest
  }

  /** Fold `steps`-table rows into the rolling state. */
  observeStepBatchHealth(model: string, effort: Effort, batch: Pick<StepUsageBatch, 'steps'>): void {
    for (const step of batch.steps) {
      this.observeEvaluatedStep({ model, effort, step, cwmEstTokens: undefined, isToolStep: false, recordUninterceptedHit: true })
    }
  }

  /** Settle one finished turn. */
  finalizeTurnHealth(model: string): void {
    if (!this.main) return
    if (!isGemini4Flagship(model)) {
      this.degradeState = undefined
      return
    }
    if (this.turnEvaluatedSteps === 0) return
    if (this.turnDegradeHit !== undefined) {
      this.consecutiveDegradedTurns += 1
      this.degradeState = { verdict: this.turnDegradeHit, model, updatedAt: new Date().toISOString() }
      return
    }
    this.consecutiveDegradedTurns = 0
    if (this.turnSawExactPrefixCache) this.hasHealthyArgonCache = true
    this.degradeState = undefined
  }

  /** Record a degraded verdict the plugin judged at an interceptable point but delivers anyway. */
  recordDeliveredHit(verdict: DegradeFingerprintResult, model: string): void {
    if (!verdict.degraded) return
    if (this.turnDegradeHit === undefined || verdict.score >= this.turnDegradeHit.score) this.turnDegradeHit = verdict
    if (this.main) this.degradeState = { verdict: this.turnDegradeHit, model, updatedAt: new Date().toISOString() }
  }

  /** Record a degraded attempt the plugin refuses to deliver. */
  noteDegradedAttempt(verdict: DegradeFingerprintResult, model: string): void {
    const nowIso = new Date().toISOString()
    this.lastInterceptedState = { verdict, model, updatedAt: nowIso }
    this.degradeState = { verdict, model, updatedAt: nowIso }
  }

  /** Health numbers to publish, preferring the live state and falling back to the last refused verdict. */
  snapshot(): RouteHealthSnapshot | undefined {
    const active = this.degradeState
    const healed = active === undefined && this.interceptedSteps > 0 ? this.lastInterceptedState : undefined
    const state = active ?? healed
    if (state === undefined) return undefined
    const degraded = active !== undefined && state.verdict.degraded
    return {
      model: state.model,
      degraded,
      score: degraded ? state.verdict.score : 0,
      signals: state.verdict.signals.map(s => ({ ...s })),
      streamTps: state.verdict.streamTps,
      wallTps: state.verdict.wallTps,
      ttftSeconds: state.verdict.ttftSeconds,
      thoughtTokens: state.verdict.thoughtTokens,
      contextTokens: this.lastContextTokens > 0 ? this.lastContextTokens : state.verdict.contextTokens,
      consecutiveDegradedTurns: this.consecutiveDegradedTurns,
      interceptedSteps: this.interceptedSteps,
      hasHealthyArgonCache: this.hasHealthyArgonCache,
      updatedAt: state.updatedAt,
    }
  }
}
