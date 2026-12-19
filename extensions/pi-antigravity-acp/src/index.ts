/**
 * Pi Coding Agent extension entry point for Antigravity ACP (`pi-antigravity-acp`).
 * @module pi-antigravity-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { accountVisibleModels, pluginHome } from './accounts.ts'
import { FALLBACK_MODELS } from './catalog.ts'
import { loadConfigFile, saveConfigFile, type AccountProfile, type Config } from './config.ts'
import { CONFIG_VERSION, migrateConfig, normalizeAccounts, storedEqual, type MigrationResult } from './migrate.ts'
import { registerAntigravityExtension, resolveInlineImage } from './pi-bridge.ts'
import { defaultHome, reapOrphanAntigravityProcesses } from './preflight.ts'
import { AntigravityRuntime } from './runtime.ts'
import { createNodeAcpSpawner, createNodeCommandRunner } from './subprocess.ts'

export type { Config } from './config.ts'
export const name = 'pi-antigravity-acp'

function isCurrentShape(version: unknown): boolean {
  return typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION
}

/** Normalize accounts view compatibly with migrated configuration. */
export function liveAccounts(
  config: Pick<Config, 'accounts' | 'configVersion' | 'visibleModels'>,
  catalogIds: readonly string[],
): { get(): AccountProfile[] } {
  return {
    get: () => normalizeAccounts(config.accounts, {
      modern: isCurrentShape(config.configVersion),
      providerVisible: accountVisibleModels(config.visibleModels),
      catalogIds,
    }) as unknown as AccountProfile[],
  }
}

/** Persist one-shot config migration when an existing file still held legacy fields. */
export async function writeMigrationBack(input: {
  existed: boolean
  configPath: string
  migrated: MigrationResult
  config: Config
  warn(message: string): void
}): Promise<'written' | 'skipped' | 'failed'> {
  if (!input.existed || !input.migrated.changed) return 'skipped'
  if (storedEqual(input.migrated.config, input.config)) return 'skipped'
  try {
    saveConfigFile({ ...input.config, ...(input.migrated.config as Partial<Config>) }, input.configPath)
    return 'written'
  } catch (error) {
    input.warn(`antigravity-acp: could not store migrated config: ${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  }
}

function appendLog(logPath: string, level: 'INFO' | 'WARN', message: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt TUI or print-mode output.
  }
}

/** Pi ExtensionFactory registering the Antigravity ACP provider and `/agy` command. */
export default function (pi: ExtensionAPI): void {
  const loaded = loadConfigFile()
  const catalogIds = FALLBACK_MODELS.map(m => m.id)
  const migrated = migrateConfig(loaded.config as unknown as Record<string, unknown>, catalogIds)
  const effectiveConfig: Config = {
    ...loaded.config,
    ...(migrated.config as Partial<Config>),
    accounts: normalizeAccounts(migrated.config.accounts, {
      modern: isCurrentShape(migrated.config.configVersion),
      providerVisible: accountVisibleModels(loaded.config.visibleModels),
      catalogIds,
    }) as unknown as AccountProfile[],
  }

  const logBase = effectiveConfig.home.length > 0 ? effectiveConfig.home : defaultHome()
  const logPath = join(logBase, 'extension.log')
  const info = (message: string): void => appendLog(logPath, 'INFO', message)
  const warn = (message: string): void => appendLog(logPath, 'WARN', message)
  if (loaded.warning !== undefined) warn(loaded.warning)
  for (const warning of migrated.warnings) warn(warning)

  const reapRoots = [
    pluginHome(effectiveConfig.home),
    ...effectiveConfig.accounts.map(account => account.home).filter(h => h.length > 0),
  ]
  const reaped = reapOrphanAntigravityProcesses(reapRoots)
  if (reaped > 0) info(`antigravity-acp: reaped ${reaped} orphan Antigravity ACP process(es)`)

  if (loaded.existed && migrated.changed) {
    try {
      saveConfigFile(effectiveConfig, loaded.path)
    } catch (error) {
      warn(`antigravity-acp: could not persist migrated config: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const configState = {
    config: effectiveConfig,
    configPath: loaded.path,
  }

  let refreshProviderFn: (() => void) | undefined
  let isSubagentFn: ((sessionId: string) => boolean) | undefined

  const runtime = new AntigravityRuntime({
    config: effectiveConfig,
    spawnAcp: createNodeAcpSpawner(),
    runCommand: createNodeCommandRunner(),
    readImage: resolveInlineImage,
    canReadImages: () => true,
    log: {
      info,
      warn,
    },
    onModelsChanged: () => {
      refreshProviderFn?.()
    },
    isSubagentSession: sessionId => isSubagentFn?.(sessionId) ?? false,
    autoRefreshOnBoot: false,
  })

  const bridge = registerAntigravityExtension(pi, runtime, configState)
  refreshProviderFn = bridge.refreshProvider
  isSubagentFn = bridge.isSubagentSession
}
