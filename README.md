# pi-agent-notify

Pi Coding Agent extension that registers the `notify` / `get_messages` / `check_message_status` / `check_responses_*` tools.

Fork of [F1LT3R/pi-agent-notify](https://github.com/F1LT3R/pi-agent-notify). Upstream is a thin HTTP client for the [agent-notify](https://github.com/F1LT3R/agent-notify) **macOS** server; when no server is reachable every call fails on a dead `curl`. This fork keeps the server path and adds a local fallback so the tools work without a backend, on Windows as well.

## What changed from upstream

- **Local fallback.** Each tool probes `GET /health` on the configured server (cached 30 s). If nothing answers, audio is played locally and the message is written to a local store instead of failing.
- **Native audio on Windows.** `System.Media.SoundPlayer` for a per-type system WAV plus `System.Speech` TTS, run through PowerShell. Payload text reaches PowerShell through environment variables, never string interpolation.
- **Local message store** at `~/.pi/agent/notify/messages.jsonl`, in the server's own message shape, so `get_messages`, `check_message_status` and `check_responses_*` keep returning real data. Playback completion is recorded as `type: "played"` entries, which is what `check_responses_observed` counts.
- **Serialised audio queue.** Notifications never overlap, and the tool returns immediately — a call takes ~50 ms instead of blocking on the whole utterance.
- **HTTP instead of `curl`.** `fetch` with a timeout; non-2xx responses surface the server's `error` field; transport failures return `isError: true` rather than throwing.
- **`agentNumber: 0` is preserved.** Upstream used `if (args.agentNumber)`, which dropped `0` and broke the Agent Zero coordinator convention.
- **Defaults.** `workspaceDir` falls back to the session cwd and `model` to `$PI_MODEL`, so neither has to be repeated on every call.
- **Typechecking.** `tsconfig.json` plus dev dependencies; `npm run typecheck`.

## Tools registered

| Tool | Purpose |
|------|---------|
| `notify` | Fire a notification: `question`, `permission`, `review`, `done`, `status`, `waiting`, `error`, `message`, `image`. Audio plays BEFORE approval/review dialogs so the operator hears the alert before acting. |
| `get_messages` | Pull recent notifications from the message stream (filters: type, to, project, model, since_id). |
| `check_message_status` | Playback status: latest_id, last_played_id, has_new, queue_length, agents. |
| `check_responses_available` | Whether any responses were sent to a message ID. |
| `check_responses_observed` | Whether responses to a message ID were actually heard (audio played). |

The `notify` tool description carries the core notification contract (when to fire, fresh `$PI_MODEL` discovery, path-only `image` field). For the full policy — cadence heuristics, timing, examples — pair it with a `notify` skill in your Pi setup.

Every response includes `mode: "local"` when it came from the fallback and omits it when it came from a server.

## Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `AGENT_NOTIFY_URL` | `http://localhost:8881` | Base URL of an agent-notify server. Unreachable means the local fallback is used. |

## Platform support

| Feature | agent-notify server | Local fallback |
|---------|--------------------|----------------|
| Sound + TTS | macOS `say`, per-agent voices | Windows: system WAV + `System.Speech`. macOS/Linux: no local audio, the message is still stored. |
| `voice` override | Server voice map | Must be an installed Windows voice name |
| `image` inline display | iTerm2 | Recorded but not displayed |

## Install

From this fork:

```bash
pi install git:github.com/sabinM1/pi-agent-notify
```

Manual (managing `~/.pi/agent/extensions/` yourself):

```bash
git clone https://github.com/sabinM1/pi-agent-notify.git
cp pi-agent-notify/agent-notify.ts ~/.pi/agent/extensions/agent-notify.ts
```

Then `/reload` in Pi (or start a new session). Verify with `pi list`.

Do not install this alongside upstream `npm:pi-agent-notify` — both register the same five tool names.

Remove: `pi remove git:github.com/sabinM1/pi-agent-notify` (or delete the copy).

## Development

```bash
npm install
npm run typecheck
```

```
agent-notify.ts   the extension (single file, loaded by Pi)
package.json      npm packaging (pi.extensions entry)
tsconfig.json     typecheck config
```

## Related

- [F1LT3R/pi-agent-notify](https://github.com/F1LT3R/pi-agent-notify) — the upstream extension
- [agent-notify](https://github.com/F1LT3R/agent-notify) — the notification server
