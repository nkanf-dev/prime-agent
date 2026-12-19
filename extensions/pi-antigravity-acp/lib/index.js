/**
 * Pi Coding Agent extension entry point for Antigravity ACP (`pi-antigravity-acp`).
 * @module pi-antigravity-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
                                                                   
import { accountVisibleModels, pluginHome } from './accounts.js'
import { FALLBACK_MODELS } from './catalog.js'
import { loadConfigFile, saveConfigFile,                                  } from './config.js'
import { CONFIG_VERSION, migrateConfig, normalizeAccounts, storedEqual,                      } from './migrate.js'
import { registerAntigravityExtension, resolveInlineImage } from './pi-bridge.js'
import { defaultHome, reapOrphanAntigravityProcesses } from './preflight.js'
import { AntigravityRuntime } from './runtime.js'
import { createNodeAcpSpawner, createNodeCommandRunner } from './subprocess.js'

                                         
export const name = 'pi-antigravity-acp'

function isCurrentShape(version         )          {
  return typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION
}

/** Normalize accounts view compatibly with migrated configuration. */
export function liveAccounts(
  config                                                              ,
  catalogIds                   ,
)                              {
  return {
    get: () => normalizeAccounts(config.accounts, {
      modern: isCurrentShape(config.configVersion),
      providerVisible: accountVisibleModels(config.visibleModels),
      catalogIds,
    })                               ,
  }
}

/** Persist one-shot config migration when an existing file still held legacy fields. */
export async function writeMigrationBack(input   
                  
                    
                           
                
                             
 )                                            {
  if (!input.existed || !input.migrated.changed) return 'skipped'
  if (storedEqual(input.migrated.config, input.config)) return 'skipped'
  try {
    saveConfigFile({ ...input.config, ...(input.migrated.config                   ) }, input.configPath)
    return 'written'
  } catch (error) {
    input.warn(`antigravity-acp: could not store migrated config: ${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  }
}

function appendLog(logPath        , level                 , message        )       {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt TUI or print-mode output.
  }
}

/** Pi ExtensionFactory registering the Antigravity ACP provider and `/agy` command. */
export default function (pi              )       {
  const loaded = loadConfigFile()
  const catalogIds = FALLBACK_MODELS.map(m => m.id)
  const migrated = migrateConfig(loaded.config                                      , catalogIds)
  const effectiveConfig         = {
    ...loaded.config,
    ...(migrated.config                   ),
    accounts: normalizeAccounts(migrated.config.accounts, {
      modern: isCurrentShape(migrated.config.configVersion),
      providerVisible: accountVisibleModels(loaded.config.visibleModels),
      catalogIds,
    })                               ,
  }

  const logBase = effectiveConfig.home.length > 0 ? effectiveConfig.home : defaultHome()
  const logPath = join(logBase, 'extension.log')
  const info = (message        )       => appendLog(logPath, 'INFO', message)
  const warn = (message        )       => appendLog(logPath, 'WARN', message)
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

  let refreshProviderFn                          
  let isSubagentFn                                              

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


//# sourceURL=../src/index.ts