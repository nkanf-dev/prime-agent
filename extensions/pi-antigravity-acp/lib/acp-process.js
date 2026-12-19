/**
 * One long-lived `agy acp` front process. With `--process-per-session` the
 * front serves every ACP session from an isolated worker, so the main
 * conversation, each subagent, and auxiliary calls run concurrently on one
 * stdio link.
 * @module pi-antigravity-acp/acp-process
 */

                                                     
import { JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.js'

/** Minimal handle of a spawned ACP process. */
                           
                 
                  
                                                                 
                   
                      
 

/** Launches one ACP process. */
                                                                                                              

/** Per-session observer of agent notifications and requests. */
                                     
                                          
                                                                                
 

/** File or resource location reported on an ACP tool call. */
                                  
               
                        
 

/** One `session/update` payload. */
                                   
                       
                                           
                     
               
                
                 
               
                               
                    
                        
                      
                         
                                   
               
               
                        
 

/** Structured MCP metadata the agent reports for one tool call. */
                                  
                        
                     
                 
                      
                   
               
               
                        
 

/** One select-type session configuration option. */
                                  
            
               
                   
               
                       
                                                                    
 

/** `session/request_permission` parameters. */
                                       
                   
              
                       
                 
                  
                 
                                 
                      
                          
                        
                           
   
                                                              
 

/** `session/request_permission` outcome. */
                                                                                                       

/** `session/new` result. */
                                      
                   
                                   
            
                                                          
                           
   
                                 
 

/** `session/prompt` result. */
                                  
                    
           
                        
                         
                             
                              
                          
                        
   
 

/** Launch parameters of the front process. */
                                    
                         
             
                                   
                   
                    
                       
                                 
 

/** One running `agy acp` front with its initialized link. */
export class AcpProcess {
                   options                   
                   listeners = new Map                            ()
          child                      
          childExit                = Promise.resolve()
          peer                         
          exitError                   
  initializeResult                                     
                   exitListeners = new Set                        ()

  /** @param options - launch parameters. */
  constructor(options                   ) {
    this.options = options
  }

  /** Whether the process is running with an initialized link. */
  get alive()          {
    return this.peer !== undefined && !this.peer.isClosed && this.exitError === undefined
  }

  /** Resolves when the underlying OS child process exits. */
  get exited()                {
    return this.childExit
  }

  /** Observe process exit or link closure. */
  onExit(listener                        )             {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /** Spawn the process and complete the ACP `initialize` handshake. */
  async start(timeoutMs        )                {
    const child = this.options.spawn(this.options.argv, this.options.cwd, this.options.env)
    this.child = child
    this.childExit = child.exited.then(() => undefined, () => undefined)
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onClose: (error) => this.fail(error),
      onProtocolError: (detail) => this.options.log?.(`acp: dropped frame: ${detail}`),
    })
    this.peer = peer
    void child.exited.then(({ code, signal }) => {
      const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const error = new Error(`agy acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`)
      peer.close(error)
      this.fail(error)
    })
    this.initializeResult = await peer.request                         ('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
    }, { timeoutMs })
  }

  /**
   * Terminate the process and resolve once the child exits (bounded by `graceMs`).
   * @param graceMs - maximum wait for child exit confirmation.
   * @returns resolves once child exit is observed or `graceMs` elapses.
   */
  stop(graceMs = 6_000)                {
    const reason = new Error('ACP process stopped')
    this.peer?.close(reason)
    this.fail(reason)
    this.child?.terminate()
    if (this.child === undefined) return Promise.resolve()
    return new Promise      ((resolve) => {
      const timer = setTimeout(resolve, graceMs)
      timer.unref?.()
      void this.childExit.finally(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /** Create one ACP session. */
  async newSession(params                         , listener                    , timeoutMs        )                               {
    const result = await this.link().request                     ('session/new', params, { timeoutMs })
    this.listeners.set(result.sessionId, listener)
    return result
  }

  /** Resume an existing durable ACP session (`<sessionId>.db`) with fresh MCP server endpoints. */
  async loadSession(params                         , listener                    , timeoutMs        )                               {
    const result = await this.link().request                     ('session/load', params, { timeoutMs })
    const sessionId = typeof result?.sessionId === 'string' && result.sessionId.length > 0
      ? result.sessionId
      : String(params['sessionId'] ?? '')
    this.listeners.set(sessionId, listener)
    return { ...result, sessionId }
  }

  /** Select one configuration option value. */
  async setConfigOption(sessionId        , configId        , value        )                             {
    const result = await this.link().request                                       ('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 60_000 })
    return result?.configOptions ?? []
  }

  /** Send one prompt; resolves when the agent ends the turn. */
  prompt(sessionId        , prompt                    )                           {
    return this.link().request                 ('session/prompt', { sessionId, prompt })
  }

  /** Request cancellation of the running turn. */
  cancel(sessionId        )       {
    this.peer?.notify('session/cancel', { sessionId })
  }

  /** Close one session and detach its listener. */
  async closeSession(sessionId        )                {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.link().request('session/close', { sessionId }, { timeoutMs: 15_000 })
    } catch (_closeFailure) {
      // A session that cannot close cleanly is released with its worker on process exit.
    }
  }

  /** Arbitrary request on the link (diagnostics and discovery). */
  request   (method        , params         , timeoutMs        )             {
    return this.link().request   (method, params, { timeoutMs })
  }

          link()              {
    if (this.peer === undefined || this.peer.isClosed || this.exitError !== undefined) {
      throw new Error(`ACP link unavailable${this.exitError ? `: ${this.exitError.message}` : ''}`)
    }
    return this.peer
  }

          fail(error       )       {
    if (this.exitError !== undefined) return
    this.exitError = error
    for (const listener of this.exitListeners) listener(error)
  }

          onNotification(method        , params         )       {
    if (method !== 'session/update') return
    const record = params                                                     
    if (record.sessionId === undefined || record.update === undefined) return
    this.listeners.get(record.sessionId)?.onUpdate(record.update)
  }

          onRequest(method        , params         )          {
    if (method === 'session/request_permission') {
      const request = params                        
      const outcome = this.listeners.get(request.sessionId)?.onPermission?.(request)
      return { outcome: outcome ?? { outcome: 'cancelled' } }
    }
    this.options.log?.(`acp: refused agent request ${method}`)
    throw new JsonRpcRemoteError(method, { code: -32601, message: `${method} is not supported by Pi` })
  }
}


//# sourceURL=../src/acp-process.ts