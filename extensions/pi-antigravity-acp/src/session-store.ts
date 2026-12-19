/**
 * Durable host-to-ACP session bindings, kept in `session-index.json` under the
 * primary account's Gemini home.
 * @module pi-antigravity-acp/session-store
 */

import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { asEngineMode, type EngineMode } from './config.ts'
import type { BridgeTool } from './mcp-bridge.ts'

const MAX_PERSISTED_SESSIONS = 128
const LOCK_RETRY_COUNT = 12
const LOCK_RETRY_MS = 10
const LOCK_STALE_MS = 5_000
const RENAME_RETRY_COUNT = 5
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* fallback spin */ }
  }
}

function statKey(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.size}:${st.mtimeMs}`
  } catch {
    return ''
  }
}

function parseEntries(filePath: string): Map<string, PersistedSessionEntry> {
  const entries = new Map<string, PersistedSessionEntry>()
  if (!existsSync(filePath)) return entries
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return entries
    for (const [hostId, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const rec = raw as Record<string, unknown>
      if (
        typeof rec['acpSessionId'] !== 'string'
        || typeof rec['accountId'] !== 'string'
        || typeof rec['systemHash'] !== 'string'
        || !Array.isArray(rec['knownIds'])
      ) continue
      const engineMode = asEngineMode(rec['engineMode'])
      const promptCloak = typeof rec['promptCloak'] === 'boolean' ? rec['promptCloak'] : undefined
      const sessionCwd = typeof rec['sessionCwd'] === 'string' && rec['sessionCwd'].length > 0 ? rec['sessionCwd'] : undefined
      entries.set(hostId, {
        acpSessionId: rec['acpSessionId'],
        accountId: rec['accountId'],
        ...(engineMode !== undefined ? { engineMode } : {}),
        ...(promptCloak !== undefined ? { promptCloak } : {}),
        ...(sessionCwd !== undefined ? { sessionCwd } : {}),
        systemHash: rec['systemHash'],
        knownIds: rec['knownIds'].filter((x): x is string => typeof x === 'string'),
        advertisedTools: Array.isArray(rec['advertisedTools']) ? rec['advertisedTools'] as BridgeTool[] : [],
        knownTools: Array.isArray(rec['knownTools'])
          ? (rec['knownTools'] as unknown[]).filter(
              (pair): pair is [string, string] => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string',
            )
          : [],
        issuedIds: Array.isArray(rec['issuedIds']) ? rec['issuedIds'].filter((x): x is string => typeof x === 'string') : [],
        updatedAt: typeof rec['updatedAt'] === 'number' && Number.isFinite(rec['updatedAt']) ? rec['updatedAt'] : 0,
      })
    }
  } catch {
    // Corrupt or outdated index file: start fresh without interrupting startup.
  }
  return entries
}

function renameWithRetry(tmp: string, dest: string): void {
  for (let attempt = 0; attempt < RENAME_RETRY_COUNT; attempt++) {
    try {
      renameSync(tmp, dest)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (attempt === RENAME_RETRY_COUNT - 1 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw error
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
}

/** Durable host-to-ACP session binding stored in `session-index.json` for `session/load` resumption. */
export interface PersistedSessionEntry {
  acpSessionId: string
  accountId: string
  engineMode?: EngineMode
  promptCloak?: boolean
  sessionCwd?: string
  systemHash: string
  knownIds: string[]
  advertisedTools: BridgeTool[]
  knownTools: [string, string][]
  issuedIds: string[]
  updatedAt: number
}

/** Reader and writer of the session index file with merge-on-write across processes. */
export class SessionStore {
  private readonly filePath: string
  private readonly lockPath: string
  private entries = new Map<string, PersistedSessionEntry>()
  private lastStatKey = ''

  /** @param filePath - absolute path of `session-index.json`. */
  constructor(filePath: string) {
    this.filePath = filePath
    this.lockPath = `${filePath}.lock`
    this.load()
  }

  /**
   * Binding recorded for one host session.
   * @param hostSessionId - host session id.
   * @returns the binding, or undefined when the session has none.
   */
  get(hostSessionId: string): PersistedSessionEntry | undefined {
    const currentStat = statKey(this.filePath)
    if (currentStat !== this.lastStatKey) {
      this.load()
    }
    return this.entries.get(hostSessionId)
  }

  /**
   * Record one binding, merging into the latest index on disk.
   * @param hostSessionId - host session id.
   * @param entry - the binding without its timestamp.
   */
  save(hostSessionId: string, entry: Omit<PersistedSessionEntry, 'updatedAt'>): void {
    const next: PersistedSessionEntry = { ...entry, updatedAt: Date.now() }
    this.entries.set(hostSessionId, next)
    this.mergeAndFlush(hostSessionId, next, undefined)
  }

  /**
   * Drop one binding, rewriting the index only when it existed locally or on disk.
   * @param hostSessionId - host session id, or undefined when the session has none.
   */
  forget(hostSessionId: string | undefined): void {
    if (hostSessionId === undefined) return
    const hadLocal = this.entries.delete(hostSessionId)
    this.mergeAndFlush(undefined, undefined, hostSessionId, hadLocal)
  }

  private load(): void {
    this.lastStatKey = statKey(this.filePath)
    this.entries = parseEntries(this.filePath)
  }

  private withLock(fn: () => void): void {
    let fd: number | undefined
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt++) {
        try {
          fd = openSync(this.lockPath, 'wx')
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          if (code !== 'EEXIST') break
          try {
            const st = statSync(this.lockPath)
            if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
              unlinkSync(this.lockPath)
              continue
            }
          } catch {
            continue
          }
          sleepSync(LOCK_RETRY_MS)
        }
      }
      fn()
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
        try { unlinkSync(this.lockPath) } catch { /* ignore */ }
      }
    }
  }

  private mergeAndFlush(
    upsertId: string | undefined,
    upsertEntry: PersistedSessionEntry | undefined,
    removeId: string | undefined,
    forceWrite = false,
  ): void {
    try {
      this.withLock(() => {
        const merged = parseEntries(this.filePath)
        let changed = forceWrite || upsertId !== undefined
        if (upsertId !== undefined && upsertEntry !== undefined) {
          merged.set(upsertId, upsertEntry)
        }
        if (removeId !== undefined) {
          if (merged.delete(removeId)) changed = true
        }
        if (!changed) {
          this.entries = merged
          this.lastStatKey = statKey(this.filePath)
          return
        }
        if (merged.size > MAX_PERSISTED_SESSIONS) {
          const sorted = [...merged.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
          while (merged.size > MAX_PERSISTED_SESSIONS && sorted.length > 0) {
            const oldest = sorted.shift()
            if (oldest !== undefined) merged.delete(oldest[0])
          }
        }
        mkdirSync(dirname(this.filePath), { recursive: true })
        const out: Record<string, PersistedSessionEntry> = {}
        for (const [k, v] of merged.entries()) out[k] = v
        const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
        try {
          writeFileSync(tmp, JSON.stringify(out))
          renameWithRetry(tmp, this.filePath)
        } finally {
          if (existsSync(tmp)) {
            try { unlinkSync(tmp) } catch { /* ignore */ }
          }
        }
        this.entries = merged
        this.lastStatKey = statKey(this.filePath)
      })
    } catch {
      // Best-effort cache index; failure falls back cleanly to in-memory sessions.
    }
  }
}
