/**
 * Per-conversation ACP session state and the turn pump that maps one ACP
 * prompt turn onto host model steps.
 *
 * Parked calls that outlive the agent's MCP deadline are relayed through the
 * `pi_await_result` tool.
 * @module pi-antigravity-acp/conversation
 */

import type { AcpPromptResult, AcpSessionUpdate } from './acp-process.ts'
import { AGENT_TOOL_PREFIX, CALL_TOOL_NAME, type NativeSandboxMode } from './history.ts'
import { labeled } from './labels.ts'
import { LlmError, ToolCallId, type ContentBlock, type StreamChunk, type TokenUsage } from './llm-types.ts'
import type { BridgeTool, BridgeToolResult } from './mcp-bridge.ts'
import type { StepUsageBatch, StepUsageSample } from './usage-db.ts'
import { AsyncQueue, deferred, type Deferred } from './util.ts'

export { CALL_TOOL_NAME }

/** TokenUsage carrying optional provider-measured output streaming duration in milliseconds. */
export type TimedTokenUsage = TokenUsage & { decodeMs?: number }

const AGENT_RETRY_NOTICE = /^\s*⚠\ufe0f?\s*(?:Error:\s*)?API error \(attempt \d+\)/i
const AGENT_RETRY_PREFIX = /^\s*⚠\ufe0f?\s*(?:e(?:r(?:r(?:o(?:r:?)?)?)?)?\s*)?(?:a(?:p(?:i(?:\s+e(?:r(?:r(?:o(?:r(?:\s*\((?:a(?:t(?:t(?:e(?:m(?:p(?:t(?:\s*\d*)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i
const WARNING_PREFIX = /^\s*⚠\ufe0f?(?:\s*e(?:r(?:r(?:o(?:r:?)?)?)?)?)?\s*$/i
const OUTPUT_LIMIT_HEAD = 'your previous response was cut off because it exceeded the output token limit'
const OUTPUT_LIMIT_TAIL = 'please continue from where you left off, keeping your response shorter'
const NETWORK_ISSUE_MESSAGE = 'There was a network issue connecting to the server, please try again.'
const NETWORK_ISSUE_HEAD = 'there was a network issue connecting to the server, please try again'
const HIGH_TRAFFIC_MESSAGE = 'Our servers are experiencing high traffic right now, please try again in a minute.'
const HIGH_TRAFFIC_HEAD = 'our servers are experiencing high traffic right now, please try again in a minute'
/** Terminal 429 overload notice agy 1.5.22+ streams as message text after exhausting its internal retries. */
const RESOURCE_EXHAUSTED_PREFIX = 'RESOURCE_EXHAUSTED'
/** Quota notices agy streams behind a warning mark. */
const QUOTA_NOTICE_PHRASES = [
  'individual quota reached',
  'quota exceeded',
  'quota limit',
  'quota reached',
  'model quota',
  'weekly limit',
  'five hour limit',
  'five-hour limit',
  '5-hour limit',
  '5 hour limit',
  'usage limit',
  'you have reached your',
  'you have exceeded your',
  "you've reached your",
  "you've exceeded your",
  'insufficient quota',
  'insufficient credits',
] as const
/** Personal or window exhaustion inside an otherwise generic 429 notice. */
const QUOTA_WINDOW_SEMANTIC = /individual quota|quota (?:reached|limit|exceeded)|weekly limit|(?:five|5)[- ]?hour limit|upgrade your subscription|exceeded your|resets?\s+(?:in|after|at|on)\b/i
/** Unmarked prose that is exactly agy's individual-quota sentence, optionally followed by a reset clause. */
const UNMARKED_QUOTA_HEAD = 'individual quota reached. please upgrade your subscription to increase your limits.'

/** Classification of a buffered `agent_message_chunk` sequence against agy's status notices. */
export type AgentNoticeVerdict =
  | { kind: 'emit' }
  | { kind: 'hold' }
  | { kind: 'drop' }
  | { kind: 'error'; code: 'TRANSPORT' | 'RATE_LIMIT' | 'QUOTA'; message: string }

function noticeText(raw: string): string {
  return raw.replace(/⚠\ufe0f?/g, ' ').replace(/\bError:/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

function matchQuotaPhrase(body: string): 'hit' | 'prefix' | 'none' {
  const text = body.trim().toLowerCase().replace(/\u2019/g, "'")
  if (text.length === 0) return 'none'
  let prefix = false
  for (const phrase of QUOTA_NOTICE_PHRASES) {
    if (text.startsWith(phrase)) return 'hit'
    if (phrase.startsWith(text)) prefix = true
  }
  return prefix ? 'prefix' : 'none'
}

function warningLineEnded(raw: string): boolean {
  const at = raw.indexOf('⚠')
  return at >= 0 && raw.slice(at + 1).includes('\n')
}

function classifyMarkedQuota(raw: string, exhaustedBody: string, final: boolean): AgentNoticeVerdict | undefined {
  if (!raw.includes('⚠')) return undefined
  const line = exhaustedBody.split('\n')[0] ?? exhaustedBody
  const phrase = matchQuotaPhrase(line)
  if (phrase === 'none') return undefined
  const lineEnded = warningLineEnded(raw)
  if (phrase === 'prefix') return !final && !lineEnded ? { kind: 'hold' } : undefined
  if (!final && !lineEnded) return { kind: 'hold' }
  return { kind: 'error', code: 'QUOTA', message: line.trim() }
}

function classifyUnmarkedQuota(raw: string, text: string, final: boolean): AgentNoticeVerdict | undefined {
  if (raw.includes('⚠') || text.length === 0) return undefined
  if (text.startsWith(UNMARKED_QUOTA_HEAD)) {
    const tail = text.slice(UNMARKED_QUOTA_HEAD.length).trimStart()
    const exact = tail.length === 0 || /^resets\b/.test(tail)
    if (exact) {
      return final ? { kind: 'error', code: 'QUOTA', message: raw.trim() } : { kind: 'hold' }
    }
    if (!final && 'resets'.startsWith(tail.trim())) return { kind: 'hold' }
    return undefined
  }
  if (!final && UNMARKED_QUOTA_HEAD.startsWith(text)) return { kind: 'hold' }
  return undefined
}

function matchTerminalNotice(
  raw: string,
  text: string,
  head: string,
  code: 'TRANSPORT' | 'RATE_LIMIT',
  message: string,
  final: boolean,
): AgentNoticeVerdict | undefined {
  const full = `${head}.`
  const marked = raw.includes('⚠')
  if (text === full || (marked && text.startsWith(`${full} `))) {
    return marked || final ? { kind: 'error', code, message } : { kind: 'hold' }
  }
  if (text === head) {
    return final ? { kind: 'error', code, message } : { kind: 'hold' }
  }
  if (!final && full.startsWith(text)) {
    return { kind: 'hold' }
  }
  return undefined
}

/** Classify text against agy's output-cap continuation notice. */
export function classifyOutputLimitNotice(raw: string): 'drop' | 'hold' | 'emit' {
  const text = noticeText(raw)
  if (text.length === 0) return 'emit'
  const stripped = text.replace(/\s*retries remaining:\s*\d*\s*$/i, '').trim()
  const retry = text.slice(stripped.length).trim()
  if (retry.length > 0 && !/^retries remaining:\s*\d*$/i.test(retry)) return 'emit'
  if (stripped.length === 0) return /^retries remaining:\s*\d+$/i.test(text) ? 'drop' : 'emit'
  const full = `${OUTPUT_LIMIT_HEAD} ${OUTPUT_LIMIT_TAIL}`
  if (stripped === full || stripped === OUTPUT_LIMIT_HEAD || stripped === OUTPUT_LIMIT_TAIL) return 'drop'
  if (full.startsWith(stripped) && stripped.startsWith('your previous')) return 'hold'
  if (OUTPUT_LIMIT_TAIL.startsWith(stripped) && stripped.startsWith('please continue from where you left off')) return 'hold'
  if ('retries remaining:'.startsWith(text) && text.startsWith('retries')) return 'hold'
  return 'emit'
}

/** Classify buffered `agent_message_chunk` text against agy's non-model notices. */
export function classifyAgentNotice(raw: string, final = false): AgentNoticeVerdict {
  const normalized = raw.replace(/⚠\ufe0f/g, '⚠')
  const outputLimit = classifyOutputLimitNotice(normalized)
  if (outputLimit === 'drop') return { kind: 'drop' }
  if (outputLimit === 'hold') return final ? { kind: 'emit' } : { kind: 'hold' }
  if (AGENT_RETRY_NOTICE.test(normalized)) return { kind: 'drop' }
  const exhaustedBody = normalized.trim().replace(/^⚠\ufe0f?\s*(?:Error:\s*)?/i, '')
  if (normalized.includes('⚠') && /^RESOURCE_EXHAUSTED\b/i.test(exhaustedBody)) {
    // agy's terminal notice after its own retry loop; hold until the line ends.
    const lineEnded = /\n/.test(normalized.slice(normalized.search(/RESOURCE_EXHAUSTED/i)))
    if (!final && !lineEnded) return { kind: 'hold' }
    const message = (exhaustedBody.split('\n')[0] ?? exhaustedBody).trim()
    const code = QUOTA_WINDOW_SEMANTIC.test(exhaustedBody) ? 'QUOTA' : 'RATE_LIMIT'
    return { kind: 'error', code, message }
  }
  if (!final && normalized.includes('⚠') && exhaustedBody.length > 0 && RESOURCE_EXHAUSTED_PREFIX.startsWith(exhaustedBody.toUpperCase())) {
    return { kind: 'hold' }
  }
  const markedQuota = classifyMarkedQuota(normalized, exhaustedBody, final)
  if (markedQuota !== undefined) return markedQuota
  if (!final && (WARNING_PREFIX.test(normalized) || AGENT_RETRY_PREFIX.test(normalized.trim()))) {
    return { kind: 'hold' }
  }
  const text = noticeText(normalized)
  if (text.length === 0) return { kind: 'emit' }
  const network = matchTerminalNotice(normalized, text, NETWORK_ISSUE_HEAD, 'TRANSPORT', NETWORK_ISSUE_MESSAGE, final)
  if (network !== undefined) return network
  const traffic = matchTerminalNotice(normalized, text, HIGH_TRAFFIC_HEAD, 'RATE_LIMIT', HIGH_TRAFFIC_MESSAGE, final)
  if (traffic !== undefined) return traffic
  const unmarkedQuota = classifyUnmarkedQuota(normalized, text, final)
  if (unmarkedQuota !== undefined) return unmarkedQuota
  return { kind: 'emit' }
}

/** Tool the agent calls to keep waiting on a relayed host tool result. */
export const AWAIT_TOOL_NAME = 'pi_await_result'

/** MCP descriptor of {@link AWAIT_TOOL_NAME}. */
export const AWAIT_TOOL: BridgeTool = {
  name: AWAIT_TOOL_NAME,
  description: 'Wait for the result of a harness tool call that reported it is still running. Call this only when a tool result tells you to, passing the call_id it gave.',
  inputSchema: {
    type: 'object',
    properties: { call_id: { type: 'string', description: 'The call id from the still-running notice.' } },
    required: ['call_id'],
  },
}

/** MCP descriptor of {@link CALL_TOOL_NAME} (~340B, stays below agy's lazy cutoff). */
export const CALL_TOOL: BridgeTool = {
  name: CALL_TOOL_NAME,
  description: `Invoke any harness tool by exact name when ${AGENT_TOOL_PREFIX}<name> is absent from your direct tool declarations.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: `Exact harness tool name without ${AGENT_TOOL_PREFIX} prefix.` },
      arguments: { type: 'object', description: 'Arguments object matching that tool schema.' },
    },
    required: ['name'],
  },
}

/** One tool call the agent issued and the host has to run. */
export interface ParkedCall {
  readonly id: ToolCallId
  readonly name: string
  readonly argumentsJson: string
  readonly result: Deferred<BridgeToolResult>
}

/** One native built-in tool permission refusal observed during an ACP turn. */
export interface NativePermissionDenial {
  readonly tool: string
  readonly reason: string
  readonly sandboxMode: NativeSandboxMode
}

/** One MCP tool permission refusal observed during an ACP turn. */
export interface McpPermissionDenial {
  readonly tool: string
  readonly reason: string
}

/** Maximum in-place continuation prompts sent per turn when `agy` ends a turn right after a native permission denial. */
export const MAX_PERMISSION_CONTINUATIONS = 2

/** Event observed during one ACP turn. */
export type TurnEvent =
  | { kind: 'thought'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'park'; call: ParkedCall }
  | { kind: 'done'; result: AcpPromptResult }
  | { kind: 'error'; error: Error }

/** Failure that ends one step as degraded so the retry layer re-asks inside the same session. */
export function degradedRouteError(): LlmError {
  return new LlmError(
    labeled('DEGRADED_ROUTE', '上游把这次回答分到了降级线路，已在原会话重新生成。'),
    'DEGRADED_ROUTE',
    { providerRetryAfterMs: 1_000 },
  )
}

/** Failure that ends a step whose degraded tool call never recovered within the re-answer budget. */
export function degradedExhaustedError(): LlmError {
  return new LlmError(
    labeled('DEGRADED_ROUTE_EXHAUSTED', '上游连续把这次回答分到了降级线路；本次工具调用没有执行，请稍后重试。'),
    'DEGRADED_ROUTE_EXHAUSTED',
  )
}

/** Whether a failure asks for (or reports the end of) an automatic re-answer. */
export function isReanswerFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'DEGRADED_ROUTE' || code === 'DEGRADED_ROUTE_EXHAUSTED'
}

/** One running ACP prompt turn. */
export class AcpTurn {
  private readonly turnTag: string
  private readonly nativeMode: boolean
  readonly events = new AsyncQueue<TurnEvent>()
  readonly pendingCalls = new Map<string, ParkedCall>()
  readonly calls = new Map<string, ParkedCall>()
  toolSteps = 0
  continuations = 0
  permissionContinuations = 0
  readonly pendingNativeDenials: NativePermissionDenial[] = []
  lastNativeDenial: NativePermissionDenial | undefined
  /** Most recent MCP tool permission denial in this turn, so a zero-output abort surfaces PERMISSION_DENIED instead of EMPTY_RESPONSE. */
  lastMcpDenial: McpPermissionDenial | undefined
  finished = false
  relaying = false
  produced = false
  retryNotices = 0
  agentFailure: LlmError | undefined
  private noticeHold = ''
  emittedCalls = 0
  readonly emittedRaw = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
  }
  private stagedUsage: StepUsageSample | undefined
  private readonly tracedToolCallIds = new Set<string>()
  private nextCall = 0

  constructor(turnTag: string, nativeMode = false) {
    this.turnTag = turnTag
    this.nativeMode = nativeMode
  }

  /** Record one batch of per-step model usage read from the local session DB. */
  recordStepBatch(batch: Pick<StepUsageBatch, 'calls' | 'usage'>): void {
    this.emittedCalls += batch.calls
    this.emittedRaw.inputTokens += batch.usage.inputTokens ?? 0
    this.emittedRaw.outputTokens += batch.usage.outputTokens ?? 0
    this.emittedRaw.cachedReadTokens += batch.usage.cachedReadTokens ?? 0
    this.emittedRaw.cachedWriteTokens += batch.usage.cachedWriteTokens ?? 0
    this.emittedRaw.thoughtTokens += batch.usage.thoughtTokens ?? 0
  }

  /** Stage usage read for the step that is ending so it is reported once. */
  stageStepUsage(sample: StepUsageSample): void {
    const staged = this.stagedUsage
    if (staged === undefined) {
      this.stagedUsage = { calls: sample.calls, usage: { ...sample.usage }, steps: [...sample.steps] }
      return
    }
    staged.calls += sample.calls
    staged.steps.push(...sample.steps)
    staged.usage.inputTokens = (staged.usage.inputTokens ?? 0) + (sample.usage.inputTokens ?? 0)
    staged.usage.outputTokens = (staged.usage.outputTokens ?? 0) + (sample.usage.outputTokens ?? 0)
    staged.usage.cachedReadTokens = (staged.usage.cachedReadTokens ?? 0) + (sample.usage.cachedReadTokens ?? 0)
    staged.usage.cachedWriteTokens = (staged.usage.cachedWriteTokens ?? 0) + (sample.usage.cachedWriteTokens ?? 0)
    staged.usage.thoughtTokens = (staged.usage.thoughtTokens ?? 0) + (sample.usage.thoughtTokens ?? 0)
    staged.usage.totalTokens = (staged.usage.totalTokens ?? 0) + (sample.usage.totalTokens ?? 0)
  }

  /** Take the usage staged for the step that is ending. */
  takeStepUsage(): StepUsageSample | undefined {
    const staged = this.stagedUsage
    this.stagedUsage = undefined
    return staged
  }

  /** Whether an earlier read already staged usage for the step that is ending. */
  hasStagedUsage(): boolean {
    return this.stagedUsage !== undefined
  }

  /** Drop the usage staged for a step that will never be delivered. */
  discardStagedUsage(): void {
    const staged = this.takeStepUsage()
    if (staged !== undefined) this.recordStepBatch(staged)
  }

  /** Record one denied native built-in tool call. */
  noteNativeDenial(denial: NativePermissionDenial): void {
    this.pendingNativeDenials.push(denial)
    this.lastNativeDenial = denial
  }

  /**
   * Record one refused MCP tool permission request so a subsequent zero-output
   * `end_turn` surfaces `PERMISSION_DENIED` rather than retrying as `EMPTY_RESPONSE`.
   * @param denial - the refused MCP tool details.
   */
  noteMcpDenial(denial: McpPermissionDenial): void {
    this.lastMcpDenial = denial
  }

  /** Register one agent tool call. */
  park(name: string, args: Record<string, unknown>): ParkedCall {
    const held = this.recoverNoticeHold()
    if (held.length > 0 && !this.relaying) this.events.push({ kind: 'text', text: held })
    this.agentFailure = undefined
    this.pendingNativeDenials.length = 0
    this.lastMcpDenial = undefined
    const call: ParkedCall = {
      id: ToolCallId(`agy_${this.turnTag}_${++this.nextCall}`),
      name,
      argumentsJson: JSON.stringify(args),
      result: deferred<BridgeToolResult>(),
    }
    this.calls.set(call.id, call)
    this.events.push({ kind: 'park', call })
    return call
  }

  /** Route one ACP session update into the event queue. */
  onUpdate(update: AcpSessionUpdate): void {
    const text = update.content?.type === 'text' ? update.content.text ?? '' : ''
    if (update.sessionUpdate === 'agent_message_chunk' && text.length > 0) {
      this.consumeMessage(text)
      return
    }
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const held = this.recoverNoticeHold()
      if (held.length > 0 && !this.relaying) this.events.push({ kind: 'text', text: held })
      if (text.length > 0 && !this.relaying) this.events.push({ kind: 'thought', text })
      return
    }
    if (
      this.nativeMode
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && typeof update.toolCallId === 'string'
      && update.toolCallId.length > 0
      && !this.tracedToolCallIds.has(update.toolCallId)
    ) {
      const summary = summarizeNativeBuiltinToolUpdate(update)
      if (summary !== undefined) {
        this.tracedToolCallIds.add(update.toolCallId)
        const held = this.recoverNoticeHold()
        if (held.length > 0 && !this.relaying) this.events.push({ kind: 'text', text: held })
        if (!this.relaying) this.events.push({ kind: 'thought', text: `\n[agy] ${summary}\n` })
      }
    }
  }

  private consumeMessage(text: string): void {
    if (this.noticeHold.length === 0 && this.agentFailure !== undefined && text.trim().length === 0) {
      return
    }
    const combined = this.noticeHold + text
    const verdict = classifyAgentNotice(combined, false)
    if (verdict.kind === 'hold') {
      this.noticeHold = combined
      return
    }
    this.noticeHold = ''
    if (verdict.kind === 'drop') {
      this.retryNotices++
      return
    }
    if (verdict.kind === 'error') {
      this.retryNotices++
      this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code)
      return
    }
    if (combined.trim().length > 0) {
      this.agentFailure = undefined
      this.pendingNativeDenials.length = 0
      this.lastMcpDenial = undefined
    }
    if (!this.relaying) this.events.push({ kind: 'text', text: combined })
  }

  /** Release a held prefix once the message stream moves on. */
  recoverNoticeHold(): string {
    if (this.noticeHold.length === 0) return ''
    const held = this.noticeHold
    this.noticeHold = ''
    const verdict = classifyAgentNotice(held, true)
    if (verdict.kind === 'drop') {
      this.retryNotices++
      return ''
    }
    if (verdict.kind === 'error') {
      this.retryNotices++
      this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code)
      return ''
    }
    if (this.agentFailure !== undefined && WARNING_PREFIX.test(held)) {
      return ''
    }
    if (held.trim().length > 0) {
      this.agentFailure = undefined
      this.pendingNativeDenials.length = 0
      this.lastMcpDenial = undefined
    }
    return this.relaying ? '' : held
  }

  /** Abandon every parked call with an error result. */
  abandon(reason: string): void {
    for (const call of this.calls.values()) {
      call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.pendingCalls.clear()
  }
}

function summarizeNativeBuiltinToolUpdate(update: AcpSessionUpdate): string | undefined {
  const meta = update._meta
  const mcpServer = update.mcpServerName ?? meta?.mcpServerName ?? meta?.serverName ?? meta?.server
  if (typeof mcpServer === 'string' && mcpServer.length > 0) return undefined
  if (typeof update.mcpToolName === 'string' && update.mcpToolName.length > 0) return undefined
  if (typeof meta?.mcpToolName === 'string' && meta?.mcpToolName.length > 0) return undefined
  const rawName = typeof update.name === 'string' && update.name.trim().length > 0
    ? update.name.trim()
    : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '')
  const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : ''
  if (rawName.startsWith('mcp_') || rawTitle.startsWith('mcp_')) return undefined
  let detail = ''
  if (Array.isArray(update.locations) && typeof update.locations[0]?.path === 'string') {
    detail = update.locations[0].path.trim()
  } else if (update.rawInput !== null && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
    const rec = update.rawInput as Record<string, unknown>
    const candidate = rec.Path ?? rec.path ?? rec.CommandLine ?? rec.command ?? rec.query
    if (typeof candidate === 'string') detail = candidate.replace(/\s+/gu, ' ').trim()
  }
  if (detail.length > 100) detail = `${detail.slice(0, 99)}…`
  const head = rawTitle.length > 0
    ? (rawName.length > 0 && rawTitle !== rawName && !rawTitle.includes(rawName) ? `${rawName}: ${rawTitle}` : rawTitle)
    : (rawName.length > 0 ? rawName : (typeof update.kind === 'string' && update.kind.length > 0 && update.kind !== 'other' ? update.kind : ''))
  if (head.length === 0) return undefined
  const full = detail.length > 0 && !head.includes(detail) ? `${head} (${detail})` : head
  return full.length > 160 ? `${full.slice(0, 159)}…` : full
}

/** Effects the pump needs from its owner. */
export interface PumpHost {
  parkSettleMs: number
  maxContinuations: number
  maxPermissionContinuations?: number
  holdZeroThoughtText?: boolean
  continuePrompt(): Promise<AcpPromptResult>
  continueAfterPermissionDenial?(denials: readonly NativePermissionDenial[]): Promise<AcpPromptResult>
  cancel(): void
  recordUsage(usage: AcpPromptResult['usage'], steps: number): void
  consumeStepUsage?(options: { final: boolean }): Promise<{ usage: NonNullable<AcpPromptResult['usage']>; calls: number; decodeMs?: number } | undefined>
  verifyEndTurn?(hadZeroThoughtHold: boolean): Promise<'ok' | 'degrade'>
}

/** Map one completed prompt or step sample to disjoint token usage. */
export function toTokenUsage(usage: AcpPromptResult['usage'], calls = 1, decodeMs?: number): TimedTokenUsage | undefined {
  if (usage === undefined) return undefined
  const scale = Math.max(1, calls)
  const input = Math.max(0, Math.round((usage.inputTokens ?? 0) / scale))
  const cacheRead = Math.max(0, Math.round((usage.cachedReadTokens ?? 0) / scale))
  const cacheWrite = Math.max(0, Math.round((usage.cachedWriteTokens ?? 0) / scale))
  const output = Math.max(0, usage.outputTokens ?? 0)
  const reasoning = usage.thoughtTokens !== undefined && usage.thoughtTokens > 0
    ? Math.min(output, usage.thoughtTokens)
    : undefined
  return {
    inputTokens: input,
    outputTokens: output,
    ...usage.cachedReadTokens !== undefined || cacheRead > 0 ? { cacheReadTokens: cacheRead } : {},
    ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
    ...reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {},
    ...decodeMs !== undefined && Number.isFinite(decodeMs) && decodeMs > 0 ? { decodeMs: Math.round(decodeMs) } : {},
    totalTokens: input + cacheRead + cacheWrite + output,
  }
}

/** Stream one host step out of the running turn. */
export async function * pumpStep(turn: AcpTurn, host: PumpHost, signal: AbortSignal | undefined): AsyncGenerator<StreamChunk> {
  let index = 0
  let open: { index: number; type: 'text' | 'reasoning'; text: string } | undefined
  const close = function * (): Generator<StreamChunk> {
    if (open === undefined) return
    const block: ContentBlock = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text }
    yield { type: 'block-end', index: open.index, block }
    open = undefined
  }
  const append = function * (type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (open?.type !== type) {
      yield * close()
      open = { index: index++, type, text: '' }
      yield { type: 'block-start', index: open.index, blockType: type }
    }
    open.text += text
    yield type === 'text' ? { type: 'text-delta', index: open.index, text } : { type: 'reasoning-delta', index: open.index, text }
  }

  let sawStepThought = false
  let heldZeroThoughtText = ''
  let emittedVisibleText = false
  const flushHeldText = function * (): Generator<StreamChunk> {
    if (heldZeroThoughtText.length === 0) return
    const text = heldZeroThoughtText
    heldZeroThoughtText = ''
    turn.produced = true
    emittedVisibleText = true
    yield * append('text', text)
  }

  for (;;) {
    const ready = await turn.events.wait(signal)
    if (!ready) {
      host.cancel()
      turn.abandon('The harness cancelled this request.')
      heldZeroThoughtText = ''
      yield * close()
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
      return
    }
    if (turn.events.peek()?.kind !== 'text') {
      const held = turn.recoverNoticeHold()
      if (held.length > 0) {
        if (host.holdZeroThoughtText === true && !sawStepThought && !emittedVisibleText) {
          heldZeroThoughtText += held
        } else {
          turn.produced = true
          emittedVisibleText = true
          yield * append('text', held)
        }
      }
    }
    const event = turn.events.shift() as TurnEvent
    switch (event.kind) {
      case 'thought':
        sawStepThought = true
        yield * flushHeldText()
        yield * append('reasoning', event.text)
        break
      case 'text':
        if (host.holdZeroThoughtText === true && !sawStepThought && !emittedVisibleText) {
          heldZeroThoughtText += event.text
        } else {
          turn.produced = true
          emittedVisibleText = true
          yield * append('text', event.text)
        }
        break
      case 'park': {
        yield * flushHeldText()
        turn.produced = true
        yield * close()
        const batch: ParkedCall[] = [event.call]
        while (await turn.events.wait(signal, host.parkSettleMs)) {
          const next = turn.events.peek()
          if (next?.kind !== 'park') break
          turn.events.shift()
          batch.push(next.call)
        }
        for (const call of batch) {
          const blockIndex = index++
          turn.pendingCalls.set(call.id, call)
          yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson }
          yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } }
        }
        const stepSample = await host.consumeStepUsage?.({ final: false })
        if (stepSample !== undefined) {
          const usage = toTokenUsage(stepSample.usage, stepSample.calls, stepSample.decodeMs)
          if (usage !== undefined) yield { type: 'usage', usage }
        }
        turn.toolSteps++
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      case 'done': {
        if (turn.agentFailure !== undefined) {
          heldZeroThoughtText = ''
          turn.finished = true
          yield * close()
          throw turn.agentFailure
        }
        const stop = event.result.stopReason
        if (stop === 'max_tokens' && turn.continuations < host.maxContinuations) {
          yield * flushHeldText()
          turn.continuations++
          void host.continuePrompt().then(
            result => turn.events.push({ kind: 'done', result }),
            (error: unknown) => turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) }),
          )
          break
        }
        if (stop === 'end_turn' && turn.pendingNativeDenials.length > 0) {
          const denials = turn.pendingNativeDenials.splice(0)
          const maxPermCont = host.maxPermissionContinuations ?? MAX_PERMISSION_CONTINUATIONS
          if (host.continueAfterPermissionDenial !== undefined && turn.permissionContinuations < maxPermCont) {
            yield * flushHeldText()
            turn.permissionContinuations++
            void host.continueAfterPermissionDenial(denials).then(
              result => turn.events.push({ kind: 'done', result }),
              (error: unknown) => turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) }),
            )
            break
          }
        }
        if (stop === 'end_turn' && host.verifyEndTurn !== undefined) {
          const hadZeroThoughtHold = !sawStepThought && heldZeroThoughtText.length > 0 && !emittedVisibleText
          if (await host.verifyEndTurn(hadZeroThoughtHold) === 'degrade') {
            heldZeroThoughtText = ''
            turn.finished = true
            yield * close()
            throw degradedRouteError()
          }
        }
        yield * flushHeldText()
        if (stop === 'end_turn' && !turn.produced && turn.lastNativeDenial !== undefined) {
          const d = turn.lastNativeDenial
          const fallback = `Operation refused by sandbox policy (${d.sandboxMode}): ${d.tool} (${d.reason}).`
          turn.produced = true
          emittedVisibleText = true
          yield * append('text', fallback)
        }
        turn.finished = true
        yield * close()
        const calls = turn.toolSteps + turn.continuations + turn.permissionContinuations + 1
        host.recordUsage(event.result.usage, calls)
        const finalSample = await host.consumeStepUsage?.({ final: true })
        let usage: TimedTokenUsage | undefined
        if (finalSample !== undefined) {
          usage = toTokenUsage(finalSample.usage, finalSample.calls, finalSample.decodeMs)
        } else if (turn.emittedCalls > 0 && event.result.usage !== undefined) {
          const total = event.result.usage
          const remInput = Math.max(0, (total.inputTokens ?? 0) - turn.emittedRaw.inputTokens)
          const remOutput = Math.max(0, (total.outputTokens ?? 0) - turn.emittedRaw.outputTokens)
          const remCacheRead = Math.max(0, (total.cachedReadTokens ?? 0) - turn.emittedRaw.cachedReadTokens)
          const remCacheWrite = Math.max(0, (total.cachedWriteTokens ?? 0) - turn.emittedRaw.cachedWriteTokens)
          const remThought = Math.max(0, (total.thoughtTokens ?? 0) - turn.emittedRaw.thoughtTokens)
          const rem: NonNullable<AcpPromptResult['usage']> = {
            inputTokens: remInput,
            outputTokens: remOutput,
            ...total.cachedReadTokens !== undefined ? { cachedReadTokens: remCacheRead } : {},
            cachedWriteTokens: remCacheWrite,
            thoughtTokens: remThought,
            totalTokens: remInput + remCacheRead + remCacheWrite + remOutput,
          }
          const remCalls = Math.max(1, calls - turn.emittedCalls)
          usage = toTokenUsage(rem, remCalls)
        } else {
          usage = toTokenUsage(event.result.usage, calls)
        }
        if (usage !== undefined) yield { type: 'usage', usage }
        if (stop === 'end_turn' && !turn.produced && turn.lastMcpDenial !== undefined) {
          const d = turn.lastMcpDenial
          throw new LlmError(
            labeled('PERMISSION_DENIED', `Antigravity MCP tool call refused (${d.tool}: ${d.reason})`),
            'PERMISSION_DENIED',
          )
        }
        if (stop === 'end_turn' && !turn.produced) {
          throw new LlmError(labeled('EMPTY_RESPONSE', 'Antigravity ended the turn without visible output'), 'EMPTY_RESPONSE')
        }
        switch (stop) {
          case 'end_turn':
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          case 'max_tokens':
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          case 'cancelled':
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Antigravity cancelled the turn', code: 'ABORTED' } } }
            return
          case 'refusal':
            yield { type: 'finish', reason: { kind: 'error', failure: { message: labeled('REFUSAL', 'Antigravity refused the request'), code: 'REFUSAL' } } }
            return
          default:
            yield { type: 'finish', reason: { kind: 'error', failure: { message: `Antigravity stopped: ${stop}`, code: 'PROVIDER_ERROR' } } }
            return
        }
      }
      case 'error':
        turn.finished = true
        yield * close()
        throw event.error
    }
  }
}

/** Notice returned to the agent when a host tool outlives the MCP call deadline. */
export function relayNotice(call: ParkedCall): BridgeToolResult {
  return {
    content: [{
      type: 'text',
      text: `The harness is still running tool call ${call.id} (${call.name}). Call ${AGENT_TOOL_PREFIX}${AWAIT_TOOL_NAME} with {"call_id":"${call.id}"} now to receive its result. Do not repeat the original call and do not answer the user before the result arrives.`,
    }],
  }
}
