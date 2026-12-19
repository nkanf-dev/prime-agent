# pi-antigravity-acp

Pi Coding Agent (`>= 1.7.0`) extension provider driving Google Antigravity CLI (`agy acp`) over ACP v1 JSON-RPC, featuring default `native` workspace mode, default `cli` quota inspection (`agy -p /usage`), 5-level reasoning efforts (`low` / `medium` / `high` / `xhigh` / `max`), loopback MCP tool bridging with optional prompt cloaking, multi-account weighted failover, and in-stream anti-degrade automatic rerolling.

> **Disclaimer & Risk Notice**
> Using third-party wrappers or automated multi-account rotation against upstream Antigravity / Google Cloud Code endpoints may conflict with provider Terms of Service or trigger automated account verification (`VALIDATION_REQUIRED`). In `bridge` mode, `promptCloak` defaults to `true` (toggleable via `/agy cloak`); in the default `native` mode, `agy` runs unmodified without cloaking. Use dedicated test or non-critical accounts, inspect `/agy quota` if prompted to verify, and comply with applicable terms.

## Requirements

- **Pi Coding Agent** `>= 1.7.0` (`@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` provided as peer dependencies by the host Pi runtime)
- **Node.js** `>= 22.19` (macOS, Linux, Windows)
- **Antigravity CLI (`agy`)** `>= 1.4.12` (recommended `>= 1.5.2`) installed on `PATH` (or configured via `command`) and authenticated via `agy` or `/agy accounts login`

## Installation

### Local / Direct Extension Path

```sh
pi install ./pi-antigravity-acp
# or test once without installing:
pi -e ./pi-antigravity-acp
```

### From Git Bundle (`pi-extension-bundle`)

```sh
pi install git:github.com/lili-luo/pi-extension-bundle
```

`lib/` is prebuilt and committed, so `pi install` requires zero build step. To load only `pi-antigravity-acp` from the bundle repository, narrow `packages[].extensions` in `~/.pi/agent/settings.json`.

## Models

Registered under provider id `antigravity` (API `antigravity-acp`, placeholder key pre-configured so `/login` is not required). Default fallback catalog before the first ACP / Cloud Code discovery:

| Model ID | Reasoning Efforts | Context Window |
| --- | --- | --- |
| `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | 256K (1M unlocked) |
| `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` | 256K (1M unlocked) |
| `gemini-4-carbon` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `claude-opus-5-5` | `low`, `medium`, `high`, `max` | 256K (1M unlocked) |
| `claude-sonnet-5-5` | `low`, `medium`, `high`, `max` | 256K (1M unlocked) |

Live ACP `session/new` and Cloud Code `fetchAvailableModels` discovery expose additional account-entitled families (such as `gemini-4-argon`, `gemini-3.8-flash`, or fixed-effort `gpt-oss-120b-medium` at `131,072`) and fold legacy split-effort cache entries (`gemini-4-hydrogen-xhigh` -> `gemini-4-hydrogen` with `xhigh`). Requested thinking levels snap cleanly to each session's offered `thought_level` options. Model aliases can be customized via `modelDisplayNames` in config without changing canonical route IDs.

## Engine Modes: `native` vs `bridge`

- **`native` (default)**: Spawns `agy acp` directly inside the Pi session working directory (`cwd`) with `clientInfo.name = "pi-coding-agent"` (no `--agent` or `--override_user_agent_name`), cleaning any stale `pi-bridge` files from isolated homes. Antigravity executes its native workspace tools (`read_file`, `edit_file`, `write_file`, `run_command`) while overlapping Pi built-in tools (`read`, `write`, `edit`, `bash`, `find`, `grep`, `ls`) are filtered out and all custom/extension/MCP tools remain mounted on MCP (`mcp_pi_<name>`, `pi_call_tool`, `pi_await_result`) under `workspace-write` / sandbox controls. Isolated sandbox accounts also receive real OS `$HOME` guidance (`userHome`), and prompts stay uncloaked (`promptCloak` is inactive in `native` mode).
- **`bridge`**: Spawns `agy acp --agent pi-bridge` (`clientInfo.name = "antigravity"` and `--override_user_agent_name antigravity`) inside an isolated workspace with built-in CLI tools disabled. Every Pi tool executes on the Pi side over the loopback HTTP MCP bridge with 9.6 KB page-bounded output formatting, long-running relay support (`85s` default), and optional prompt cloaking (`promptCloak: true` by default).

Switch live without restarting Pi via `/agy mode native` or `/agy mode bridge`.

## `/agy` Slash Commands

Running `/agy` with no arguments opens an interactive selection menu in the Pi TUI. Subcommands also work directly:

| Command | Purpose |
| --- | --- |
| `/agy status` | Show runtime state, mode, cloak, quota source, binary/unlock status, models, session route health, and account pool |
| `/agy quota [--force] [account]` | Inspect `agy /usage` (`cli` default) or Cloud Code quota buckets, reset times, and Google verification links |
| `/agy quota-source [cli \| cloudcode]` | Switch quota query source live (`cli` runs `agy -p /usage` only; `cloudcode` reads OAuth credentials against Cloud Code PA) |
| `/agy quota-rotate [0..50 \| off]` | Set proactive quota rotation threshold (`5` default; switches to another healthy account whenever active weekly or 5-hour window drops to/below threshold; `0`/`off` switches only on exhaustion) |
| `/agy mode [native \| bridge]` | Switch ACP engine mode live (`native` default) |
| `/agy cloak [on \| off]` | Toggle bridge prompt cloaking (`on` default; applies in `bridge` mode only) |
| `/agy effort [low \| medium \| high \| xhigh \| max]` | Set default reasoning effort |
| `/agy context [0 \| 256k \| 512k \| 1m]` | Override declared model context window (`0` = auto) |
| `/agy degrade [off \| truncation \| strict]` | Set anti-degrade intervention level (`truncation` default; `strict` rerolls on any degraded verdict) |
| `/agy accounts list` | List configured accounts, cooldowns, priorities, and usage totals |
| `/agy accounts add [id] [label]` | Add an isolated sandboxed account directory and optional login prompt |
| `/agy accounts login <id> [code]` | Start or complete `agy acp --login` OAuth flow for an account |
| `/agy accounts enable\|disable <id>` | Toggle traffic eligibility for an account |
| `/agy accounts remove <id>` | Remove an account from configuration (never deletes files on disk) |
| `/agy accounts priority <id> <prio> [weight]` | Set priority tier (`1..999`, lower preferred) and weight (`1..100`) |
| `/agy accounts proxy <id> <url \| clear>` | Set or clear per-account `HTTP(S)_PROXY` / `ALL_PROXY` env |
| `/agy accounts import-dsh` | Import non-system accounts from an existing `~/.dsh` installation |
| `/agy refresh` | Re-read account emails, quotas (when `quotaSource` is `cloudcode`), and available model catalog |
| `/agy patch` | Verify and apply the optional 1M context unlock script (`agy-patch.py`) |

Footer status (`agy: <mode> · <effort>`) automatically renders while an `antigravity` model is selected.

## Configuration & File Locations

- **Config file**: `~/.pi/agent/antigravity-acp.json` (override with `PI_ANTIGRAVITY_ACP_CONFIG`)
- **Plugin home / cache / sandboxes**: `~/.pi/agent/antigravity-acp` (override with `PI_ANTIGRAVITY_ACP_HOME`; defaults relative to `PI_CODING_AGENT_DIR` when set)
- **Context unlock script**: looks for `patchScript`, then `~/.pi/agent/antigravity-acp/tools/agy-patch.py`, then `~/.gemini/antigravity/tools/agy-patch.py`

Example `~/.pi/agent/antigravity-acp.json`:

```json
{
  "configVersion": 2,
  "provider": "antigravity",
  "engineMode": "native",
  "promptCloak": true,
  "quotaSource": "cli",
  "quotaSwitchThreshold": 5,
  "defaultEffort": "high",
  "degradeAction": "truncation",
  "idleSessionTtlMs": 480000,
  "subagentSessionTtlMs": 45000,
  "idleProcessTtlMs": 180000,
  "fastDecodeWallTps": {
    "hydrogen": 330,
    "neon": 175,
    "carbon": 130,
    "argon": 120
  },
  "autoPatch": true,
  "accounts": [
    {
      "id": "default",
      "system": true,
      "enabled": true,
      "priority": 1,
      "weight": 1
    }
  ]
}
```

## Anti-Degrade In-Stream Reroll & Lifecycle

For Gemini 4 flagship (`hydrogen`, `neon`, `carbon`, `argon`) turns running at `high`, `xhigh`, or `max` effort, the runtime reads real-time `gen_metadata` SQLite telemetry emitted by `agy` (and attaches provider `decodeMs` onto step usage). A step is flagged degraded on standalone `128K` `context_truncated` or `>= 2` distinct signals (comparing wall-clock tok/s against `fastDecodeWallTps` per family). When upstream matches the active `degradeAction` policy (`truncation` by default, or `strict`), the runtime suppresses leaked fallback text/tool calls and `createPiStreamSimple` performs an automatic in-stream retry (up to 4 retries with jittered 2s–15s backoff, abort-aware, only before visible output is emitted to Pi).

For multi-account pools, the scheduler tracks both weekly and 5-hour active quota windows, proactively rotates off low-quota accounts below `quotaSwitchThreshold` (default `5%`) while falling back when every account is below reserve, weights same-tier round-robin by remaining quota, and polls signed-in accounts in the background with adaptive intervals (30s when `<= 15%`, immediate recheck once an exhausted window resets). Streamed `⚠ Individual quota reached… Resets in …` notices are intercepted across chunks without leaking into the transcript, parked for the exact stated reset duration, and failed over automatically — including post-reasoning fast retryable failover (`providerRetryAfterMs: 100`) handled transparently inside `createPiStreamSimple`. Terminal `⚠ RESOURCE_EXHAUSTED` notices map to `RATE_LIMIT` / `QUOTA` failover, refused MCP calls ending in zero output surface `PERMISSION_DENIED`, and extension boot reaps orphan `PPID=1` isolated ACP processes while `session_shutdown` awaits clean child exit.

## Development

```sh
npm run build      # Compiles src/*.ts -> lib/*.js (tsc if present, else Node stripTypeScriptTypes)
npm run typecheck  # Syntax/build check without relying on host peer installation
NODE_PATH=/path/to/pi-node_modules npm test
```

## License

[MIT](./LICENSE)
