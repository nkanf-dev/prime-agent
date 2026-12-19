/**
 * The ACP session layer: one conversation's binding state, how a prompt is
 * split into replayed history and fresh input, the MCP attachment shared by
 * `session/new` and `session/load`, and the model/effort selection that follows
 * a session opening.
 * @module pi-antigravity-acp/acp-session
 */

import { randomBytes } from 'node:crypto'
import type { AcpConfigOption, AcpPermissionOutcome, AcpPermissionRequest, AcpProcess, AcpSessionListener } from './acp-process.ts'
import { nearestEffort } from './catalog.ts'
import { EFFORTS, type Effort, type EngineMode } from './config.ts'
import type { AcpTurn } from './conversation.ts'
import { bridgeSystemPrompt, MCP_SERVER_NAME, nativeBridgeSystemPrompt, type AcpPromptBlock, type NativeSandboxMode } from './history.ts'
import { labeled } from './labels.ts'
import { LlmError, type RequestMessage } from './llm-types.ts'
import type { BridgeTool } from './mcp-bridge.ts'
import type { RouteHealth } from './route-health.ts'
import { recordReportedToolCall, type PermissionGateState, type ReportedToolCall } from './tool-bridge.ts'
import { digest } from './util.ts'

/** Purpose of the conversation serving the user-visible turn rather than an auxiliary call. */
export const MAIN_PURPOSE = 'main'

/** One host conversation bound to at most one live ACP session. */
export interface Conversation {
  readonly key: string
  readonly hostSessionId: string | undefined
  readonly isSubagent?: boolean
  readonly purpose: string
  readonly tag: string
  accountId: string | undefined
  tenantKey: string | undefined
  tenantSecret: string | undefined
  sessionId: string | undefined
  process: AcpProcess | undefined
  engineMode: EngineMode | undefined
  promptCloak: boolean | undefined
  sessionCwd: string | undefined
  sandboxMode: NativeSandboxMode | undefined
  writableRoots: readonly string[]
  configOptions: AcpConfigOption[]
  systemHash: string | undefined
  advertisedTools: BridgeTool[]
  advertisedToolNames: Set<string>
  knownTools: Map<string, string>
  toolNames: Set<string>
  reportedToolCalls: Map<string, ReportedToolCall>
  opening: boolean
  usageSource: 'gen' | 'steps' | undefined
  genMetaCursor: number
  usageCursor: number
  backfilledSteps: number
  health: RouteHealth
  reanswer: ReanswerState
  promptGen: number
  promptSettled: Promise<void>
  knownIds: string[] | undefined
  issuedIds: Set<string>
  turn: AcpTurn | undefined
  dirty: boolean
  lastUsed: number
  model: string | undefined
  effort: Effort | undefined
}

/** How one request is delivered to its ACP session. */
export interface PromptPlan {
  rebuild: boolean
  history: readonly RequestMessage[]
  input: readonly RequestMessage[]
}

/** One conversation's automatic re-answer bookkeeping. */
export interface ReanswerState {
  rounds: number
  key: string | undefined
  blocks: AcpPromptBlock[]
  blocksAreReplay: boolean
  granted: number
  awaiting: boolean
  freshSession: boolean
}

/** Fresh bookkeeping for one ACP session. */
export function freshReanswer(): ReanswerState {
  return { rounds: 0, key: undefined, blocks: [], blocksAreReplay: false, granted: 0, awaiting: false, freshSession: false }
}

/** Snapshot the conflict, identity, and liveness facts the permission gate reads. */
export function permissionState(conv: Conversation): PermissionGateState {
  return {
    sessionId: conv.sessionId,
    tenantKey: conv.tenantKey,
    turnLive: conv.turn !== undefined && !conv.turn.finished,
    engineMode: conv.engineMode ?? 'bridge',
    sandboxMode: conv.sandboxMode,
    sessionCwd: conv.sessionCwd,
    writableRoots: conv.writableRoots,
    reportedToolCalls: conv.reportedToolCalls,
    advertisedToolNames: conv.advertisedToolNames,
  }
}

const LEGACY_PROVIDER_IDS: ReadonlySet<string> = new Set(['antigravity', 'antigravity-acp'])

/** Whether one message is this provider's own earlier output rather than new input. */
export function isOwnMessage(message: RequestMessage, provider: string, issuedIds: ReadonlySet<string>): boolean {
  if (message.role === 'assistant') {
    return message.source.kind === 'model'
      && (message.source.provider === provider || LEGACY_PROVIDER_IDS.has(message.source.provider))
  }
  if (message.role === 'tool') return issuedIds.has(message.toolCallId)
  return false
}

/** Drop the provider's own trailing assistant/tool messages and decide whether what remains is new input. */
export function pendingInput(
  messages: readonly RequestMessage[],
  isOwn: (message: RequestMessage) => boolean,
): RequestMessage[] {
  let skip = 0
  while (skip < messages.length && isOwn(messages[skip] as RequestMessage)) skip++
  const rest = messages.slice(skip)
  return rest.every(m => m.role === 'user' || m.role === 'developer' || m.role === 'system') ? rest : []
}

/** Whether this ACP session already owns a prefix of the request history. */
export function historyPrefixIntact(conv: Conversation, system: string, messages: readonly RequestMessage[]): boolean {
  if (conv.knownIds === undefined || conv.systemHash !== digest(system)) return false
  const known = conv.knownIds
  return known.length <= messages.length
    && known.every((id, index) => messages[index]?.id === id)
}

/** Decide whether the request continues the live ACP session with fresh input or must rebuild it. */
export function planPrompt(
  conv: Conversation,
  system: string,
  messages: readonly RequestMessage[],
  provider: string,
): PromptPlan {
  const reusable = conv.sessionId !== undefined
    && !conv.dirty
    && conv.purpose === MAIN_PURPOSE
    && historyPrefixIntact(conv, system, messages)
  if (reusable) {
    const known = conv.knownIds as string[]
    const input = pendingInput(messages.slice(known.length), message => isOwnMessage(message, provider, conv.issuedIds))
    if (input.length > 0) return { rebuild: false, history: [], input }
  }
  let cut = messages.length
  while (cut > 0) {
    const role = messages[cut - 1]?.role
    if (role !== 'user' && role !== 'developer' && role !== 'system') break
    cut--
  }
  return { rebuild: true, history: messages.slice(0, cut), input: messages.slice(cut) }
}

/** One MCP endpoint advertised to agy for a new or resumed ACP session. */
export interface McpServerEntry {
  type: 'http'
  name: string
  url: string
  headers: { name: string; value: string }[]
}

/** What one bridge mount contributes to `session/new` or `session/load`. */
export interface BridgeMount {
  mcpServers: McpServerEntry[]
  systemAppend: string
  listener: AcpSessionListener
}

/** Runtime state the bridge mount needs but does not own. */
export interface BridgeMountPort {
  bridgeUrl: string
  engineMode?: EngineMode
  promptCloak?: boolean
  system: string
  toolContracts: string
  userHome?: string
  registerTenant(tenantKey: string, conv: Conversation): void
  observeConfigOptions(options: AcpConfigOption[]): void
  permission(request: AcpPermissionRequest): AcpPermissionOutcome | undefined
  warn(message: string): void
}

/** Reserve the conversation's MCP tenant and build the listener pair both `session/new` and `session/load` install. */
export function mountBridge(conv: Conversation, port: BridgeMountPort): BridgeMount {
  const attachMcp = conv.advertisedTools.length > 0 || conv.purpose === MAIN_PURPOSE
  const tenantKey = attachMcp ? randomBytes(16).toString('hex') : undefined
  const tenantSecret = tenantKey !== undefined ? randomBytes(24).toString('hex') : undefined
  const mcpServers: McpServerEntry[] = tenantKey !== undefined && tenantSecret !== undefined
    ? [{ type: 'http', name: MCP_SERVER_NAME, url: `${port.bridgeUrl}/${tenantKey}`, headers: [{ name: 'Authorization', value: `Bearer ${tenantSecret}` }] }]
    : []
  conv.tenantKey = tenantKey
  conv.tenantSecret = tenantSecret
  if (tenantKey !== undefined) port.registerTenant(tenantKey, conv)
  const listener: AcpSessionListener = {
    onUpdate: (update) => {
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        conv.configOptions = update.configOptions
        port.observeConfigOptions(update.configOptions)
      }
      if (recordReportedToolCall(conv, update) === 'conflict') {
        port.warn(`antigravity-acp: agent reported conflicting identity for tool call ${String(update.toolCallId)}`)
      }
      conv.turn?.onUpdate(update)
    },
    onPermission: request => port.permission(request),
  }
  const mode = port.engineMode ?? conv.engineMode ?? 'bridge'
  const cloak = port.promptCloak ?? conv.promptCloak ?? false
  const systemAppend = mode === 'native'
    ? nativeBridgeSystemPrompt(port.system, port.toolContracts, conv.sessionCwd, cloak, port.userHome)
    : bridgeSystemPrompt(port.system, port.toolContracts, cloak)
  return { mcpServers, systemAppend, listener }
}

/** Drop a conversation's bridge attachment after `session/new` or `session/load` failed. */
export function detachBridge(conv: Conversation, releaseTenant: (conv: Conversation) => void): void {
  releaseTenant(conv)
  conv.tenantKey = undefined
  conv.tenantSecret = undefined
  conv.advertisedTools = []
  conv.advertisedToolNames.clear()
  conv.knownTools.clear()
}

/** Runtime hooks the model/effort selection needs. */
export interface SelectionPort {
  selectableEfforts(model: string): readonly Effort[]
  fail(error: unknown): Error
}

const CONFIG_CONFIRM_ATTEMPTS = 2

function configOption(options: readonly AcpConfigOption[], kind: string): AcpConfigOption | undefined {
  return options.find(o => o.id === kind || o.category === kind)
}

function reportedValue(option: AcpConfigOption | undefined, cached: string | undefined): string | undefined {
  return option?.currentValue !== undefined ? option.currentValue : cached
}

async function confirmConfigOption(
  conv: Conversation,
  proc: AcpProcess,
  sessionId: string,
  kind: string,
  target: string,
  cached: string | undefined,
  configId: string,
  port: SelectionPort,
): Promise<boolean> {
  if (reportedValue(configOption(conv.configOptions, kind), cached) === target) return false
  let option = configOption(conv.configOptions, kind)
  let id = option?.id ?? configId
  for (let attempt = 0; attempt < CONFIG_CONFIRM_ATTEMPTS; attempt++) {
    conv.configOptions = await proc.setConfigOption(sessionId, id, target).catch((error: unknown) => { throw port.fail(error) })
    option = configOption(conv.configOptions, kind)
    if (option?.currentValue === undefined || option.currentValue === target) return true
    if (option?.id !== undefined) id = option.id
  }
  const actual = option?.currentValue === undefined ? 'undefined' : option.currentValue
  throw new LlmError(
    labeled('INVALID_MODEL_CONFIG', `Antigravity kept ${kind} at "${actual}" after switching to "${target}"`),
    'INVALID_MODEL_CONFIG',
  )
}

/** Point the ACP session at the requested model and reasoning level. */
export async function applyModelAndEffort(
  conv: Conversation,
  proc: AcpProcess,
  model: string,
  effort: Effort,
  port: SelectionPort,
): Promise<boolean> {
  const sessionId = conv.sessionId as string
  const modelOption = configOption(conv.configOptions, 'model')
  if (modelOption?.options !== undefined && !modelOption.options.some(o => o.value === model)) {
    throw new LlmError(labeled('UNKNOWN_MODEL', `Antigravity does not offer model "${model}" to this account; available: ${modelOption.options.map(o => o.value).join(', ')}`), 'UNKNOWN_MODEL')
  }
  const modelSwitched = await confirmConfigOption(conv, proc, sessionId, 'model', model, conv.model, modelOption?.id ?? 'model', port)
  const levelOption = configOption(conv.configOptions, 'thought_level')
  const selectable = port.selectableEfforts(model)
  let levelSwitched = false
  let effectiveEffort = effort
  if (selectable.length > 0 && levelOption !== undefined) {
    const offered = levelOption.options
      ?.map(o => o.value)
      .filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v)) ?? []
    effectiveEffort = offered.length > 0 && !offered.includes(effort)
      ? nearestEffort(effort, offered)
      : effort
    levelSwitched = await confirmConfigOption(conv, proc, sessionId, 'thought_level', effectiveEffort, conv.effort, levelOption.id, port)
  }
  conv.model = model
  conv.effort = effectiveEffort
  return modelSwitched || levelSwitched
}
