# Prime Agent 0.9.8 fork notes for pi-antigravity-acp 0.6.0

This directory is a local compatibility fork of `pi-antigravity-acp` 0.6.0 from
`lili-luo/pi-extension-bundle` for the frozen Prime Agent 0.9.8 runtime.

## Changes vs upstream 0.6.0

1. **Prime Agent config paths** (`src/config.ts` / `lib/config.js`)
   - `getPiAgentDir()` now prefers `PRIME_AGENT_CODING_AGENT_DIR` (falling back to
     `PI_CODING_AGENT_DIR`) and defaults to `~/.prime/agent` instead of `~/.pi/agent`.
   - Config file: `~/.prime/agent/antigravity-acp.json`.
   - Plugin home: `~/.prime/agent/antigravity-acp`.

2. **Prime Agent 0.9.8 `pi-ai` missing exports** (`src/pi18-compat.ts` / `lib/pi18-compat.js`,
   `src/pi-bridge.ts` / `lib/pi-bridge.js`)
   - Prime Agent bundles an older `@earendil-works/pi-ai` that does not export
     `getCurrentSystemPrompt`, `getCurrentTools`, `getSystemMessageText`,
     `parseToolCallArguments`, or `renderSystemMessageUpdate`.
   - These pure helpers were copied/implemented from `@earendil-works/pi-ai` 1.8.0
     semantics into `pi18-compat` so the extension loads on 0.9.8.

3. **agy 1.6.1 generic MCP calls** (`src/tool-bridge.ts` / `lib/tool-bridge.js`)
   - agy 1.6.1 issues `call_mcp_tool` with `rawInput` / `args`
     `{ ServerName, ToolName, Arguments }` instead of named `mcp_pi_*` tools.
   - `extractMcpIdentity()` now also reads `ServerName` / `ToolName` from those
     generic MCP call arguments, fixing the previous permission rejection
     `Antigravity MCP tool call refused (call_mcp_tool: unknown MCP server (none))`.

4. **Native 512K context window** (`src/preflight.ts` / `lib/preflight.js`)
   - agy 1.6.1's native default context window is 512K (no unlock patch).
   - The stale `LOCKED_CONTEXT_WINDOW` ceiling was raised from 256_000 to 512_000;
     the config also explicitly sets `contextWindow: 512000`.
   - `autoPatch: false`; no binary patch and no context unlock are performed.

5. **Process-level shared `AntigravityRuntime` singleton** (`src/index.ts` / `lib/index.js`,
   `src/pi-bridge.ts` / `lib/pi-bridge.js`, `src/runtime.ts` / `lib/runtime.js`)
   - In Prime Agent 0.9.8, spawned RLM subagents run inside the same Node worker process
     and share `_modelRegistry`. Previously each extension load created a separate
     `AntigravityRuntime` and overwrote `registerProvider('antigravity', ...)`, routing
     in-flight tool results to the wrong runtime and leaving orphaned ACP workers looping
     on `pi_await_result`.
   - `index` now shares one runtime per `(configPath, home, provider)` via
     `globalThis[Symbol.for('pi-antigravity-acp.sharedRuntimes')]`, fans out
     `onModelsChanged` / `isSubagentSession`, restricts `fallbackSessionId` / `fallbackCwd`
     to single-bridge state, and only calls `runtime.dispose()` when the last bridge exits.
   - Child `session_shutdown` calls `runtime.releaseHostSession(sessionId)` to persist or
     cancel/close only that child's conversations without disturbing parent or sibling turns.

6. **Merge-on-write `session-index.json`** (`src/session-store.ts` / `lib/session-store.js`)
   - `get()` reloads when file `size:mtimeMs` changes.
   - `save()` / `forget()` take a short best-effort lockfile, re-read disk entries, mutate
     only the target key (avoiding overwrites and resurrection of forgotten entries), and
     write atomically with a random tmp file plus brief Windows rename retries.

7. **Per-process `acp-<pid>.log`** (`src/accounts.ts` / `lib/accounts.js`,
   `src/runtime.ts` / `lib/runtime.js`)
   - Changed `--log-file` from `acp.log` to `acp-${process.pid}.log` so concurrent Prime
     Agent processes do not interleave or truncate each other's front logs.

## Intended live configuration

See `~/.prime/agent/antigravity-acp.json`:
- `provider: "antigravity"`
- `command: "C:/Users/nkanf/AppData/Local/agy/bin/agy.exe"`
- `engineMode: "bridge"` (Prime Agent tools exposed over loopback MCP bridge)
- `autoPatch: false`
- `promptCloak: true` (trial-account prompt-fingerprint risk mitigation; measured
  ~2.9K extra input tokens on the first uncached request, then prompt cache reuse)
- `quotaSource: "cli"` (quota via `agy` CLI, not CloudCode OAuth token reading)
- one system account `default`
- `contextWindow: 512000`, `defaultEffort: "high"`

## Powertools statistics

Agy Powertools can count these sessions by adding the isolated agy data directory
(which contains `conversations/`) to Powertools settings `extraAcpDirs`:

`C:/Users/nkanf/.prime/agent/antigravity-acp/agy`

This is configured in
`C:/Users/nkanf/.gemini/antigravity/plugin_data/agy-powertools/settings.json`.

## Not changed

- Prime Agent core installation / `models.json` / CPA.
- `agy` binary.
- Upstream extension's native-mode filtering (only bridge mode is used here).
