/**
 * Durable host-to-ACP session bindings, kept in `session-index.json` under the
 * primary account's Gemini home.
 * @module pi-antigravity-acp/session-store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { asEngineMode,                 } from './config.js'
                                                 

const MAX_PERSISTED_SESSIONS = 128

/** Durable host-to-ACP session binding stored in `session-index.json` for `session/load` resumption. */
                                        
                      
                   
                         
                       
                     
                    
                    
                               
                                
                     
                   
 

/** Reader and writer of the session index file. */
export class SessionStore {
                   filePath        
                   entries = new Map                               ()

  /** @param filePath - absolute path of `session-index.json`. */
  constructor(filePath        ) {
    this.filePath = filePath
    this.load()
  }

  /**
   * Binding recorded for one host session.
   * @param hostSessionId - host session id.
   * @returns the binding, or undefined when the session has none.
   */
  get(hostSessionId        )                                    {
    return this.entries.get(hostSessionId)
  }

  /**
   * Record one binding and rewrite the index.
   * @param hostSessionId - host session id.
   * @param entry - the binding without its timestamp.
   */
  save(hostSessionId        , entry                                          )       {
    this.entries.set(hostSessionId, { ...entry, updatedAt: Date.now() })
    this.flush()
  }

  /**
   * Drop one binding, rewriting the index only when it was recorded.
   * @param hostSessionId - host session id, or undefined when the session has none.
   */
  forget(hostSessionId                    )       {
    if (hostSessionId === undefined) return
    if (this.entries.delete(hostSessionId)) this.flush()
  }

          load()       {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))           
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [hostId, raw] of Object.entries(parsed                           )) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw                           
        if (
          typeof rec['acpSessionId'] !== 'string'
          || typeof rec['accountId'] !== 'string'
          || typeof rec['systemHash'] !== 'string'
          || !Array.isArray(rec['knownIds'])
        ) continue
        const engineMode = asEngineMode(rec['engineMode'])
        const promptCloak = typeof rec['promptCloak'] === 'boolean' ? rec['promptCloak'] : undefined
        const sessionCwd = typeof rec['sessionCwd'] === 'string' && rec['sessionCwd'].length > 0 ? rec['sessionCwd'] : undefined
        this.entries.set(hostId, {
          acpSessionId: rec['acpSessionId'],
          accountId: rec['accountId'],
          ...(engineMode !== undefined ? { engineMode } : {}),
          ...(promptCloak !== undefined ? { promptCloak } : {}),
          ...(sessionCwd !== undefined ? { sessionCwd } : {}),
          systemHash: rec['systemHash'],
          knownIds: rec['knownIds'].filter((x)              => typeof x === 'string'),
          advertisedTools: Array.isArray(rec['advertisedTools']) ? rec['advertisedTools']                 : [],
          knownTools: Array.isArray(rec['knownTools'])
            ? (rec['knownTools']             ).filter(
                (pair)                           => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string',
              )
            : [],
          issuedIds: Array.isArray(rec['issuedIds']) ? rec['issuedIds'].filter((x)              => typeof x === 'string') : [],
          updatedAt: typeof rec['updatedAt'] === 'number' && Number.isFinite(rec['updatedAt']) ? rec['updatedAt'] : 0,
        })
      }
    } catch {
      // Corrupt or outdated index file: start fresh without interrupting startup.
    }
  }

          flush()       {
    try {
      if (this.entries.size > MAX_PERSISTED_SESSIONS) {
        const sorted = [...this.entries.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
        while (this.entries.size > MAX_PERSISTED_SESSIONS && sorted.length > 0) {
          const oldest = sorted.shift()
          if (oldest !== undefined) this.entries.delete(oldest[0])
        }
      }
      mkdirSync(dirname(this.filePath), { recursive: true })
      const out                                        = {}
      for (const [k, v] of this.entries.entries()) out[k] = v
      const tmp = `${this.filePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(out))
      renameSync(tmp, this.filePath)
    } catch {
      // Best-effort cache index; failure falls back cleanly to in-memory sessions.
    }
  }
}


//# sourceURL=../src/session-store.ts