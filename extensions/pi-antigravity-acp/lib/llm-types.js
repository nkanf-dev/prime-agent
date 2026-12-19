/**
 * Local LLM request, stream, usage, and error types so the Antigravity ACP
 * runtime stays completely self-contained with only Pi peer dependencies.
 * @module pi-antigravity-acp/llm-types
 */

/** Branded identifier of one tool call issued by the model. */
                                                                    

/**
 * Brand a raw string as a {@link ToolCallId}.
 * @param id - raw tool call id.
 * @returns the branded id.
 */
export function ToolCallId(id        )             {
  return id              
}

/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
           code        
           providerRetryAfterMs         
                    cause          

  constructor(
    message        ,
    code        ,
    options                                                     ,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    if (options?.cause !== undefined) this.cause = options.cause
    if (options?.providerRetryAfterMs !== undefined) {
      this.providerRetryAfterMs = options.providerRetryAfterMs
    }
  }

  /** Structured failure metadata mirroring DSH's `LlmError.failure` surface for callers and tests. */
  get failure()                                                                   {
    return this.providerRetryAfterMs !== undefined
      ? { message: this.message, code: this.code, providerRetryAfterMs: this.providerRetryAfterMs }
      : { message: this.message, code: this.code }
  }
}

/** Image reference metadata carried by an image content block. */
                                     
                      
               
                
                   
 

/** Canonical content block inside a request or streamed response. */
                          
                                  
                                                           
                                                                                                 
                                                                                                            
                                                          
                                               
                                              

/** Message provenance metadata used to identify the provider's own turns. */
                                
               
                   
                
                 
                
                    
                        
 

/** Canonical request message handed to {@link AntigravityRuntime.stream}. */
                            
                                                                                    
                                                                                  
                                                                                                                                                   
                                                                                                                         
                                                                                       

/** Tool schema passed to the ACP bridge. */
                             
              
                     
                                     
                        
 

/** Request options handed to {@link AntigravityRuntime.stream}. */
                                  
                  
               
                 
                                     
                               
                          
                    
                  
              
                      
 

/** Disjoint per-step token usage counters. */
                             
                     
                      
                          
                           
                          
                     
 

/** Terminal reason reported on a `finish` stream chunk. */
                                
                    
                          
                          
                                                                   
                                                                 

/** Streaming chunk yielded by {@link AntigravityRuntime.stream}. */
                         
                                                                                         
                                                       
                                                            
                                                                                                
                                                             
                                        
                                                  


//# sourceURL=../src/llm-types.ts