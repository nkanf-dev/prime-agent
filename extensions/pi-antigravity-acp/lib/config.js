/**
 * Pure TypeScript configuration schema, JSON persistence (`~/.pi/agent/antigravity-acp.json`
 * or `$PI_ANTIGRAVITY_ACP_CONFIG`), and optional explicit DSH non-system account import.
 * @module pi-antigravity-acp/config
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DEFAULT_FAST_DECODE_WALL_TPS,                         } from './usage-db.js'

/** Reasoning effort ids accepted by the Antigravity ACP `thought_level` option. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']         
/** One Antigravity reasoning effort. */
                                           

/** One declared account of the pool. */
                                 
                                                                                               
            
                                                                           
                     
                                                                         
              
                                                                             
                  
                                                                                               
                             
                                                                             
                       
     
                                                                           
                                                     
     
                  
     
                                                                               
                                                    
                                                                            
     
                         
                                                                                                     
                   
                                                                                                                  
                 
 

/**
 * What the route-health fingerprint may do with a Gemini 4 flagship (Hydrogen,
 * Neon, Carbon, or Argon) step it flags:
 * - `observe`: record and display the verdict only; never refuse an answer or a tool call.
 * - `truncation`: refuse and re-answer only when the billed input was cut to the
 *   128K ceiling (`context_truncated`), the one signal that proves the model did
 *   not see the request; speed, cache-granularity, and shallow-thought signals
 *   are recorded only.
 * - `legacy`: refuse and re-answer on any degraded verdict (128K truncation, or
 *   two distinct signals on one step).
 */
export const DEGRADE_ACTIONS = ['observe', 'truncation', 'legacy']         
/** One route-health intervention level. */
                                                          

/**
 * How the extension runs the Antigravity ACP agent:
 * - `bridge`: launch `agy acp --agent pi-bridge`, disabling built-in tools and
 *   identity so Pi owns the system prompt and every tool call.
 * - `native`: launch `agy acp` with its native identity and built-in workspace
 *   tools (`read_file`, `edit_file`, `write_file`, `run_command`, etc.) in the
 *   session working directory, exposing non-overlapping Pi tools on MCP.
 */
export const ENGINE_MODES = ['bridge', 'native']         
/** One Antigravity ACP agent engine mode. */
                                                    

/**
 * How plan quota and account metadata are queried:
 * - `cli`: run `agy -p /usage --output-format json` only, without reading or
 *   replaying OAuth tokens outside the official CLI.
 * - `cloudcode`: read stored OAuth tokens directly against Cloud Code PA
 *   (`loadCodeAssist`, `retrieveUserQuotaSummary`, `fetchAvailableModels`).
 */
export const QUOTA_SOURCES = ['cli', 'cloudcode']         
/** One quota query source mode. */
                                                      

/** Default proactive rotation threshold, in percent of remaining quota. */
export const DEFAULT_QUOTA_SWITCH_THRESHOLD = 5

/** Validated extension configuration. */
                         
                                            
                  
                                                                        
                     
                                                             
                                           
                                                                                                      
                 
                                                                                                                            
              
     
                                                                              
                                                                          
             
     
                            
     
                                                                     
                                                                               
     
                       
     
                                                                      
                                                      
     
                         
                                                                                                             
                       
                                                    
                       
                                                                                                             
                    
                                                                                                                                            
                     
                                                                                                         
                         
                                                                 
                          
                                                                          
                              
                                                                                             
                          
                                                              
                      
                                                                                                                    
                            
                                                      
                     
                                                                                                                                        
                      
                                                                           
                                 
                                                                     
                 
                                                                                       
                    
                                                                                                                                              
                              
                                                                                                                    
                                       
                                                                            
                        
                                                                                                                                                  
                      
                                                                                     
                          
                                                                                                                         
                              
 

/**
 * Resolve Pi's agent configuration directory (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 * Read dynamically on every call so CLI `--agent-dir` overrides take effect.
 * @returns absolute Pi agent directory path.
 */
export function getPiAgentDir() {
  const envDir = process.env.PRIME_AGENT_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim()
  if (envDir !== undefined && envDir.length > 0) return resolve(envDir)
  return join(homedir(), '.prime', 'agent')
}

/**
 * Resolve the persisted JSON config file path (`$PI_ANTIGRAVITY_ACP_CONFIG` or
 * `~/.pi/agent/antigravity-acp.json`).
 * @returns absolute config file path.
 */
export function getConfigPath()         {
  const override = process.env.PI_ANTIGRAVITY_ACP_CONFIG?.trim()
  if (override !== undefined && override.length > 0) return resolve(override)
  return join(getPiAgentDir(), 'antigravity-acp.json')
}

/**
 * Resolve the isolated Antigravity cache/home directory (`$PI_ANTIGRAVITY_ACP_HOME`
 * or `~/.pi/agent/antigravity-acp`).
 * @returns absolute home directory path.
 */
export function getPluginHomeDir()         {
  const override = process.env.PI_ANTIGRAVITY_ACP_HOME?.trim()
  if (override !== undefined && override.length > 0) return resolve(override)
  return join(getPiAgentDir(), 'antigravity-acp')
}

function isRecord(value         )                                   {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value         , fallback        )         {
  return typeof value === 'string' ? value : fallback
}

function nonEmptyString(value         , fallback        )         {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function booleanValue(value         , fallback         )          {
  return typeof value === 'boolean' ? value : fallback
}

function intInRange(value         , min        , max        , fallback        )         {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function stringArray(value         )           {
  if (!Array.isArray(value)) return []
  return value.filter((item)                 => typeof item === 'string')
}

const UNSAFE_DICT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stringDict(value         )                         {
  const out                         = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (!UNSAFE_DICT_KEYS.has(key) && typeof item === 'string') out[key] = item
  }
  return out
}

function normalizedDisplayNames(value         )                         {
  const out                         = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (UNSAFE_DICT_KEYS.has(key) || typeof item !== 'string') continue
    const cleanKey = key.trim()
    const cleanVal = item.trim()
    if (cleanKey.length > 0 && cleanVal.length > 0) out[cleanKey] = cleanVal
  }
  return out
}

function parseAccountEntry(raw         )                             {
  if (!isRecord(raw)) return undefined
  const profile                 = {
    id: stringValue(raw.id, ''),
    displayName: stringValue(raw.displayName, ''),
    home: stringValue(raw.home, ''),
    enabled: booleanValue(raw.enabled, true),
    env: stringDict(raw.env),
    contextWindow: intInRange(raw.contextWindow, 0, 1_048_576, 0),
    visibleModels: stringArray(raw.visibleModels),
    priority: intInRange(raw.priority, 1, 999, 1),
    weight: intInRange(raw.weight, 1, 100, 1),
  }
  if (raw.system === true) profile.system = true
  // Preserve legacy `families` on raw entries only when migrateConfig runs later.
  if (Array.isArray(raw.families)) {
    (profile                                      ).families = stringArray(raw.families)
  }
  return profile
}

function parseFastDecodeWallTps(raw         )                     {
  const rec = isRecord(raw) ? raw : {}
  const numOrDefault = (val         , fallback        )         => (
    typeof val === 'number' && Number.isFinite(val) ? Math.max(0, val) : fallback
  )
  return {
    hydrogen: numOrDefault(rec.hydrogen, DEFAULT_FAST_DECODE_WALL_TPS.hydrogen),
    neon: numOrDefault(rec.neon, DEFAULT_FAST_DECODE_WALL_TPS.neon),
    carbon: numOrDefault(rec.carbon, DEFAULT_FAST_DECODE_WALL_TPS.carbon),
    argon: numOrDefault(rec.argon, DEFAULT_FAST_DECODE_WALL_TPS.argon),
  }
}

/**
 * Default configuration baseline when no persisted file exists.
 * @returns validated baseline configuration.
 */
export function defaultConfig()         {
  return {
    provider: 'antigravity',
    displayName: 'Antigravity',
    modelDisplayNames: {},
    command: '',
    home: '',
    accounts: [],
    configVersion: 0,
    visibleModels: [],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: true,
    patchScript: '',
    maxLiveSessions: 16,
    idleSessionTtlMs: 480_000,
    subagentSessionTtlMs: 45_000,
    idleProcessTtlMs: 180_000,
    parkSettleMs: 250,
    coldSwitchSettleMs: 80,
    keepAliveMs: 15_000,
    relayAfterMs: 85_000,
    longDecodeContinuations: 3,
    warmup: true,
    quotaTtlMs: 120_000,
    degradeAction: 'truncation',
    fastDecodeWallTps: { ...DEFAULT_FAST_DECODE_WALL_TPS },
    engineMode: 'native',
    promptCloak: true,
    quotaSource: 'cli',
    quotaSwitchThreshold: DEFAULT_QUOTA_SWITCH_THRESHOLD,
  }
}

/**
 * Validate and normalize an arbitrary JSON object into a complete {@link Config}.
 * @param raw - parsed config object.
 * @returns validated config.
 */
export function validateConfig(raw         )         {
  const base = defaultConfig()
  const rec = isRecord(raw) ? raw : {}
  const rawAccounts = Array.isArray(rec.accounts)
    ? rec.accounts.map(parseAccountEntry).filter((entry)                          => entry !== undefined)
    : base.accounts

  // A user-written JSON file that specifies explicit non-empty `accounts` without
  // legacy `configVersion`/`useSystemAccount`/`systemProfile` should stay exact
  // instead of silently adding a machine-wide `default` system account.
  const explicitAccountsOnly = rawAccounts.length > 0
    && rec.configVersion === undefined
    && rec.useSystemAccount === undefined
    && rec.systemProfile === undefined

  const configVersion = explicitAccountsOnly
    ? 2
    : intInRange(rec.configVersion, 0, Number.MAX_SAFE_INTEGER, base.configVersion)

  const out                                   = {
    provider: nonEmptyString(rec.provider, base.provider),
    displayName: nonEmptyString(rec.displayName, base.displayName),
    modelDisplayNames: normalizedDisplayNames(rec.modelDisplayNames),
    command: stringValue(rec.command, base.command),
    home: stringValue(rec.home, base.home),
    accounts: rawAccounts,
    configVersion,
    visibleModels: stringArray(rec.visibleModels),
    contextWindow: intInRange(rec.contextWindow, 0, 1_048_576, base.contextWindow),
    defaultEffort: asEffort(typeof rec.defaultEffort === 'string' ? rec.defaultEffort : undefined) ?? base.defaultEffort,
    autoPatch: booleanValue(rec.autoPatch, base.autoPatch),
    patchScript: stringValue(rec.patchScript, base.patchScript),
    maxLiveSessions: intInRange(rec.maxLiveSessions, 1, 64, base.maxLiveSessions),
    idleSessionTtlMs: intInRange(rec.idleSessionTtlMs, 10_000, Number.MAX_SAFE_INTEGER, base.idleSessionTtlMs),
    subagentSessionTtlMs: intInRange(rec.subagentSessionTtlMs, 5_000, Number.MAX_SAFE_INTEGER, base.subagentSessionTtlMs),
    idleProcessTtlMs: intInRange(rec.idleProcessTtlMs, 10_000, Number.MAX_SAFE_INTEGER, base.idleProcessTtlMs),
    parkSettleMs: intInRange(rec.parkSettleMs, 0, 5_000, base.parkSettleMs),
    coldSwitchSettleMs: intInRange(rec.coldSwitchSettleMs, 0, 2_000, base.coldSwitchSettleMs),
    keepAliveMs: intInRange(rec.keepAliveMs, 1_000, Number.MAX_SAFE_INTEGER, base.keepAliveMs),
    relayAfterMs: intInRange(rec.relayAfterMs, 5_000, 165_000, base.relayAfterMs),
    longDecodeContinuations: intInRange(rec.longDecodeContinuations, 0, 16, base.longDecodeContinuations),
    warmup: booleanValue(rec.warmup, base.warmup),
    quotaTtlMs: intInRange(rec.quotaTtlMs, 5_000, Number.MAX_SAFE_INTEGER, base.quotaTtlMs),
    degradeAction: asDegradeAction(rec.degradeAction) ?? base.degradeAction,
    fastDecodeWallTps: parseFastDecodeWallTps(rec.fastDecodeWallTps),
    engineMode: asEngineMode(rec.engineMode) ?? base.engineMode,
    promptCloak: booleanValue(rec.promptCloak, base.promptCloak),
    quotaSource: asQuotaSource(rec.quotaSource) ?? base.quotaSource,
    quotaSwitchThreshold: intInRange(rec.quotaSwitchThreshold, 0, 50, base.quotaSwitchThreshold),
  }
  if (rec.useSystemAccount !== undefined) out.useSystemAccount = rec.useSystemAccount
  if (rec.systemProfile !== undefined) out.systemProfile = rec.systemProfile
  return out          
}

/**
 * Read and validate the persisted config JSON from disk (or return defaults when absent).
 * @param configPath - optional path override (defaults to {@link getConfigPath}).
 * @returns validated config, resolved path, whether the file existed, and any parse warning.
 */
export function loadConfigFile(configPath         = getConfigPath())   
                
              
                  
                  
  {
  if (!existsSync(configPath)) {
    return { config: defaultConfig(), path: configPath, existed: false }
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))           
    return { config: validateConfig(raw), path: configPath, existed: true }
  } catch (error) {
    return {
      config: defaultConfig(),
      path: configPath,
      existed: true,
      warning: `antigravity-acp: failed to read config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Atomically write a validated {@link Config} JSON file to disk (`0o600`).
 * @param config - configuration to persist.
 * @param configPath - destination path (defaults to {@link getConfigPath}).
 */
export function saveConfigFile(config        , configPath         = getConfigPath())       {
  const validated = validateConfig(config)
  // Strip legacy migration-only keys before persisting.
  const clean                          = { ...validated }
  delete clean.useSystemAccount
  delete clean.systemProfile
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmpPath, configPath)
}

/** Result of importing non-system accounts from an existing DSH installation. */
                                          
                            
                   
                   
 

function unquoteYamlScalar(raw        )         {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return JSON.parse(trimmed)          
      } catch {
        return trimmed.slice(1, -1)
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'")
    }
  }
  return trimmed
}

function parseInlineStringArray(raw        )           {
  const inner = raw.trim().slice(1, -1).trim()
  if (inner.length === 0) return []
  return inner.split(',').map(part => unquoteYamlScalar(part)).filter(Boolean)
}

/**
 * Best-effort extraction of `accounts:` arrays from DSH `cordis.patch.yml` / `cordis.yml`
 * without pulling an external YAML parser dependency.
 */
function extractAccountsFromDshYaml(text        )                   {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)                           
      const rawAccounts = findJsonAccounts(parsed)
      return rawAccounts.map(parseAccountEntry).filter((a)                      => a !== undefined)
    } catch {
      return []
    }
  }
  const lines = text.split(/\r?\n/)
  const out                   = []
  for (let i = 0; i < lines.length; i++) {
    const headerMatch = /^(\s*)accounts:\s*(?:\[(.*)\])?\s*$/.exec(lines[i] ?? '')
    if (headerMatch === null) continue
    if (headerMatch[2] !== undefined && headerMatch[2].trim().length === 0) continue
    const baseIndent = headerMatch[1] .length
    let currentItem                                     
    let currentIndent = -1
    let nestedMapKey                   
    let nestedArrayKey                             

    const flush = ()       => {
      if (currentItem !== undefined) {
        const parsed = parseAccountEntry(currentItem)
        if (parsed !== undefined) out.push(parsed)
      }
      currentItem = undefined
      nestedMapKey = undefined
      nestedArrayKey = undefined
    }

    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? ''
      const stripped = line.trim()
      if (stripped.length === 0 || stripped.startsWith('#')) continue
      const indent = line.length - line.trimStart().length
      if (indent <= baseIndent && !stripped.startsWith('-')) break

      const itemStart = /^(\s*)-\s*(.*)$/.exec(line)
      if (itemStart !== null && (currentIndent < 0 || itemStart[1] .length <= currentIndent)) {
        flush()
        currentIndent = itemStart[1] .length
        currentItem = { env: {}, visibleModels: [] }
        const inlineProp = itemStart[2] .trim()
        if (inlineProp.length > 0) assignYamlAccountProp(currentItem, inlineProp)
        continue
      }
      if (currentItem === undefined) continue
      if (nestedArrayKey === 'visibleModels' && stripped.startsWith('- ')) {
        const val = unquoteYamlScalar(stripped.slice(2))
        if (val.length > 0) (currentItem.visibleModels            ).push(val)
        continue
      }
      if (nestedMapKey === 'env') {
        const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(stripped)
        if (kv !== null && indent > currentIndent + 2) {
          ;(currentItem.env                          )[kv[1] ] = unquoteYamlScalar(kv[2] )
          continue
        }
        nestedMapKey = undefined
      }
      nestedArrayKey = undefined
      const fieldMatch = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(stripped)
      if (fieldMatch === null) continue
      const key = fieldMatch[1] 
      const val = fieldMatch[2] .trim()
      if (key === 'env' && (val.length === 0 || val === '{}')) {
        nestedMapKey = val === '{}' ? undefined : 'env'
        continue
      }
      if (key === 'visibleModels' && (val.length === 0 || val.startsWith('['))) {
        if (val.startsWith('[')) currentItem.visibleModels = parseInlineStringArray(val)
        else nestedArrayKey = 'visibleModels'
        continue
      }
      assignYamlAccountProp(currentItem, `${key}: ${val}`)
    }
    flush()
  }
  return out
}

function assignYamlAccountProp(target                         , expr        )       {
  const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(expr)
  if (match === null) return
  const key = match[1] 
  const raw = match[2] .trim()
  if (key === 'enabled' || key === 'system') {
    target[key] = raw === 'true'
  } else if (key === 'contextWindow' || key === 'priority' || key === 'weight') {
    const n = Number(raw)
    if (Number.isFinite(n)) target[key] = n
  } else if (key === 'visibleModels' && raw.startsWith('[')) {
    target[key] = parseInlineStringArray(raw)
  } else if (key === 'id' || key === 'displayName' || key === 'home') {
    target[key] = unquoteYamlScalar(raw)
  }
}

function findJsonAccounts(node         )            {
  if (Array.isArray(node)) return node.flatMap(findJsonAccounts)
  if (!isRecord(node)) return []
  if (Array.isArray(node.accounts)) return node.accounts
  const collected            = []
  for (const val of Object.values(node)) {
    collected.push(...findJsonAccounts(val))
  }
  return collected
}

/**
 * Import non-system accounts from an existing DeepSeek Harness installation
 * (`~/.dsh/cache/antigravity-acp/accounts` or DSH profile patch configs) on
 * explicit user request (`/agy accounts import-dsh`). Does not modify `~/.dsh/`.
 * @param options.dshHome - optional DSH home override (defaults to `$DSH_HOME` or `~/.dsh`).
 * @param options.existing - already-configured accounts in Pi so duplicates are skipped.
 * @returns newly discovered non-system accounts with explicit `home` paths, plus skipped ids.
 */
export function importFromDshConfig(options   
                  
                                      
  = {})                          {
  const dshHome = options.dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const existingIds = new Set((options.existing ?? []).map(a => a.id))
  const imported                   = []
  const skipped           = []
  const sources           = []
  const seen = new Set        ()

  const storageAccountsDir = join(dshHome, 'storages', 'antigravity-acp', 'accounts')
  const cacheAccountsDir = join(dshHome, 'cache', 'antigravity-acp', 'accounts')

  const consider = (candidate                , sourceLabel        )       => {
    if (candidate.system === true) return
    const id = candidate.id.trim()
    if (id.length === 0) return
    if (seen.has(id)) return
    if (existingIds.has(id)) {
      if (!skipped.includes(id)) skipped.push(id)
      return
    }
    const candidateDirs = candidate.home.trim().length > 0
      ? [candidate.home.trim()]
      : [join(storageAccountsDir, id), join(cacheAccountsDir, id)]
    const resolvedHome = candidateDirs.find(dir => existsSync(dir))
    if (resolvedHome === undefined) return
    seen.add(id)
    if (!sources.includes(sourceLabel)) sources.push(sourceLabel)
    imported.push({
      ...candidate,
      id,
      home: resolvedHome,
      system: false,
    })
  }

  // 1. Scan DSH profile configs (`cordis.patch.yml`, `cordis.yml`).
  const profilesDir = join(dshHome, 'profiles')
  if (existsSync(profilesDir)) {
    try {
      for (const name of readdirSync(profilesDir)) {
        for (const filename of ['cordis.patch.yml', 'cordis.yml']) {
          const cfgFile = join(profilesDir, name, filename)
          if (!existsSync(cfgFile)) continue
          try {
            const parsed = extractAccountsFromDshYaml(readFileSync(cfgFile, 'utf8'))
            for (const entry of parsed) consider(entry, cfgFile)
          } catch {
            // Skip unreadable profile config.
          }
        }
      }
    } catch {
      // Ignore unreadable profiles directory.
    }
  }

  // 2. Scan `$DSH_HOME/storages/antigravity-acp/accounts` (current) and `$DSH_HOME/cache/antigravity-acp/accounts` (legacy).
  for (const accountsDir of [storageAccountsDir, cacheAccountsDir]) {
    if (!existsSync(accountsDir)) continue
    try {
      for (const entry of readdirSync(accountsDir)) {
        const dir = join(accountsDir, entry)
        try {
          if (!statSync(dir).isDirectory()) continue
        } catch {
          continue
        }
        const hasCred = existsSync(join(dir, 'home')) || existsSync(join(dir, 'gemini'))
        if (!hasCred) continue
        consider({
          id: entry,
          displayName: '',
          home: dir,
          enabled: true,
          env: {},
          contextWindow: 0,
          visibleModels: [],
          priority: 1,
          weight: 1,
        }, accountsDir)
      }
    } catch {
      // Ignore unreadable accounts directory.
    }
  }

  return { imported, skipped, sources }
}

/**
 * Read the current value of one possibly-wrapped config field.
 * Kept for compatibility with ported tests.
 * @param value - plain value or `{ get() }` wrapper.
 * @returns the current value.
 */
export function current   (value                  )    {
  if (value !== null && typeof value === 'object' && typeof (value                     ).get === 'function') {
    return (value                ).get()
  }
  return value     
}

/**
 * Narrow an arbitrary effort id to an Antigravity effort.
 * @param value - requested effort id.
 * @returns the effort, or undefined when Antigravity does not offer it.
 */
export function asEffort(value                    )                     {
  return (EFFORTS                     ).includes(value ?? '') ? value           : undefined
}

/**
 * Narrow an arbitrary id to a route-health intervention level.
 * @param value - requested level id.
 * @returns the level, or undefined when it is not one of {@link DEGRADE_ACTIONS}.
 */
export function asDegradeAction(value         )                            {
  return typeof value === 'string' && (DEGRADE_ACTIONS                     ).includes(value) ? value                  : undefined
}

/**
 * Narrow an arbitrary id to an Antigravity ACP engine mode.
 * @param value - requested engine mode id.
 * @returns the engine mode, or undefined when it is not one of {@link ENGINE_MODES}.
 */
export function asEngineMode(value         )                         {
  return typeof value === 'string' && (ENGINE_MODES                     ).includes(value) ? value               : undefined
}

/**
 * Narrow an arbitrary id to a quota query source.
 * @param value - requested quota source id.
 * @returns the quota source, or undefined when it is not one of {@link QUOTA_SOURCES}.
 */
export function asQuotaSource(value         )                          {
  return typeof value === 'string' && (QUOTA_SOURCES                     ).includes(value) ? value                : undefined
}

/**
 * Narrow an arbitrary value to the proactive quota rotation threshold (`0..50`).
 * @param value - requested percent.
 * @returns integer percent in `0..50`, or undefined when out of range.
 */
export function asQuotaSwitchThreshold(value         )                     {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 50 ? value : undefined
}


//# sourceURL=../src/config.ts