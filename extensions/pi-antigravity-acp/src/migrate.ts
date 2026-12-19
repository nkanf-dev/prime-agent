/**
 * One-shot migration of a stored configuration to the merged shape: an
 * account's `families` becomes a concrete `visibleModels` list, and the old
 * `useSystemAccount` / `systemProfile` pair becomes a `system: true` row at the
 * head of `accounts`.
 * @module pi-antigravity-acp/migrate
 */

import { accountVisibleModels, familyForModel, MODEL_FAMILIES, SYSTEM_ACCOUNT_ID, type Family } from './accounts.ts'

/** Version written to every migrated configuration. */
export const CONFIG_VERSION = 2

const CONTEXT_WINDOW_DEFAULT = 0
const PRIORITY_DEFAULT = 1
const WEIGHT_DEFAULT = 1
const WARN = 'antigravity-acp: '

/** Result of {@link migrateConfig}. */
export interface MigrationResult {
  config: Record<string, unknown>
  changed: boolean
  warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

function numberAtLeast(value: unknown, minimum: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
}

function accountLabel(profile: Record<string, unknown>): string {
  const id = typeof profile.id === 'string' ? profile.id.trim() : ''
  return id.length === 0 ? '(unnamed)' : `"${id}"`
}

/** Structural equality of two stored values, ignoring object key order. */
export function storedEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => storedEqual(item, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => Object.hasOwn(right, key) && storedEqual(left[key], right[key]))
}

function accountFamilies(value: readonly string[] | undefined): Family[] {
  if (value === undefined || value.length === 0) return []
  return MODEL_FAMILIES.filter(family => value.includes(family))
}

/** Fold one stored account's retired `families` gate into its `visibleModels`. */
export function migrateAccountProfile(
  profile: Record<string, unknown>,
  providerVisible: readonly string[],
  catalogIds: readonly string[],
  warnings: string[] = [],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...profile }
  const declaredFamilies = stringList(profile.families)
  const families = accountFamilies(declaredFamilies)
  delete next.families
  if (families.length === 0) return next
  const label = accountLabel(profile)
  let candidates: readonly string[]
  if (providerVisible.length > 0) {
    candidates = providerVisible
  } else {
    candidates = catalogIds
    warnings.push(`${WARN}account ${label} declares families but the provider offers no visibleModels; its model list was fixed from the current catalog, confirm it in config`)
  }
  const allowed = candidates.filter(id => families.includes(familyForModel(id)))
  const declaredModels = accountVisibleModels(stringList(profile.visibleModels))
  const narrowed = declaredModels.length > 0 ? declaredModels.filter(id => allowed.includes(id)) : allowed
  if (narrowed.length === 0) {
    warnings.push(`${WARN}account ${label} would match no model once families is folded into visibleModels; its families were kept for a manual review`)
    next.families = declaredFamilies
    return next
  }
  next.visibleModels = narrowed
  return next
}

function systemProfileAccount(profile: Record<string, unknown>): Record<string, unknown> {
  return {
    id: SYSTEM_ACCOUNT_ID,
    system: true,
    displayName: '',
    home: '',
    enabled: true,
    env: stringRecord(profile.env),
    contextWindow: numberAtLeast(profile.contextWindow, 0, CONTEXT_WINDOW_DEFAULT),
    families: stringList(profile.families),
    visibleModels: stringList(profile.visibleModels),
    priority: numberAtLeast(profile.priority, 1, PRIORITY_DEFAULT),
    weight: numberAtLeast(profile.weight, 1, WEIGHT_DEFAULT),
  }
}

/** Options of {@link normalizeAccounts}. */
export interface NormalizeAccountsOptions {
  modern: boolean
  providerVisible: readonly string[]
  catalogIds: readonly string[]
  systemProfile?: unknown
  useSystemAccount?: unknown
  warnings?: string[]
}

/** Normalize one stored account list to the merged shape. */
export function normalizeAccounts(raw: unknown, options: NormalizeAccountsOptions): Record<string, unknown>[] {
  const warnings = options.warnings ?? []
  const stored = Array.isArray(raw) ? raw : []
  const accounts = stored.map(entry => isRecord(entry)
    ? migrateAccountProfile(entry, options.providerVisible, options.catalogIds, warnings)
    : entry)
  const hasSystemAccount = accounts.some(entry => isRecord(entry) && entry.system === true)
  if (options.modern || hasSystemAccount || options.useSystemAccount === false) return accounts
  if (accounts.some(entry => isRecord(entry) && entry.id === SYSTEM_ACCOUNT_ID)) {
    warnings.push(`${WARN}a declared account already uses the id "${SYSTEM_ACCOUNT_ID}"; the machine account was not added`)
    return accounts
  }
  const source = isRecord(options.systemProfile) ? options.systemProfile : {}
  accounts.unshift(migrateAccountProfile(systemProfileAccount(source), options.providerVisible, options.catalogIds, warnings))
  return accounts
}

/** Migrate one stored configuration. */
export function migrateConfig(raw: unknown, catalogIds: readonly string[]): MigrationResult {
  const input = isRecord(raw) ? raw : {}
  const warnings: string[] = []
  const config: Record<string, unknown> = { ...input }
  const version = input.configVersion
  const modern = typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION
  const providerVisible = accountVisibleModels(stringList(input.visibleModels))
  const accounts = normalizeAccounts(input.accounts, {
    modern,
    providerVisible,
    catalogIds,
    ...input.systemProfile !== undefined ? { systemProfile: input.systemProfile } : {},
    ...input.useSystemAccount !== undefined ? { useSystemAccount: input.useSystemAccount } : {},
    warnings,
  })
  if (Object.hasOwn(input, 'accounts') || accounts.length > 0) config.accounts = accounts
  delete config.systemProfile
  delete config.useSystemAccount
  const declaredVersion = typeof version === 'number' && Number.isFinite(version) ? version : 0
  config.configVersion = Math.max(CONFIG_VERSION, declaredVersion)
  return { config, changed: !storedEqual(input, config), warnings }
}
