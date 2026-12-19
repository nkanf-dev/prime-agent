/**
 * Pi v1.7.0 Coding Agent Extension Adapter for Antigravity ACP.
 *
 * Bridges Pi's `TranscriptContext` and `AssistantMessageEventStream` protocol
 * onto {@link AntigravityRuntime}, including in-stream automatic retry for
 * `DEGRADED_ROUTE` and transient failures before any visible block is emitted,
 * `/agy` interactive/subcommand management, footer status updates, and clean
 * `session_shutdown` process teardown.
 * @module pi-antigravity-acp/pi-bridge
 */

import {
  calculateCost,
  createAssistantMessageEventStream,
  parseStreamingJson,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from '@earendil-works/pi-ai'
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  getSystemMessageText,
  parseToolCallArguments,
  renderSystemMessageUpdate,
} from './pi18-compat.js'
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ProviderChatModelConfig,
  ProviderConfig,
} from '@earendil-works/pi-coding-agent'
import {
  accountProfileOf,
  buildLayouts,
  envWithProxy,
  loginCommand,
  proxyUrlFromEnv,
} from './accounts.ts'
import {
  asDegradeAction,
  asEffort,
  asEngineMode,
  asQuotaSource,
  asQuotaSwitchThreshold,
  DEGRADE_ACTIONS,
  EFFORTS,
  ENGINE_MODES,
  importFromDshConfig,
  QUOTA_SOURCES,
  saveConfigFile,
  type AccountProfile,
  type Config,
  type DegradeAction,
  type Effort,
  type QuotaSource,
} from './config.ts'
import type { ContentBlock, GenerateOptions, RequestMessage, ToolSchema } from './llm-types.ts'
import { CONFIG_VERSION } from './migrate.ts'
import { resolveAgyBinary } from './preflight.ts'
import {
  isBucketActive,
  isShortBucket,
  isWeeklyBucket,
  QUOTA_EXHAUSTED_FRACTION,
  resolveModelQuota,
  type QuotaSnapshot,
} from './quota.ts'
import { AntigravityRuntime, type RuntimeStatus } from './runtime.ts'
import { digest } from './util.ts'

/** Custom API identifier declared on Antigravity ACP models in Pi. */
export const ANTIGRAVITY_PI_API = 'antigravity-acp'
/** Placeholder baseUrl required by Pi's provider validator; ACP talks over local stdio. */
export const ANTIGRAVITY_PI_BASE_URL = 'https://antigravity.google'
/** Non-empty placeholder key so Pi treats Antigravity as configured without `/login`. */
export const ANTIGRAVITY_PI_PLACEHOLDER_KEY = 'antigravity-acp-local'
/** Maximum automatic retries inside `streamSimple` before surfacing a pre-visible error. */
export const MAX_STREAM_RETRIES = 4
/** Failure codes automatically retried inside `streamSimple` before any visible block is emitted. */
export const RETRYABLE_STREAM_CODES: ReadonlySet<string> = new Set([
  'DEGRADED_ROUTE',
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

const BASE_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 15_000
const JITTER_RATIO = 0.15

/** Map Pi thinking levels to Antigravity ACP efforts (`undefined` preserves runtime default). */
export function mapPiReasoningToEffort(reasoning: string | undefined): Effort | undefined {
  if (reasoning === undefined) return undefined
  switch (reasoning) {
    case 'off':
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
      return 'xhigh'
    case 'max':
      return 'max'
    default:
      return asEffort(reasoning)
  }
}

/** Build Pi `ProviderChatModelConfig[]` from the live {@link AntigravityRuntime} catalog. */
export function buildPiModels(runtime: AntigravityRuntime): ProviderChatModelConfig[] {
  return runtime.catalog.list().map((entry) => {
    const efforts = runtime.catalog.effortsFor(entry.id)
    const hasSelector = efforts.length > 0
    return {
      type: 'chat',
      id: entry.id,
      name: runtime.modelDisplayName(entry.id, entry.name),
      api: ANTIGRAVITY_PI_API,
      baseUrl: ANTIGRAVITY_PI_BASE_URL,
      reasoning: hasSelector,
      ...(hasSelector ? {
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: efforts.includes('low') ? 'low' : null,
          medium: efforts.includes('medium') ? 'medium' : null,
          high: efforts.includes('high') ? 'high' : null,
          ...(efforts.includes('xhigh') ? { xhigh: 'xhigh' } : {}),
          ...(efforts.includes('max') ? { max: 'max' } : {}),
        },
      } : {}),
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: runtime.contextWindowFor(entry.id),
      maxTokens: 65_536,
    }
  })
}

function convertPiUserContent(
  content: UserMessage['content'],
  msgIndex: number,
): ContentBlock[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : []
  }
  const blocks: ContentBlock[] = []
  let imgCount = 0
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'image') {
      const idx = ++imgCount
      blocks.push({
        type: 'image',
        attachment: { attachmentId: `pi_uimg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
        data: item.data,
        mimeType: item.mimeType,
      })
    }
  }
  return blocks
}

function convertPiAssistantContent(content: AssistantMessage['content']): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'thinking') {
      if (item.thinking.length > 0 || item.thinkingSignature !== undefined) {
        blocks.push({
          type: 'reasoning',
          text: item.thinking,
          ...(item.thinkingSignature !== undefined ? { signature: item.thinkingSignature } : {}),
        })
      }
    } else if (item.type === 'toolCall') {
      blocks.push({
        type: 'tool-call',
        id: item.id,
        name: item.name,
        arguments: JSON.stringify(item.arguments ?? {}),
        ...(item.thoughtSignature !== undefined ? { thoughtSignature: item.thoughtSignature } : {}),
      })
    }
  }
  return blocks
}

function convertPiToolResultContent(
  content: ToolResultMessage['content'],
  msgIndex: number,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  let imgCount = 0
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'image') {
      const idx = ++imgCount
      blocks.push({
        type: 'image',
        attachment: { attachmentId: `pi_timg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
        data: item.data,
        mimeType: item.mimeType,
      })
    }
  }
  return blocks
}

function convertPiTool(tool: Tool): ToolSchema {
  return {
    name: tool.name,
    description: tool.description,
    parameters: (tool.parameters ?? {}) as Record<string, unknown>,
  }
}

/**
 * Convert a Pi `TranscriptContext` (or raw `Context`) into canonical {@link GenerateOptions}.
 * Synthesizes deterministic prefix-stable message ids so ACP session reuse and
 * parked tool-call resumption work across Pi turns.
 */
export function convertPiContextToGenerateOptions(
  model: Pick<Model<Api>, 'id' | 'provider'>,
  context: TranscriptContext | Context,
  options?: SimpleStreamOptions & { fallbackSessionId?: string; cwd?: string },
): GenerateOptions {
  const rawContext = context as { systemPrompt?: string; tools?: readonly Tool[] }
  const messages = context.messages
  const firstIsSystem = messages[0]?.role === 'system'
  const currentSystem = getCurrentSystemPrompt(messages)
  const baseSystem = firstIsSystem
    ? getSystemMessageText(messages[0] as SystemMessage)
    : (rawContext.systemPrompt ?? '')
  const system = baseSystem.length > 0
    ? baseSystem
    : (!firstIsSystem && currentSystem.length > 0 ? currentSystem : '')

  const resolvedTools = getCurrentTools(messages)
  const effectiveTools = resolvedTools.length > 0 ? resolvedTools : (rawContext.tools ?? [])

  const startIdx = firstIsSystem ? 1 : 0
  const converted: RequestMessage[] = []
  for (let i = startIdx; i < messages.length; i++) {
    const msg = messages[i] as Message
    if (msg.role === 'system') {
      const updateText = renderSystemMessageUpdate(msg)
      if (updateText.trim().length > 0) {
        converted.push({
          id: digest({ role: 'system', index: i, timestamp: msg.timestamp, text: updateText }),
          role: 'system',
          content: [{ type: 'text', text: updateText }],
          source: { kind: 'system-update' },
        })
      }
      continue
    }
    if (msg.role === 'user') {
      const content = convertPiUserContent(msg.content, i)
      converted.push({
        id: digest({ role: 'user', index: i, timestamp: msg.timestamp, content }),
        role: 'user',
        content,
        source: { kind: 'user' },
      })
      continue
    }
    if (msg.role === 'assistant') {
      const content = convertPiAssistantContent(msg.content)
      converted.push({
        id: digest({ role: 'assistant', index: i, timestamp: msg.timestamp, content }),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: msg.provider || model.provider, model: msg.model },
      })
      continue
    }
    if (msg.role === 'toolResult') {
      const content = convertPiToolResultContent(msg.content, i)
      converted.push({
        id: digest({ role: 'tool', index: i, timestamp: msg.timestamp, toolCallId: msg.toolCallId, isError: msg.isError, content }),
        role: 'tool',
        toolCallId: msg.toolCallId,
        content,
        isError: msg.isError,
        source: { kind: 'tool', callId: msg.toolCallId },
      })
    }
  }

  const effort = mapPiReasoningToEffort(options?.reasoning)
  const sessionId = options?.sessionId ?? options?.fallbackSessionId

  return {
    provider: model.provider,
    model: model.id,
    ...(system.length > 0 ? { system } : {}),
    messages: converted,
    ...(effectiveTools.length > 0 ? { tools: effectiveTools.map(convertPiTool) } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
    ...(options?.cwd !== undefined && options.cwd.length > 0 ? { cwd: options.cwd } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  }
}

/** Abort-aware sleep helper used between automatic in-stream retries. */
export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return false
  if (ms <= 0) return true
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Compute jittered backoff delay in milliseconds for a retryable stream error,
 * or `-1` when the upstream retry-after exceeds the retry window.
 */
export function computeRetryDelayMs(error: unknown, attempt: number, random: () => number = Math.random): number {
  const errObj = error as { providerRetryAfterMs?: unknown; failure?: { providerRetryAfterMs?: unknown }; code?: unknown } | null
  const retryAfter = errObj?.providerRetryAfterMs ?? errObj?.failure?.providerRetryAfterMs
  const code = errObj?.code
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    if (retryAfter > MAX_BACKOFF_MS) return -1
    const jitter = retryAfter * JITTER_RATIO * (random() * 2 - 1)
    const minFloor = code === 'DEGRADED_ROUTE' ? 250 : Math.min(BASE_BACKOFF_MS, retryAfter)
    return Math.max(minFloor, Math.min(MAX_BACKOFF_MS, Math.round(retryAfter + jitter)))
  }
  const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** attempt))
  const jitter = base * JITTER_RATIO * (random() * 2 - 1)
  return Math.max(BASE_BACKOFF_MS, Math.min(MAX_BACKOFF_MS, Math.round(base + jitter)))
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** Options for {@link createPiStreamSimple}. */
export interface PiStreamBridgeOptions {
  runtime: AntigravityRuntime
  getSessionId?: () => string | undefined
  getCwd?: () => string | undefined
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>
  maxRetries?: number
  random?: () => number
}

/**
 * Build a `streamSimple` handler driving {@link AntigravityRuntime.stream} and
 * enforcing strict Pi `AssistantMessageEventStream` semantics plus automatic
 * pre-visible-output retry on `DEGRADED_ROUTE` and transient failures.
 */
export function createPiStreamSimple(
  bridgeOptions: PiStreamBridgeOptions,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  const { runtime } = bridgeOptions
  const sleepFn = bridgeOptions.sleep ?? sleepWithAbort
  const maxRetries = bridgeOptions.maxRetries ?? MAX_STREAM_RETRIES
  const randomFn = bridgeOptions.random ?? Math.random

  return (model, context, options) => {
    const stream = createAssistantMessageEventStream()

    void (async () => {
      const output: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'pending',
        timestamp: Date.now(),
      }

      let started = false
      let emittedVisible = false
      let openBlock: { contentIndex: number; type: 'text' | 'thinking' | 'toolCall' } | undefined

      const ensureStarted = (): void => {
        if (started) return
        started = true
        stream.push({ type: 'start', partial: output })
      }

      const closeOpenBlock = (): void => {
        if (openBlock === undefined) return
        const { contentIndex, type } = openBlock
        openBlock = undefined
        const block = output.content[contentIndex]
        if (block === undefined) return
        if (type === 'thinking' && block.type === 'thinking') {
          stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial: output })
        } else if (type === 'text' && block.type === 'text') {
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output })
        } else if (type === 'toolCall' && block.type === 'toolCall') {
          stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: output })
        }
      }

      const failStream = (reason: 'aborted' | 'error', message: string): void => {
        closeOpenBlock()
        output.stopReason = reason
        output.errorMessage = message
        stream.push({ type: 'error', reason, error: output })
        stream.end()
      }

      try {
        if (options?.signal?.aborted === true) {
          failStream('aborted', 'Request aborted')
          return
        }

        let reqOptions = convertPiContextToGenerateOptions(model, context, {
          ...options,
          ...(bridgeOptions.getSessionId?.() !== undefined ? { fallbackSessionId: bridgeOptions.getSessionId() } : {}),
          ...(bridgeOptions.getCwd?.() !== undefined ? { cwd: bridgeOptions.getCwd() } : {}),
        })

        if (options?.onPayload !== undefined) {
          const replaced = await options.onPayload(reqOptions, model)
          if (replaced !== undefined && replaced !== null && typeof replaced === 'object') {
            reqOptions = replaced as GenerateOptions
          }
        }

        let attempt = 0
        for (;;) {
          let pendingTerminal:
            | { kind: 'done'; reason: 'stop' | 'toolUse' | 'length' }
            | { kind: 'fail'; reason: 'aborted' | 'error'; message: string }
            | { kind: 'retry'; errCode: string }
            | undefined
          try {
            for await (const chunk of runtime.stream(reqOptions)) {
              if (options?.onProviderStreamEvent !== undefined) {
                await options.onProviderStreamEvent(chunk, model)
              }
              switch (chunk.type) {
                case 'block-start': {
                  ensureStarted()
                  closeOpenBlock()
                  const contentIndex = output.content.length
                  if (chunk.blockType === 'reasoning') {
                    output.content.push({ type: 'thinking', thinking: '' })
                    openBlock = { contentIndex, type: 'thinking' }
                    stream.push({ type: 'thinking_start', contentIndex, partial: output })
                  } else if (chunk.blockType === 'text') {
                    emittedVisible = true
                    output.content.push({ type: 'text', text: '' })
                    openBlock = { contentIndex, type: 'text' }
                    stream.push({ type: 'text_start', contentIndex, partial: output })
                  } else if (chunk.blockType === 'tool-call') {
                    emittedVisible = true
                    output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                    openBlock = { contentIndex, type: 'toolCall' }
                    stream.push({ type: 'toolcall_start', contentIndex, partial: output })
                  }
                  break
                }
                case 'reasoning-delta': {
                  if (openBlock?.type !== 'thinking') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'thinking', thinking: '' })
                    openBlock = { contentIndex, type: 'thinking' }
                    stream.push({ type: 'thinking_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex] as ThinkingContent
                  block.thinking += chunk.text
                  stream.push({
                    type: 'thinking_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.text,
                    partial: output,
                  })
                  break
                }
                case 'text-delta': {
                  emittedVisible = true
                  if (openBlock?.type !== 'text') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'text', text: '' })
                    openBlock = { contentIndex, type: 'text' }
                    stream.push({ type: 'text_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex] as TextContent
                  block.text += chunk.text
                  stream.push({
                    type: 'text_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.text,
                    partial: output,
                  })
                  break
                }
                case 'tool-call-delta': {
                  emittedVisible = true
                  if (openBlock?.type !== 'toolCall') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                    openBlock = { contentIndex, type: 'toolCall' }
                    stream.push({ type: 'toolcall_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex] as ToolCall
                  block.id = chunk.id
                  block.name = chunk.name
                  block.arguments = parseStreamingJson(chunk.argumentsDelta)
                  stream.push({
                    type: 'toolcall_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.argumentsDelta,
                    partial: output,
                  })
                  break
                }
                case 'block-end': {
                  if (openBlock === undefined) break
                  const { contentIndex, type } = openBlock
                  openBlock = undefined
                  const target = output.content[contentIndex]
                  if (type === 'thinking' && target?.type === 'thinking' && chunk.block.type === 'reasoning') {
                    target.thinking = chunk.block.text
                    if (chunk.block.signature !== undefined) target.thinkingSignature = chunk.block.signature
                    stream.push({ type: 'thinking_end', contentIndex, content: target.thinking, partial: output })
                  } else if (type === 'text' && target?.type === 'text' && chunk.block.type === 'text') {
                    emittedVisible = true
                    target.text = chunk.block.text
                    stream.push({ type: 'text_end', contentIndex, content: target.text, partial: output })
                  } else if (type === 'toolCall' && target?.type === 'toolCall' && chunk.block.type === 'tool-call') {
                    emittedVisible = true
                    target.id = chunk.block.id
                    target.name = chunk.block.name
                    if (chunk.block.thoughtSignature !== undefined) target.thoughtSignature = chunk.block.thoughtSignature
                    Object.assign(target, parseToolCallArguments(chunk.block.arguments))
                    stream.push({ type: 'toolcall_end', contentIndex, toolCall: target, partial: output })
                  }
                  break
                }
                case 'usage': {
                  output.usage.input = chunk.usage.inputTokens
                  output.usage.output = chunk.usage.outputTokens
                  output.usage.cacheRead = chunk.usage.cacheReadTokens ?? 0
                  output.usage.cacheWrite = chunk.usage.cacheWriteTokens ?? 0
                  if (chunk.usage.reasoningTokens !== undefined) {
                    output.usage.reasoning = chunk.usage.reasoningTokens
                  }
                  output.usage.totalTokens = chunk.usage.totalTokens
                  calculateCost(model, output.usage)
                  break
                }
                case 'finish': {
                  closeOpenBlock()
                  switch (chunk.reason.kind) {
                    case 'stop':
                      pendingTerminal = { kind: 'done', reason: 'stop' }
                      break
                    case 'tool-calls':
                      pendingTerminal = { kind: 'done', reason: 'toolUse' }
                      break
                    case 'max-tokens':
                      pendingTerminal = { kind: 'done', reason: 'length' }
                      break
                    case 'aborted':
                      pendingTerminal = { kind: 'fail', reason: 'aborted', message: chunk.reason.failure.message || 'Request aborted' }
                      break
                    case 'error': {
                      const errCode = chunk.reason.failure.code
                      if (
                        !emittedVisible
                        && attempt < maxRetries
                        && RETRYABLE_STREAM_CODES.has(errCode)
                        && options?.signal?.aborted !== true
                      ) {
                        pendingTerminal = { kind: 'retry', errCode }
                      } else {
                        pendingTerminal = { kind: 'fail', reason: 'error', message: chunk.reason.failure.message || 'Provider stream error' }
                      }
                      break
                    }
                  }
                  break
                }
              }
            }

            if (pendingTerminal?.kind === 'retry') {
              const delayMs = computeRetryDelayMs({ code: pendingTerminal.errCode }, attempt, randomFn)
              if (delayMs >= 0) {
                attempt += 1
                const ok = await sleepFn(delayMs, options?.signal)
                if (!ok) {
                  failStream('aborted', 'Request aborted')
                  return
                }
                continue
              }
              failStream('error', `Provider stream error (${pendingTerminal.errCode})`)
              return
            }
            if (pendingTerminal?.kind === 'done') {
              ensureStarted()
              output.stopReason = pendingTerminal.reason
              stream.push({ type: 'done', reason: pendingTerminal.reason, message: output })
              stream.end()
              return
            }
            if (pendingTerminal?.kind === 'fail') {
              failStream(pendingTerminal.reason, pendingTerminal.message)
              return
            }
            if (options?.signal?.aborted === true) {
              failStream('aborted', 'Request aborted')
              return
            }
            throw new Error('Antigravity stream ended without a finish event')
          } catch (error) {
            if (options?.signal?.aborted === true || errorCodeOf(error) === 'ABORTED') {
              failStream('aborted', error instanceof Error ? error.message : 'Request aborted')
              return
            }
            const code = errorCodeOf(error)
            const canRetry = !emittedVisible
              && attempt < maxRetries
              && code !== undefined
              && RETRYABLE_STREAM_CODES.has(code)
            if (canRetry) {
              const delayMs = computeRetryDelayMs(error, attempt, randomFn)
              if (delayMs >= 0) {
                closeOpenBlock()
                attempt += 1
                const ok = await sleepFn(delayMs, options?.signal)
                if (!ok) {
                  failStream('aborted', 'Request aborted')
                  return
                }
                continue
              }
            }
            const message = error instanceof Error ? error.message : String(error)
            failStream('error', message)
            return
          }
        }
      } catch (outerError) {
        if (options?.signal?.aborted === true) {
          failStream('aborted', 'Request aborted')
        } else {
          failStream('error', outerError instanceof Error ? outerError.message : String(outerError))
        }
      }
    })()

    return stream
  }
}

/** Inline image resolver supporting base64 Pi `ImageContent` blocks. */
export async function resolveInlineImage(block: Extract<ContentBlock, { type: 'image' }>): Promise<{ data: string; mimeType: string } | undefined> {
  if (typeof block.data === 'string' && block.data.length > 0 && typeof block.mimeType === 'string' && block.mimeType.length > 0) {
    return { data: block.data, mimeType: block.mimeType }
  }
  return undefined
}

/** Mutable config container shared between `/agy` commands and runtime registration. */
export interface ConfigState {
  config: Config
  configPath: string
}

/** Parse `/agy degrade` aliases (`off|warn|truncation|strict` and canonical `observe|truncation|legacy`). */
export function parseDegradeLevel(raw: string): DegradeAction | undefined {
  const lower = raw.trim().toLowerCase()
  if (lower === 'off' || lower === 'warn' || lower === 'observe') return 'observe'
  if (lower === 'truncation') return 'truncation'
  if (lower === 'strict' || lower === 'legacy') return 'legacy'
  return asDegradeAction(lower)
}

/** Parse context-window shorthand (`0`, `256k`, `512k`, `1m`, or exact integer tokens). */
export function parseContextTokens(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === 'auto') return 0
  const kMatch = /^(\d+)k$/.exec(trimmed)
  if (kMatch !== null) {
    const val = Number(kMatch[1]) * 1024
    return val <= 1_048_576 ? val : undefined
  }
  const mMatch = /^(\d+)m$/.exec(trimmed)
  if (mMatch !== null) {
    const val = Number(mMatch[1]) * 1_048_576
    return val <= 1_048_576 ? val : undefined
  }
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number(trimmed)
  return Number.isInteger(num) && num >= 0 && num <= 1_048_576 ? num : undefined
}

/** Parse `/agy cloak` boolean aliases (`on|true|1|yes` and `off|false|0|no`). */
export function parseCloakToggle(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase()
  if (lower === 'on' || lower === 'true' || lower === '1' || lower === 'yes') return true
  if (lower === 'off' || lower === 'false' || lower === '0' || lower === 'no') return false
  return undefined
}

/** Parse `/agy quota-rotate` percentage (`0..50`, `5%`, or `off`/`exhausted` -> `0`). */
export function parseQuotaSwitchThreshold(raw: string): number | undefined {
  const lower = raw.trim().toLowerCase()
  if (lower === 'off' || lower === 'exhausted' || lower === 'exhausted-only' || lower === 'none') return 0
  const stripped = lower.endsWith('%') ? lower.slice(0, -1).trim() : lower
  if (!/^\d+$/.test(stripped)) return undefined
  return asQuotaSwitchThreshold(Number(stripped))
}

function formatFooterStatus(runtime: AntigravityRuntime, modelId?: string): string {
  const mode = runtime.engineMode()
  const effort = runtime.defaultEffort()
  const accounts = runtime.accounts().filter(a => a.enabled)
  const acctText = accounts.length > 1 ? ` · ${accounts.length} accts` : ''
  let quotaText = ''
  if (modelId !== undefined && modelId.length > 0) {
    const activeId = runtime.status().lastAccount ?? accounts[0]?.id
    const cached = activeId !== undefined ? runtime.quota.peekFor(activeId) : undefined
    if (cached?.status === 'ok' && cached.groups.length > 0) {
      const focus = resolveModelQuota(cached, modelId)
      if (focus.entitled && focus.group !== undefined) {
        const now = Date.now()
        const primary = focus.group.buckets.find(isWeeklyBucket) ?? focus.group.buckets[0]
        const short = focus.group.buckets.find(b => isShortBucket(b) && isBucketActive(b, now))
        const pillBucket = short !== undefined && (
          short.remainingFraction <= QUOTA_EXHAUSTED_FRACTION
          || (short.remainingFraction < 0.15 && (primary === undefined || short.remainingFraction < primary.remainingFraction))
        )
          ? short
          : primary
        if (pillBucket !== undefined) {
          const prefix = isWeeklyBucket(pillBucket) ? 'wk' : (isShortBucket(pillBucket) ? '5h' : (pillBucket.window || 'q'))
          quotaText = ` · ${prefix} ${Math.round(Math.max(0, Math.min(1, pillBucket.remainingFraction)) * 100)}%`
        }
      }
    }
  }
  return `agy: ${mode} · ${effort}${acctText}${quotaText}`
}

function formatStatusReport(status: RuntimeStatus): string {
  const rotateLabel = status.quotaSwitchThreshold > 0 ? `≤${status.quotaSwitchThreshold}%` : 'exhausted-only'
  const lines = [
    `Provider: ${status.displayName} (state: ${status.state})`,
    `Mode: ${status.engineMode} | Cloak: ${status.promptCloak ? 'on' : 'off'} | Quota: ${status.quotaSource} | Default effort: ${status.defaultEffort} | Context: ${status.contextWindow.toLocaleString()} (${status.configuredContextWindow === 0 ? 'auto' : 'fixed'}) | Degrade: ${status.degradeAction} | Rotate: ${rotateLabel}`,
    `CLI: ${status.binary ?? 'not yet resolved'}${status.version ? ` (${status.version})` : ''}`,
    `Unlock: ${status.unlock ? `${status.unlock.status} (${status.unlock.detail})` : 'pending first run'}`,
    `Models (${status.models.length}): ${status.models.map(m => m.id).join(', ')}`,
    `Live ACP sessions: ${status.liveSessions} | Active turns: ${status.activeTurns}`,
    `Accounts (${status.accounts.length}):`,
  ]
  for (const acct of status.accounts) {
    const flags = [
      acct.system ? 'system' : 'sandbox',
      acct.enabled ? 'enabled' : 'disabled',
      `p${acct.priority}/w${acct.weight}`,
      acct.state,
    ]
    if (acct.subscriptionTier) flags.push(acct.subscriptionTier)
    if (acct.proxyUrl) flags.push(`proxy=${acct.proxyUrl}`)
    if (acct.cooldowns.length > 0) flags.push(`cooldown=${acct.cooldowns.map(c => c.family).join(',')}`)
    if (acct.verificationRequired) flags.push('VERIFY_REQUIRED')
    lines.push(`  - ${acct.id}${acct.email ? ` <${acct.email}>` : ''}${acct.label && acct.label !== acct.id ? ` (${acct.label})` : ''}: ${flags.join(' | ')}`)
  }
  if (status.error) lines.push(`Last error: ${status.error}`)
  return lines.join('\n')
}

function formatQuotaReport(snapshot: QuotaSnapshot): string {
  const headerParts = [
    `Quota${snapshot.accountId ? ` [${snapshot.accountId}]` : ''}`,
    snapshot.subscriptionName ?? snapshot.subscriptionTier ?? '',
    snapshot.model ? `model=${snapshot.model}` : '',
  ].filter(Boolean)
  const lines = [headerParts.join(' | ')]
  if (snapshot.status === 'error') {
    lines.push(`Error: ${snapshot.error ?? 'unknown quota error'}`)
    if (snapshot.verificationRequired && snapshot.verificationUrl) {
      lines.push(`Verify URL: ${snapshot.verificationUrl}`)
    }
    return lines.join('\n')
  }
  if (snapshot.focus && !snapshot.focus.entitled) {
    lines.push(`Model ${snapshot.focus.model} is not entitled on this account (${snapshot.focus.reason ?? 'unavailable'}).`)
  }
  for (const group of snapshot.groups) {
    lines.push(`- ${group.name}${group.description ? ` (${group.description})` : ''}:`)
    for (const bucket of group.buckets) {
      const pct = Math.round(bucket.remainingFraction * 100)
      const active = isBucketActive(bucket)
      const tag = bucket.disabled
        ? ' [disabled]'
        : (active && bucket.remainingFraction <= QUOTA_EXHAUSTED_FRACTION
          ? ' [EXHAUSTED]'
          : (active && bucket.remainingFraction < 0.15 ? ' [LOW]' : ''))
      const reset = bucket.resetTime ? ` resets ${bucket.resetTime}` : ''
      lines.push(`  • ${bucket.name || bucket.id} (${bucket.window}): ${pct}%${tag}${reset}`)
    }
  }
  if (snapshot.groups.length === 0) lines.push('  (no quota buckets reported)')
  return lines.join('\n')
}

function splitTokens(raw: string): string[] {
  return raw.trim().split(/\s+/).filter(Boolean)
}

/**
 * Wire the Antigravity ACP provider, `/agy` command, footer status, and
 * `session_shutdown` cleanup into Pi's {@link ExtensionAPI}.
 */
export function registerAntigravityExtension(
  pi: ExtensionAPI,
  runtime: AntigravityRuntime,
  configState: ConfigState,
  options: {
    onRefreshProvider?: () => void
    getFallbackSessionId?: () => string | undefined
    getFallbackCwd?: () => string | undefined
    onSessionChange?: (info: { sessionId: string | undefined; cwd: string | undefined }) => void
    onShutdown?: (info: { sessionId: string | undefined }) => Promise<void>
  } = {},
): {
  refreshProvider: () => void
  handleCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>
  isSubagentSession: (sessionId: string) => boolean
} {
  const providerId = configState.config.provider
  let activeSessionId: string | undefined
  let activeCwd: string | undefined
  let disposed = false
  const subagentSessionIds = new Set<string>()

  const streamSimple = createPiStreamSimple({
    runtime,
    getSessionId: () => (options.getFallbackSessionId ? options.getFallbackSessionId() : activeSessionId),
    getCwd: () => (options.getFallbackCwd ? options.getFallbackCwd() : activeCwd),
  })

  const buildProviderConfig = (): ProviderConfig => ({
    name: runtime.displayName(),
    baseUrl: ANTIGRAVITY_PI_BASE_URL,
    apiKey: ANTIGRAVITY_PI_PLACEHOLDER_KEY,
    authHeader: false,
    api: ANTIGRAVITY_PI_API,
    models: buildPiModels(runtime),
    refreshModels: async (refreshCtx: RefreshModelsContext) => {
      if (refreshCtx.allowNetwork && !refreshCtx.signal.aborted) {
        await Promise.race([
          runtime.warmup(),
          new Promise<void>((_, reject) => {
            refreshCtx.signal.addEventListener('abort', () => reject(new Error('Model refresh aborted')), { once: true })
          }),
        ]).catch(() => undefined)
      }
      return buildPiModels(runtime)
    },
    streamSimple,
  })

  const refreshProvider = (): void => {
    if (disposed) return
    pi.registerProvider(providerId, buildProviderConfig())
    options.onRefreshProvider?.()
  }

  refreshProvider()

  const syncFooterStatus = (ctx: Pick<ExtensionContext, 'model' | 'ui'>): void => {
    if (ctx.model?.provider === providerId) {
      ctx.ui.setStatus('agy', formatFooterStatus(runtime, ctx.model.id))
    } else {
      ctx.ui.setStatus('agy', undefined)
    }
  }

  const persistNormalizedAccounts = (nextProfiles: AccountProfile[]): AccountProfile[] => {
    const normalized = buildLayouts({
      home: configState.config.home,
      accounts: nextProfiles,
    }).map((layout, index) => accountProfileOf(layout, layout.system ? nextProfiles[index]?.displayName : undefined))
    configState.config = {
      ...configState.config,
      accounts: normalized,
      configVersion: Math.max(CONFIG_VERSION, configState.config.configVersion),
    }
    saveConfigFile(configState.config, configState.configPath)
    runtime.configure({ accounts: normalized })
    refreshProvider()
    return normalized
  }

  const applySettingPatch = (
    patch: Partial<Pick<Config, 'engineMode' | 'promptCloak' | 'quotaSource' | 'quotaSwitchThreshold' | 'defaultEffort' | 'contextWindow' | 'degradeAction'>>,
    ctx: ExtensionContext,
  ): void => {
    configState.config = {
      ...configState.config,
      ...patch,
      configVersion: Math.max(CONFIG_VERSION, configState.config.configVersion),
    }
    saveConfigFile(configState.config, configState.configPath)
    runtime.configure(patch)
    if (patch.contextWindow !== undefined) refreshProvider()
    syncFooterStatus(ctx)
  }

  const currentEditableAccounts = (): AccountProfile[] => {
    return runtime.accounts().map(row => ({
      id: row.id,
      displayName: row.system && row.label === 'This Mac' ? '' : row.label,
      home: row.home,
      enabled: row.enabled,
      env: { ...row.env },
      contextWindow: row.contextWindow,
      ...(row.system ? { system: true } : {}),
      visibleModels: [...row.visibleModels],
      priority: row.priority,
      weight: row.weight,
    }))
  }

  const runAccountsSubcommand = async (tokens: string[], ctx: ExtensionCommandContext): Promise<void> => {
    const sub = (tokens[0] ?? 'list').toLowerCase()
    if (sub === 'list') {
      const rows = runtime.accounts()
      if (rows.length === 0) {
        ctx.ui.notify('No accounts configured. Use `/agy accounts add` or `/agy accounts import-dsh`.', 'info')
        return
      }
      const text = rows.map((r) => {
        const parts = [
          `${r.id}`,
          r.email ? `<${r.email}>` : '(not signed in)',
          r.system ? 'system' : 'sandbox',
          r.enabled ? 'enabled' : 'disabled',
          `p${r.priority}/w${r.weight}`,
          r.proxyUrl ? `proxy=${r.proxyUrl}` : '',
          r.cooldowns.length > 0 ? `cooldown=${r.cooldowns.map(c => c.family).join(',')}` : '',
        ].filter(Boolean)
        return `- ${parts.join(' | ')}`
      }).join('\n')
      ctx.ui.notify(text, 'info')
      return
    }

    if (sub === 'import-dsh') {
      const dshHome = tokens[1]
      const current = currentEditableAccounts()
      const res = importFromDshConfig({ ...(dshHome ? { dshHome } : {}), existing: current })
      if (res.imported.length === 0) {
        ctx.ui.notify(
          res.skipped.length > 0
            ? `No new non-system DSH accounts found (already configured: ${res.skipped.join(', ')}).`
            : 'No non-system DSH accounts found in ~/.dsh/cache/antigravity-acp/accounts or profile configs.',
          'info',
        )
        return
      }
      persistNormalizedAccounts([...current, ...res.imported])
      await runtime.refreshAccountEmails().catch(() => undefined)
      ctx.ui.notify(
        `Imported ${res.imported.length} DSH account(s): ${res.imported.map(a => a.id).join(', ')}${res.skipped.length > 0 ? ` (skipped existing: ${res.skipped.join(', ')})` : ''}`,
        'info',
      )
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'add') {
      let id = tokens[1] ?? ''
      let displayName = tokens.slice(2).join(' ')
      if (ctx.hasUI && id.length === 0) {
        id = (await ctx.ui.input('New account id (leave empty for auto acc-N)', 'acc-work')) ?? ''
      }
      if (ctx.hasUI && displayName.length === 0) {
        displayName = (await ctx.ui.input('Optional display label', '')) ?? ''
      }
      const next = persistNormalizedAccounts([
        ...currentEditableAccounts(),
        {
          id: id.trim(),
          displayName: displayName.trim(),
          home: '',
          enabled: true,
          env: {},
          contextWindow: 0,
          visibleModels: [],
          priority: 1,
          weight: 1,
        },
      ])
      const added = next[next.length - 1]!
      ctx.ui.notify(`Added account "${added.id}".`, 'info')
      if (ctx.hasUI) {
        const doLogin = await ctx.ui.confirm('Sign in now?', `Start Antigravity OAuth login for "${added.id}"?`)
        if (doLogin) {
          await runAccountsSubcommand(['login', added.id], ctx)
        }
      } else {
        try {
          const binary = resolveAgyBinary(configState.config.command)
          const layout = buildLayouts({ home: configState.config.home, accounts: next }).find(l => l.id === added.id)
          if (layout !== undefined) {
            ctx.ui.notify(`Sign in via terminal: ${loginCommand(layout, binary)}`, 'info')
          }
        } catch {
          // Ignore binary lookup error on add without UI.
        }
      }
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'login') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify('Usage: /agy accounts login <id> [code]', 'warning')
        return
      }
      const codeArg = tokens[2]
      if (codeArg) {
        const res = await runtime.completeLogin(targetId, codeArg)
        ctx.ui.notify(
          res.ok
            ? `Account "${targetId}" signed in${res.email ? ` as ${res.email}` : ''}.`
            : `Login failed for "${targetId}": ${res.error ?? 'unknown error'}`,
          res.ok ? 'info' : 'error',
        )
        return
      }
      const ticket = await runtime.beginLogin(targetId)
      ctx.ui.notify(`Open this URL to sign in "${targetId}":\n${ticket.url}\nOr run in terminal: ${ticket.command}`, 'info')
      if (ctx.hasUI) {
        const code = await ctx.ui.input(`Paste authorization code for "${targetId}"`, '')
        if (code && code.trim().length > 0) {
          const res = await runtime.completeLogin(targetId, code)
          ctx.ui.notify(
            res.ok
              ? `Account "${targetId}" signed in${res.email ? ` as ${res.email}` : ''}.`
              : `Login failed for "${targetId}": ${res.error ?? 'unknown error'}`,
            res.ok ? 'info' : 'error',
          )
        } else {
          runtime.cancelLogin(targetId)
          ctx.ui.notify(`Cancelled login for "${targetId}".`, 'info')
        }
      }
      return
    }

    if (sub === 'enable' || sub === 'disable') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify(`Usage: /agy accounts ${sub} <id>`, 'warning')
        return
      }
      const list = currentEditableAccounts()
      const idx = list.findIndex(a => a.id === targetId)
      if (idx < 0) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      if (list[idx]!.system === true && sub === 'disable') {
        ctx.ui.notify(`System account "${targetId}" is always enabled while present; use \`/agy accounts remove ${targetId}\` to remove it.`, 'warning')
        return
      }
      list[idx] = { ...list[idx]!, enabled: sub === 'enable' }
      persistNormalizedAccounts(list)
      ctx.ui.notify(`Account "${targetId}" ${sub}d.`, 'info')
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'remove') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify('Usage: /agy accounts remove <id>', 'warning')
        return
      }
      const list = currentEditableAccounts()
      const existing = list.find(a => a.id === targetId)
      if (!existing) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      if (ctx.hasUI && !tokens.includes('--yes')) {
        const confirmed = await ctx.ui.confirm('Remove account?', `Remove "${targetId}" from Antigravity ACP pool?`)
        if (!confirmed) return
      }
      persistNormalizedAccounts(list.filter(a => a.id !== targetId))
      ctx.ui.notify(`Removed account "${targetId}".`, 'info')
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'priority') {
      const targetId = tokens[1]
      const prioRaw = tokens[2]
      const weightRaw = tokens[3]
      if (!targetId || !prioRaw) {
        ctx.ui.notify('Usage: /agy accounts priority <id> <1..999> [weight 1..100]', 'warning')
        return
      }
      const priority = Number(prioRaw)
      if (!Number.isInteger(priority) || priority < 1 || priority > 999) {
        ctx.ui.notify('Priority must be an integer between 1 and 999.', 'error')
        return
      }
      let weight: number | undefined
      if (weightRaw !== undefined) {
        weight = Number(weightRaw)
        if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
          ctx.ui.notify('Weight must be an integer between 1 and 100.', 'error')
          return
        }
      }
      const list = currentEditableAccounts()
      const idx = list.findIndex(a => a.id === targetId)
      if (idx < 0) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      list[idx] = {
        ...list[idx]!,
        priority,
        ...(weight !== undefined ? { weight } : {}),
      }
      persistNormalizedAccounts(list)
      ctx.ui.notify(`Updated "${targetId}" to priority=${priority}${weight !== undefined ? `, weight=${weight}` : ''}.`, 'info')
      return
    }

    if (sub === 'proxy') {
      const targetId = tokens[1]
      let proxyRaw = tokens[2]
      if (!targetId) {
        ctx.ui.notify('Usage: /agy accounts proxy <id> <url|clear>', 'warning')
        return
      }
      const list = currentEditableAccounts()
      const idx = list.findIndex(a => a.id === targetId)
      if (idx < 0) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      if (proxyRaw === undefined && ctx.hasUI) {
        const currentProxy = proxyUrlFromEnv(list[idx]!.env)
        proxyRaw = (await ctx.ui.input(`Proxy URL for "${targetId}" (empty to clear)`, currentProxy)) ?? undefined
      }
      if (proxyRaw === undefined) {
        ctx.ui.notify(`Current proxy for "${targetId}": ${proxyUrlFromEnv(list[idx]!.env) || '(none)'}`, 'info')
        return
      }
      const normalizedInput = proxyRaw === 'clear' || proxyRaw === 'none' ? '' : proxyRaw
      const nextEnv = envWithProxy(list[idx]!.env, normalizedInput)
      list[idx] = { ...list[idx]!, env: nextEnv }
      persistNormalizedAccounts(list)
      ctx.ui.notify(
        normalizedInput.length === 0
          ? `Cleared proxy for "${targetId}".`
          : `Set proxy for "${targetId}" to ${proxyUrlFromEnv(nextEnv)}.`,
        'info',
      )
      return
    }

    ctx.ui.notify('Unknown accounts subcommand. Use: list, add, login, enable, disable, remove, priority, proxy, import-dsh', 'warning')
  }

  const handleCommand = async (rawArgs: string, ctx: ExtensionCommandContext): Promise<void> => {
    const tokens = splitTokens(rawArgs)
    if (tokens.length === 0) {
      if (!ctx.hasUI) {
        ctx.ui.notify(formatStatusReport(runtime.status()), 'info')
        return
      }
      const choice = await ctx.ui.select('Antigravity ACP (/agy)', [
        'status — Show runtime, binary, models, and accounts',
        'quota — Inspect plan quota & entitlements',
        'quota-source — Switch quota source (cli / cloudcode)',
        'quota-rotate — Set proactive quota rotation threshold (5% / 10% / 20% / off)',
        'mode — Switch engine mode (native / bridge)',
        'cloak — Toggle bridge prompt cloaking (on / off)',
        'effort — Set default reasoning effort (low / medium / high / xhigh / max)',
        'context — Set context window override (auto / 256k / 512k / 1m)',
        'degrade — Set anti-degrade policy (off / truncation / strict)',
        'accounts — Manage multi-account pool & import from DSH',
        'refresh — Refresh account emails, quotas, and model catalog',
        'patch — Verify/apply 1M context unlock patch on agy',
      ])
      if (!choice) return
      const picked = choice.split(' ')[0]!
      return handleCommand(picked, ctx)
    }

    const cmd = tokens[0]!.toLowerCase()
    const rest = tokens.slice(1)

    if (cmd === 'status') {
      ctx.ui.notify(formatStatusReport(runtime.status()), 'info')
      return
    }

    if (cmd === 'quota') {
      const force = rest.includes('--force')
      const accountArg = rest.find(t => !t.startsWith('--'))
      const snap = accountArg !== undefined
        ? await runtime.quotaFor(accountArg, force)
        : (ctx.model?.provider === providerId
            ? await runtime.quotaForModel(ctx.model.id, force, activeSessionId)
            : await runtime.quotaFor(undefined, force))
      ctx.ui.notify(formatQuotaReport(snap), snap.status === 'error' ? 'warning' : 'info')
      return
    }

    if (cmd === 'accounts') {
      if (rest.length === 0 && ctx.hasUI) {
        const action = await ctx.ui.select('Accounts', [
          'list — List configured accounts',
          'add — Add a new sandboxed account',
          'import-dsh — Import non-system accounts from ~/.dsh',
          'enable — Enable an account',
          'disable — Disable an account',
          'remove — Remove an account',
          'priority — Change priority / weight',
          'proxy — Set or clear per-account proxy',
        ])
        if (!action) return
        const sub = action.split(' ')[0]!
        if (sub === 'list' || sub === 'add' || sub === 'import-dsh') {
          await runAccountsSubcommand([sub], ctx)
          return
        }
        const ids = runtime.accounts().map(a => a.id)
        if (ids.length === 0) {
          ctx.ui.notify('No accounts configured.', 'warning')
          return
        }
        const pickedId = await ctx.ui.select(`Select account for ${sub}`, ids)
        if (!pickedId) return
        if (sub === 'priority') {
          const prio = await ctx.ui.input('Priority (1..999, lower = higher priority)', '1')
          if (!prio) return
          const weight = await ctx.ui.input('Weight (1..100)', '1')
          await runAccountsSubcommand(['priority', pickedId, prio, ...(weight ? [weight] : [])], ctx)
          return
        }
        await runAccountsSubcommand([sub, pickedId], ctx)
        return
      }
      await runAccountsSubcommand(rest, ctx)
      return
    }

    if (cmd === 'mode') {
      let target = rest[0] ? asEngineMode(rest[0].toLowerCase()) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify(`Invalid mode "${rest[0]}". Expected: ${ENGINE_MODES.join(', ')}`, 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const picked = await ctx.ui.select(`Engine mode (current: ${runtime.engineMode()})`, ['native', 'bridge'])
        if (!picked) return
        target = asEngineMode(picked)
      }
      if (target === undefined) {
        ctx.ui.notify(`Current engineMode: ${runtime.engineMode()}`, 'info')
        return
      }
      applySettingPatch({ engineMode: target }, ctx)
      ctx.ui.notify(`Antigravity engine mode set to "${target}".`, 'info')
      return
    }

    if (cmd === 'cloak') {
      let target = rest[0] ? parseCloakToggle(rest[0]) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify('Invalid cloak value. Expected: on | off', 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const picked = await ctx.ui.select(`Bridge prompt cloaking (current: ${runtime.promptCloak() ? 'on' : 'off'})`, ['on', 'off'])
        if (!picked) return
        target = parseCloakToggle(picked)
      }
      if (target === undefined) {
        ctx.ui.notify(`Current promptCloak: ${runtime.promptCloak() ? 'on' : 'off'} (active in bridge mode only)`, 'info')
        return
      }
      applySettingPatch({ promptCloak: target }, ctx)
      ctx.ui.notify(`Antigravity bridge prompt cloaking set to "${target ? 'on' : 'off'}".`, 'info')
      return
    }

    if (cmd === 'quota-source') {
      let target: QuotaSource | undefined = rest[0] ? asQuotaSource(rest[0].toLowerCase()) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify(`Invalid quota source "${rest[0]}". Expected: ${QUOTA_SOURCES.join(', ')}`, 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const picked = await ctx.ui.select(`Quota source (current: ${runtime.quotaSource()})`, [...QUOTA_SOURCES])
        if (!picked) return
        target = asQuotaSource(picked)
      }
      if (target === undefined) {
        ctx.ui.notify(`Current quotaSource: ${runtime.quotaSource()}`, 'info')
        return
      }
      applySettingPatch({ quotaSource: target }, ctx)
      ctx.ui.notify(`Antigravity quota source set to "${target}".`, 'info')
      return
    }

    if (cmd === 'quota-rotate' || cmd === 'rotate') {
      let target = rest[0] !== undefined ? parseQuotaSwitchThreshold(rest[0]) : undefined
      if (rest[0] !== undefined && target === undefined) {
        ctx.ui.notify('Invalid quota rotation threshold. Expected: 0..50 (or off | 5% | 10% | 20%)', 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const currentLabel = runtime.quotaSwitchThreshold() > 0 ? `≤ ${runtime.quotaSwitchThreshold()}%` : 'exhausted only'
        const picked = await ctx.ui.select(`Quota rotation threshold (current: ${currentLabel})`, [
          '5 — ≤ 5% auto-switch (default)',
          '10 — ≤ 10% auto-switch',
          '20 — ≤ 20% auto-switch',
          '0 — Exhausted only (0% / quota error)',
        ])
        if (!picked) return
        target = parseQuotaSwitchThreshold(picked.split(' ')[0]!)
      }
      if (target === undefined) {
        const pct = runtime.quotaSwitchThreshold()
        ctx.ui.notify(`Current quotaSwitchThreshold: ${pct > 0 ? `≤ ${pct}% auto-switch` : '0 (exhausted only)'}`, 'info')
        return
      }
      applySettingPatch({ quotaSwitchThreshold: target }, ctx)
      ctx.ui.notify(
        target > 0
          ? `Antigravity quota rotation set to ≤ ${target}% (proactive switch on weekly or 5h window).`
          : 'Antigravity quota rotation set to exhausted only (switch on 0% or upstream quota error).',
        'info',
      )
      return
    }

    if (cmd === 'effort') {
      let target = rest[0] ? asEffort(rest[0].toLowerCase()) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify(`Invalid effort "${rest[0]}". Expected: ${EFFORTS.join(', ')}`, 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const picked = await ctx.ui.select(`Default effort (current: ${runtime.defaultEffort()})`, [...EFFORTS])
        if (!picked) return
        target = asEffort(picked)
      }
      if (target === undefined) {
        ctx.ui.notify(`Current defaultEffort: ${runtime.defaultEffort()}`, 'info')
        return
      }
      applySettingPatch({ defaultEffort: target }, ctx)
      ctx.ui.notify(`Antigravity default effort set to "${target}".`, 'info')
      return
    }

    if (cmd === 'context') {
      let rawVal = rest[0]
      if (rawVal === undefined && ctx.hasUI) {
        rawVal = await ctx.ui.input(
          `Context window tokens (0/auto, 256k, 512k, 1m; current: ${runtime.configuredContextWindow()})`,
          String(runtime.configuredContextWindow()),
        )
      }
      if (rawVal === undefined) {
        ctx.ui.notify(`Current contextWindow: ${runtime.contextWindow()} (configured: ${runtime.configuredContextWindow()})`, 'info')
        return
      }
      const parsed = parseContextTokens(rawVal)
      if (parsed === undefined) {
        ctx.ui.notify('Invalid context window. Use 0 (auto), 256k, 512k, 1m, or integer 0..1048576.', 'error')
        return
      }
      applySettingPatch({ contextWindow: parsed }, ctx)
      ctx.ui.notify(`Antigravity contextWindow set to ${parsed === 0 ? 'auto' : parsed.toLocaleString()}.`, 'info')
      return
    }

    if (cmd === 'degrade') {
      let target = rest[0] ? parseDegradeLevel(rest[0]) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify('Invalid degrade policy. Use: off | warn | truncation | strict', 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const picked = await ctx.ui.select(`Degrade policy (current: ${runtime.degradeAction()})`, [
          'truncation — Reroll only on 128K truncation (default)',
          'off — Observe and record only; never reroll',
          'strict — Reroll on any degraded fingerprint hit',
        ])
        if (!picked) return
        target = parseDegradeLevel(picked.split(' ')[0]!)
      }
      if (target === undefined) {
        ctx.ui.notify(`Current degradeAction: ${runtime.degradeAction()} (valid: ${DEGRADE_ACTIONS.join(', ')} / off|warn|truncation|strict)`, 'info')
        return
      }
      applySettingPatch({ degradeAction: target }, ctx)
      ctx.ui.notify(`Antigravity degradeAction set to "${target}".`, 'info')
      return
    }

    if (cmd === 'refresh') {
      await runtime.warmup()
      refreshProvider()
      syncFooterStatus(ctx)
      ctx.ui.notify(`Refreshed Antigravity catalog (${runtime.catalog.list().length} models).`, 'info')
      return
    }

    if (cmd === 'patch') {
      const preflight = await runtime.runPatchCheck(true)
      ctx.ui.notify(
        `agy ${preflight.version} (${preflight.binary}): ${preflight.unlock.status} — ${preflight.unlock.detail}`,
        preflight.unlock.status === 'locked' ? 'warning' : 'info',
      )
      refreshProvider()
      syncFooterStatus(ctx)
      return
    }

    ctx.ui.notify('Unknown /agy subcommand. Available: status, quota, quota-source, quota-rotate, accounts, mode, cloak, effort, context, degrade, refresh, patch', 'warning')
  }

  pi.registerCommand('agy', {
    description: 'Manage Antigravity ACP provider (status, quota, quota-source, quota-rotate, accounts, mode, cloak, effort, context, degrade, refresh, patch)',
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trimStart()
      const parts = trimmed.split(/\s+/)
      const top = [
        { value: 'status', label: 'status — Provider and accounts status' },
        { value: 'quota', label: 'quota — Plan quota & entitlements' },
        { value: 'quota-source', label: 'quota-source — Switch cli | cloudcode' },
        { value: 'quota-rotate', label: 'quota-rotate — Proactive rotation threshold (5 | 10 | 20 | off)' },
        { value: 'accounts', label: 'accounts — Manage account pool' },
        { value: 'mode', label: 'mode — Switch native | bridge' },
        { value: 'cloak', label: 'cloak — Toggle bridge prompt cloaking (on | off)' },
        { value: 'effort', label: 'effort — Default low | medium | high | xhigh | max' },
        { value: 'context', label: 'context — Context window tokens (0/256k/512k/1m)' },
        { value: 'degrade', label: 'degrade — off | warn | truncation | strict' },
        { value: 'refresh', label: 'refresh — Refresh models & quotas' },
        { value: 'patch', label: 'patch — Verify/apply 1M context patch' },
      ]
      if (parts.length <= 1) {
        return top.filter(item => item.value.startsWith(parts[0] ?? ''))
      }
      const sub = parts[0]!.toLowerCase()
      const arg = parts[1] ?? ''
      if (sub === 'mode') {
        return ['native', 'bridge'].filter(v => v.startsWith(arg)).map(v => ({ value: `mode ${v}`, label: v }))
      }
      if (sub === 'cloak') {
        return ['on', 'off'].filter(v => v.startsWith(arg)).map(v => ({ value: `cloak ${v}`, label: v }))
      }
      if (sub === 'quota-source') {
        return [...QUOTA_SOURCES].filter(v => v.startsWith(arg)).map(v => ({ value: `quota-source ${v}`, label: v }))
      }
      if (sub === 'quota-rotate' || sub === 'rotate') {
        return ['5', '10', '20', '0', 'off'].filter(v => v.startsWith(arg)).map(v => ({ value: `${sub} ${v}`, label: v }))
      }
      if (sub === 'effort') {
        return [...EFFORTS].filter(v => v.startsWith(arg)).map(v => ({ value: `effort ${v}`, label: v }))
      }
      if (sub === 'degrade') {
        return ['off', 'warn', 'truncation', 'strict']
          .filter(v => v.startsWith(arg))
          .map(v => ({ value: `degrade ${v}`, label: v }))
      }
      if (sub === 'accounts') {
        const acctCmds = ['list', 'add', 'login', 'enable', 'disable', 'remove', 'priority', 'proxy', 'import-dsh']
        if (parts.length === 2) {
          return acctCmds.filter(v => v.startsWith(arg)).map(v => ({ value: `accounts ${v}`, label: v }))
        }
      }
      return null
    },
    handler: handleCommand,
  })

  const noteSubagent = (ctx: Pick<ExtensionContext, 'sessionManager'>): void => {
    const id = ctx.sessionManager.getSessionId()
    const header = (ctx.sessionManager as { getHeader?: () => { parentSession?: string } | null }).getHeader?.()
    if (header?.parentSession !== undefined && id.length > 0) {
      subagentSessionIds.add(id)
    }
  }

  pi.on('session_start', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    options.onSessionChange?.({ sessionId: activeSessionId, cwd: activeCwd })
    noteSubagent(ctx)
    syncFooterStatus(ctx)
    if (ctx.model?.provider === providerId && configState.config.warmup) {
      void runtime.refreshAccountEmails().catch(() => undefined)
    }
  })

  pi.on('session_tree', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    options.onSessionChange?.({ sessionId: activeSessionId, cwd: activeCwd })
    noteSubagent(ctx)
    syncFooterStatus(ctx)
  })

  pi.on('model_select', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    options.onSessionChange?.({ sessionId: activeSessionId, cwd: activeCwd })
    syncFooterStatus(ctx)
  })

  pi.on('session_shutdown', async () => {
    if (disposed) return
    disposed = true
    if (options.onShutdown) {
      await options.onShutdown({ sessionId: activeSessionId })
    } else {
      await runtime.dispose()
    }
  })

  return {
    refreshProvider,
    handleCommand,
    isSubagentSession: (sessionId: string) => subagentSessionIds.has(sessionId),
  }
}
