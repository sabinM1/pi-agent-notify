import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.env.AGENT_NOTIFY_URL ?? "http://localhost:8881";
const PROBE_MS = 1500;
const PROBE_TTL_MS = 30_000;
const TTS_MAX = 4000;

// Local store mirrors the agent-notify server's message stream so the polling
// tools keep working when no server is running.
const STORE_DIR = join(homedir(), ".pi", "agent", "notify");
const STORE_FILE = join(STORE_DIR, "messages.jsonl");

const TYPES = ["question", "permission", "done", "error", "status", "waiting", "review", "message", "image"] as const;
type NotifyType = (typeof TYPES)[number];

const SOUNDS = {
  done: "Windows Notify System Generic.wav",
  error: "Windows Critical Stop.wav",
  question: "Windows Notify Email.wav",
  permission: "Windows Notify Messaging.wav",
  status: "Windows Ding.wav",
  waiting: "Windows Balloon.wav",
  review: "Windows Notify Calendar.wav",
  message: "Windows Notify.wav",
  image: "Windows Notify System Generic.wav",
} satisfies Record<NotifyType, string>;

const EMOJI = {
  done: "✅", error: "❌", question: "❓", permission: "🔐", status: "📡",
  waiting: "⏳", review: "👁️", message: "💬", image: "🖼️",
} satisfies Record<NotifyType, string>;

// Console header in the server's own order: emoji, type, project, agent, recipient, model, voice.
function describe(type: NotifyType, m: Omit<StoredMessage, "id" | "type" | "message" | "source" | "header" | "createdAt">): string {
  const tags: string[] = [`${EMOJI[type]} ${type.toUpperCase()}`];
  if (m.project) tags.push(`📂 ${m.project}`);
  const role = m.agentRole ?? "";
  const number = m.agentNumber == null ? "" : `#${m.agentNumber}`;
  const agent = [role, number].filter(Boolean).join(" ");
  if (agent) tags.push(`🤖 ${agent}`);
  if (m.to) tags.push(`→ ${m.to}`);
  if (m.model) tags.push(`🧠 ${m.model}`);
  if (m.voice) tags.push(`🗣️ ${m.voice}`);
  return tags.join(" ");
}

// Values reach PowerShell through env vars: no quoting or escaping surface.
const SPEECH_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "if ($env:AN_SOUND -and (Test-Path -LiteralPath $env:AN_SOUND)) {",
  "  (New-Object System.Media.SoundPlayer $env:AN_SOUND).PlaySync()",
  "}",
  "if ($env:AN_TEXT) {",
  "  Add-Type -AssemblyName System.Speech",
  "  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
  "  if ($env:AN_VOICE) { try { $s.SelectVoice($env:AN_VOICE) } catch {} }",
  "  $s.Speak($env:AN_TEXT)",
  "  $s.Dispose()",
  "}",
].join("\n");

type StoredMessage = {
  id: number;
  type: string;
  message: string;
  source: string;
  header: string;
  project: string | null;
  agentRole?: string | null;
  agentNumber?: number | null;
  model?: string | null;
  voice?: string | null;
  to?: string | null;
  responseTo?: number | null;
  image?: string | null;
  createdAt: string;
  refId?: number;
};

// Union of every argument the tools accept; each tool passes a subset.
type ToolArgs = {
  type?: string;
  message?: string;
  model?: string;
  workspaceDir?: string;
  agentRole?: string;
  agentNumber?: number;
  voice?: string;
  to?: string;
  response_to?: number;
  image?: string;
  since_id?: number;
  limit?: number;
  project?: string;
  id?: number;
};

// Fields every reply exposes; a server reply carries the rest untouched.
type Reply = { id?: number; mode?: string; error?: string };

let store: StoredMessage[] | null = null;
let probe = { at: 0, ok: false };

function loadStore(): StoredMessage[] {
  if (store) return store;
  const loaded: StoredMessage[] = [];
  if (existsSync(STORE_FILE)) {
    for (const line of readFileSync(STORE_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        loaded.push(JSON.parse(line) as StoredMessage);
      } catch {
        // torn last line after a crash: ignore
      }
    }
  }
  store = loaded;
  return store;
}

function add(entry: Omit<StoredMessage, "id" | "createdAt">): StoredMessage {
  const list = loadStore();
  const id = list.reduce((max, m) => Math.max(max, m.id), 0) + 1;
  const full: StoredMessage = { id, createdAt: new Date().toISOString(), ...entry };
  mkdirSync(STORE_DIR, { recursive: true });
  appendFileSync(STORE_FILE, `${JSON.stringify(full)}\n`);
  list.push(full);
  return full;
}

// Sequential playback: notifications never overlap, but the tool returns at once.
let chain: Promise<void> = Promise.resolve();
let queueLength = 0;

function play(sound: string, text: string, voice: string | undefined, onDone: () => void) {
  queueLength++;
  const run = () =>
    new Promise<void>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, AN_TEXT: text.slice(0, TTS_MAX) };
      env.AN_SOUND = join(process.env.SystemRoot ?? "C:\\Windows", "Media", sound);
      if (voice) env.AN_VOICE = voice;
      const child = spawn("powershell", [
        "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", SPEECH_SCRIPT,
      ], { stdio: "ignore", windowsHide: true, env });
      const finish = () => {
        queueLength--;
        onDone();
        resolve();
      };
      child.on("close", finish);
      child.on("error", finish);
    });
  chain = chain.then(run, run);
}

async function serverAvailable(): Promise<boolean> {
  if (Date.now() - probe.at < PROBE_TTL_MS) return probe.ok;
  try {
    await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(PROBE_MS) });
    probe = { at: Date.now(), ok: true };
  } catch {
    probe = { at: Date.now(), ok: false };
  }
  return probe.ok;
}

async function http(path: string): Promise<Reply> {
  const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(8000) });
  const raw = await res.text();
  let parsed: Reply = {};
  try {
    parsed = JSON.parse(raw) as Reply;
  } catch {
    throw new Error(`agent-notify ${res.status} on ${path}: ${raw.slice(0, 200) || "(empty reply)"}`);
  }
  if (!res.ok) throw new Error(parsed.error ?? `agent-notify ${res.status} on ${path}`);
  return parsed;
}

function query(params: ToolArgs): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    usp.set(key, String(value));
  }
  return usp.toString();
}

function localNotify(type: NotifyType, args: ToolArgs): Reply {
  const message = args.message ?? "";
  const workspaceDir = args.workspaceDir ?? process.cwd();
  const project = workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? null;
  const agentRole = args.agentRole ?? null;
  const agentNumber = args.agentNumber ?? null;
  const model = args.model ?? process.env.PI_MODEL ?? null;
  const voice = args.voice ?? null;
  const to = args.to ?? null;
  const responseTo = args.response_to ?? null;
  const image = args.image ?? null;

  const header = describe(type, { project, agentRole, agentNumber, to, model, voice });
  const stored = add({
    type, message, source: "agent", header, project, agentRole, agentNumber, model, voice, to, responseTo, image,
  });

  const spoken: string[] = [type];
  if (project) spoken.push(project);
  if (agentRole) spoken.push(agentRole);
  if (agentNumber !== null) spoken.push(`Agent ${agentNumber === 0 ? "Zero" : agentNumber}`);
  spoken.push(message);

  play(SOUNDS[type], spoken.join(". "), voice ?? undefined, () => {
    add({ type: "played", message: "", source: "system", header, project: null, refId: stored.id });
  });

  return { id: stored.id, mode: "local" };
}

async function notify(args: ToolArgs): Promise<Reply> {
  const type = args.type ?? "";
  const message = args.message ?? "";
  if ((TYPES as readonly string[]).includes(type) === false) {
    throw new Error(`Unknown notification type: ${type || "(none)"}. Valid types: ${TYPES.join(", ")}`);
  }
  const named = type as NotifyType;
  if (!message) throw new Error("message is required");

  if ((await serverAvailable()) === false) return localNotify(named, args);

  const params: ToolArgs = { ...args, type: named, message };
  if (!params.workspaceDir) params.workspaceDir = process.cwd();
  if (!params.model) params.model = process.env.PI_MODEL;
  return http(`/notify/agent?${query(params)}`);
}

function localMessages(args: ToolArgs) {
  const since = args.since_id ?? 0;
  const limit = args.limit ?? 50;
  const list = loadStore();
  let results = list.filter((m) => m.id > since && m.type !== "played");
  if (args.type !== undefined) results = results.filter((m) => m.type === args.type);
  if (args.to !== undefined) results = results.filter((m) => m.to === args.to);
  if (args.project !== undefined) results = results.filter((m) => m.project === args.project);
  if (args.model !== undefined) results = results.filter((m) => m.model === args.model);
  if (args.agentNumber !== undefined) results = results.filter((m) => m.agentNumber === args.agentNumber);
  if (args.response_to !== undefined) results = results.filter((m) => m.responseTo === args.response_to);
  return {
    messages: results.slice(-limit),
    latest_id: latestId(list),
    last_played_id: lastPlayedId(list),
    muted: false,
    mode: "local",
  };
}

function latestId(list: StoredMessage[]): number {
  return list.reduce((max, m) => Math.max(max, m.id), 0);
}

function lastPlayedId(list: StoredMessage[]): number {
  return list.reduce((max, m) => Math.max(max, m.refId ?? 0), 0);
}

function localStatus(args: ToolArgs) {
  const since = args.since_id ?? 0;
  const list = loadStore();
  const played = new Set(list.filter((m) => m.type === "played").map((m) => m.refId));
  const agents = new Map<string, object>();
  for (const m of list) {
    if (m.id <= since || m.source !== "agent") continue;
    const key = `${m.project ?? ""}|${m.agentRole ?? ""}|${m.agentNumber ?? ""}`;
    agents.set(key, {
      project: m.project, agentRole: m.agentRole ?? null, agentNumber: m.agentNumber ?? null,
      model: m.model ?? null, voice: m.voice ?? null, to: m.to ?? null,
      latestId: m.id, played: played.has(m.id),
    });
  }
  return {
    latest_id: latestId(list),
    last_played_id: lastPlayedId(list),
    muted: false,
    has_new: latestId(list) > since,
    queue_length: queueLength,
    agents: [...agents.values()],
    mode: "local",
  };
}

function localResponses(args: ToolArgs, observed: boolean) {
  const id = args.id ?? 0;
  const list = loadStore();
  const replies = list.filter((m) => m.responseTo === id && m.id > id);
  if (observed === false) return { n: replies.length, mode: "local" };
  const played = new Set(list.filter((m) => m.type === "played").map((m) => m.refId));
  return { n: replies.filter((m) => played.has(m.id)).length, mode: "local" };
}

function textLine(line: string) {
  return { content: [{ type: "text" as const, text: line }], details: undefined };
}

function textJson<T>(data: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], details: undefined };
}

// Tools read either a server reply or a local report; both carry undefined-safe fields.
async function read(serverPath: string, local: () => unknown): Promise<unknown> {
  if (await serverAvailable()) return http(serverPath);
  return local();
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "notify",
    label: "Notify",
    description: [
      "Send an audio notification with TTS to alert the operator. Fires immediately; audio plays in a queue.",
      "Notify BEFORE requests that need user approval (type=permission) and before code/file reviews",
      "that need review (type=review) — the audio alert must play before the dialog appears; also",
      "after completing tasks (type=done), when asking the operator a question (type=question), during",
      "long operations (type=status), on errors (type=error), and while waiting for processes",
      "(type=waiting). Do NOT notify for purely informational work (reading files, explaining code,",
      "simple Q&A) or short patches. Pass workspaceDir when known (defaults to cwd) and model from a",
      "fresh `echo $PI_MODEL` (defaults to $PI_MODEL). Plays through the agent-notify server when one",
      "is reachable, otherwise locally: Windows system sounds plus System.Speech TTS.",
    ].join(" "),
    parameters: Type.Object({
      type: Type.String({ description: "Notification type: question, permission, done, error, status, waiting, review, message, image" }),
      message: Type.String({ description: "Message to vocalize via TTS — concise, specific; never contains a file path for type=image (it would be spoken aloud)" }),
      model: Type.Optional(Type.String({ description: "Model identifier, defaults to $PI_MODEL. Use the fresh value verbatim, never a cached or corrected name." })),
      workspaceDir: Type.Optional(Type.String({ description: "Full project path, identifies the project in the notify dashboard. Defaults to the session cwd." })),
      agentRole: Type.Optional(Type.String({ description: "Agent role name (e.g. 'Coder', 'Reviewer')" })),
      agentNumber: Type.Optional(Type.Number({ description: "Agent number (0 is the coordinator)" })),
      voice: Type.Optional(Type.String({ description: "Override TTS voice; must be an installed Windows or macOS voice name" })),
      to: Type.Optional(Type.String({ description: "Agent role or name this message is directed to" })),
      response_to: Type.Optional(Type.Number({ description: "Message ID this is a reply to" })),
      image: Type.Optional(Type.String({ description: "Absolute path to an image to display inline in the terminal. macOS/iTerm2 servers only; on Windows the path is recorded but not shown. The path belongs ONLY here — never in message." })),
    }),
    async execute(_toolCallId, params) {
      try {
        const result = await notify(params);
        const suffix = result.mode === "local" ? " (local audio)" : "";
        return textLine(`Notification sent${suffix} (id: ${String(result.id)}). Type: ${params.type}, Message: "${params.message}"`);
      } catch (error) {
        return textLine(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "get_messages",
    label: "Get Messages",
    description: "Pull recent notifications from the agent-notify message stream (server, or the local store when no server is running)",
    parameters: Type.Object({
      since_id: Type.Optional(Type.Number({ description: "Return only messages with id greater than this. Use 0 for initial fetch." })),
      limit: Type.Optional(Type.Number({ description: "Max messages to return (default 50)" })),
      type: Type.Optional(Type.String({ description: "Filter by notification type" })),
      to: Type.Optional(Type.String({ description: "Filter messages directed to this agent" })),
      project: Type.Optional(Type.String({ description: "Filter by project name" })),
      model: Type.Optional(Type.String({ description: "Filter by model identifier" })),
    }),
    async execute(_toolCallId, params) {
      try {
        return textJson(await read(`/messages?${query(params)}`, () => localMessages(params)));
      } catch (error) {
        return textLine(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "check_message_status",
    label: "Check Status",
    description: "Check notification playback status — latest_id, last_played_id, has_new, queue_length, and agent activity",
    parameters: Type.Object({
      since_id: Type.Optional(Type.Number({ description: "Check for messages newer than this ID" })),
    }),
    async execute(_toolCallId, params) {
      try {
        return textJson(await read(`/messages/status?${query(params)}`, () => localStatus(params)));
      } catch (error) {
        return textLine(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "check_responses_available",
    label: "Check Responses Available",
    description: "Check if any responses have been sent to a specific message ID",
    parameters: Type.Object({
      id: Type.Number({ description: "The message ID to check for responses to" }),
    }),
    async execute(_toolCallId, params) {
      try {
        return textJson(await read(`/responses/available/for/id/${params.id}`, () => localResponses(params, false)));
      } catch (error) {
        return textLine(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "check_responses_observed",
    label: "Check Responses Observed",
    description: "Check if responses to a message have been heard by the human (audio played)",
    parameters: Type.Object({
      id: Type.Number({ description: "The message ID to check for observed responses to" }),
    }),
    async execute(_toolCallId, params) {
      try {
        return textJson(await read(`/responses/observed/for/id/${params.id}`, () => localResponses(params, true)));
      } catch (error) {
        return textLine(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
}
