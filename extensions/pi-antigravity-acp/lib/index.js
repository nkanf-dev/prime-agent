/**
 * Pi Coding Agent extension entry point for Antigravity ACP (`pi-antigravity-acp`).
 * @module pi-antigravity-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
                                                                   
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

  const registryKey = Symbol.for('pi-antigravity-acp.sharedRuntimes')
  const g = globalThis
  const registry = g[registryKey] ??= new Map()
  const runtimeKey = `${resolve(loaded.path)}|${resolve(logBase)}|${effectiveConfig.provider}`

  let entry = registry.get(runtimeKey)
  if (entry === undefined) {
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
    const refreshers = new Set()
    const subagentChecks = new Set()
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
        for (const fn of [...refreshers]) {
          try { fn() } catch { /* ignore stale bridge */ }
        }
      },
      isSubagentSession: (sessionId) => {
        for (const fn of subagentChecks) {
          if (fn(sessionId)) return true
        }
        return false
      },
      autoRefreshOnBoot: false,
    })
    entry = {
      key: runtimeKey,
      runtime,
      configState,
      liveBridges: new Set(),
      refreshers,
      subagentChecks,
    }
    registry.set(runtimeKey, entry)
    info(`antigravity-acp: created shared runtime (pid=${process.pid}, provider=${effectiveConfig.provider})`)
  } else {
    info(`antigravity-acp: reusing shared runtime (pid=${process.pid}, refs=${entry.liveBridges.size + 1}, provider=${effectiveConfig.provider})`)
  }

  const shared = entry
  const bridgeHandle = { sessionId: undefined, cwd: undefined }
  shared.liveBridges.add(bridgeHandle)

  let bridge
  bridge = registerAntigravityExtension(pi, shared.runtime, shared.configState, {
    getFallbackSessionId: () => {
      if (shared.liveBridges.size !== 1) return undefined
      const sole = shared.liveBridges.values().next().value
      return sole?.sessionId
    },
    getFallbackCwd: () => {
      if (shared.liveBridges.size !== 1) return undefined
      const sole = shared.liveBridges.values().next().value
      return sole?.cwd
    },
    onSessionChange: ({ sessionId, cwd }) => {
      bridgeHandle.sessionId = sessionId
      bridgeHandle.cwd = cwd
    },
    onShutdown: async ({ sessionId }) => {
      shared.liveBridges.delete(bridgeHandle)
      shared.refreshers.delete(bridge.refreshProvider)
      shared.subagentChecks.delete(bridge.isSubagentSession)
      const targetId = sessionId ?? bridgeHandle.sessionId
      if (shared.liveBridges.size > 0) {
        const stillOwned = targetId !== undefined && [...shared.liveBridges].some(b => b.sessionId === targetId)
        if (!stillOwned) {
          await shared.runtime.releaseHostSession(targetId)
        }
        return
      }
      if (registry.get(shared.key) === shared) {
        registry.delete(shared.key)
      }
      await shared.runtime.dispose()
    },
  })
  shared.refreshers.add(bridge.refreshProvider)
  shared.subagentChecks.add(bridge.isSubagentSession)
}


//# sourceURL=../src/index.ts