/**
 * Account slots: everything one configured account owns at runtime — its
 * sandbox layout, its environment overlay, its preflight facts, and its ACP
 * front.
 * @module pi-antigravity-acp/slots
 */

import { accountEnv, type AccountLayout } from './accounts.ts'
import type { AcpProcess } from './acp-process.ts'
import type { CatalogModel } from './catalog.ts'
import type { SubscriptionTier } from './cloudcode.ts'
import type { Effort, EngineMode } from './config.ts'
import type { PreflightResult } from './preflight.ts'

/** Everything owned by one account: its sandbox, its preflight facts, and its ACP front. */
export interface AccountSlot {
  layout: AccountLayout
  env: NodeJS.ProcessEnv
  preflight: PreflightResult | undefined
  preflightPromise: Promise<PreflightResult> | undefined
  process: AcpProcess | undefined
  starting: Promise<AcpProcess> | undefined
  engineMode: EngineMode | undefined
  frontCwd: string | undefined
  state: 'idle' | 'starting' | 'ready' | 'error'
  error: string | undefined
  readyAt: number
  email: string | undefined
  subscriptionTier: SubscriptionTier | undefined
  subscriptionName: string | undefined
  availableModels: CatalogModel[] | undefined
  effortsByModel: Record<string, Effort[]> | undefined
  maxTokensByModel: Record<string, number> | undefined
  disabledModels: string[] | undefined
  verification?: { message: string; url: string | undefined; at: number } | undefined
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

/**
 * A fresh, idle slot for one account: its layout, its environment, and empty
 * process/preflight/entitlement state.
 * @param layout - account layout the slot serves.
 * @returns the new slot.
 */
export function newSlot(layout: AccountLayout): AccountSlot {
  return {
    layout,
    env: accountEnv(layout),
    preflight: undefined,
    preflightPromise: undefined,
    process: undefined,
    starting: undefined,
    engineMode: undefined,
    frontCwd: undefined,
    state: 'idle',
    error: undefined,
    readyAt: 0,
    email: undefined,
    subscriptionTier: undefined,
    subscriptionName: undefined,
    availableModels: undefined,
    effortsByModel: undefined,
    maxTokensByModel: undefined,
    disabledModels: undefined,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
}

/**
 * Repoint an existing slot at a re-resolved layout, keeping the state that belongs to the account itself.
 * @param slot - slot to update in place.
 * @param layout - freshly resolved layout for the same account id.
 * @returns true when the environment overlay changed.
 */
export function rebaseSlot(slot: AccountSlot, layout: AccountLayout): boolean {
  slot.layout = layout
  const nextEnv = accountEnv(layout)
  const envChanged = JSON.stringify(slot.env) !== JSON.stringify(nextEnv)
  slot.env = nextEnv
  return envChanged
}

/**
 * Whether upstream marked one model disabled on an account. Gemini 4 flagship
 * families (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`)
 * are listed by family name, so one family entry covers every variant of that family.
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account's own report disables the model.
 */
export function slotDisablesModel(slot: AccountSlot, model: string): boolean {
  return slot.disabledModels?.some(entry => entry === model
    || model.startsWith(`${entry}-`)
    || (/argon/i.test(entry) && /argon/i.test(model))
    || (/carbon/i.test(entry) && /carbon/i.test(model))
    || (/hydrogen/i.test(entry) && /hydrogen/i.test(model))
    || (/neon/i.test(entry) && /neon/i.test(model))) === true
}

/**
 * Whether one account's own report rules out a model: upstream marked it
 * disabled, or the account announced a catalogue that lacks it.
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account positively cannot serve the model.
 */
export function slotDeniesModel(slot: AccountSlot, model: string): boolean {
  if (slotDisablesModel(slot, model)) return true
  const listed = slot.availableModels
  if (listed === undefined || listed.length === 0) return false
  return !listed.some(entry => entry.id === model)
}
