/**
 * Local LLM request, stream, usage, and error types so the Antigravity ACP
 * runtime stays completely self-contained with only Pi peer dependencies.
 * @module pi-antigravity-acp/llm-types
 */

/** Branded identifier of one tool call issued by the model. */
export type ToolCallId = string & { readonly __brand: 'ToolCallId' }

/**
 * Brand a raw string as a {@link ToolCallId}.
 * @param id - raw tool call id.
 * @returns the branded id.
 */
export function ToolCallId(id: string): ToolCallId {
  return id as ToolCallId
}

/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
  readonly code: string
  readonly providerRetryAfterMs?: number
  override readonly cause?: unknown

  constructor(
    message: string,
    code: string,
    options?: { cause?: unknown; providerRetryAfterMs?: number },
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
  get failure(): { message: string; code: string; providerRetryAfterMs?: number } {
    return this.providerRetryAfterMs !== undefined
      ? { message: this.message, code: this.code, providerRetryAfterMs: this.providerRetryAfterMs }
      : { message: this.message, code: this.code }
  }
}

/** Image reference metadata carried by an image content block. */
export interface ImageAttachmentRef {
  attachmentId: string
  width: number
  height: number
  mimeType?: string
}

/** Canonical content block inside a request or streamed response. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string; thoughtSignature?: string }
  | { type: 'image'; attachment: ImageAttachmentRef; data?: string; mimeType?: string; offloaded?: boolean }
  | { type: 'file'; attachment: { attachmentId: string } }
  | { type: 'tool-addition'; toolName: string }
  | { type: 'tool-removal'; toolName: string }

/** Message provenance metadata used to identify the provider's own turns. */
export interface MessageSource {
  kind?: string
  provider?: string
  model?: string
  callId?: string
  form?: unknown
  sections?: unknown
  [key: string]: unknown
}

/** Canonical request message handed to {@link AntigravityRuntime.stream}. */
export type RequestMessage =
  | { id?: string; role: 'system'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'user'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'assistant'; content: ContentBlock[]; source: { kind: string; provider: string; model?: string; [key: string]: unknown } }
  | { id?: string; role: 'tool'; toolCallId: string; content: ContentBlock[]; isError?: boolean; source?: MessageSource }
  | { id?: string; role: 'developer'; content: ContentBlock[]; source?: MessageSource }

/** Tool schema passed to the ACP bridge. */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
  deferLoading?: boolean
}

/** Request options handed to {@link AntigravityRuntime.stream}. */
export interface GenerateOptions {
  provider: string
  model: string
  system?: string
  messages: readonly RequestMessage[]
  tools?: readonly ToolSchema[]
  reasoningEffort?: string
  sessionId?: string
  purpose?: string
  cwd?: string
  signal?: AbortSignal
}

/** Disjoint per-step token usage counters. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens: number
}

/** Terminal reason reported on a `finish` stream chunk. */
export type StreamFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure: { message: string; code: string } }
  | { kind: 'error'; failure: { message: string; code: string } }

/** Streaming chunk yielded by {@link AntigravityRuntime.stream}. */
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: StreamFinishReason }
