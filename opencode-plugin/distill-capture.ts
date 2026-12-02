// distill-capture — writes project memory without waiting for the agent.
// Tool results are posted to /ingest immediately. A background pass turns
// those events into short facts. The next session starts with the index.

import { appendFileSync } from "node:fs"
import { join } from "node:path"

const MCP_URL = process.env.DISTILL_MEM_URL ?? "http://localhost:8181/mcp"
const REST_URL = MCP_URL.replace(/\/mcp\/?$/, "")
const OBSERVER_TIMEOUT_MS = 120_000
const NOISE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "ls",
  "file_search",
  "webfetch",
  "websearch",
])
const MIN_USER_MESSAGES = 2
const MAX_OBSERVATIONS = 6
const TRANSCRIPT_CHARS = 6000
/** A session is idle once no event carried its ID for this long. */
const IDLE_GRACE_MS = 120_000
const SWEEP_MS = 30_000
const DEBUG_LOG =
  process.env.DISTILL_CAPTURE_LOG ??
  join(process.env.HOME ?? "", ".local/share/opencode", "distill-capture.log")

/** The server enforces DISTILL_API_KEY on every route except /health. */
export function apiHeaders(base: Record<string, string> = {}): Record<string, string> {
  const key = process.env.DISTILL_API_KEY
  return key ? { ...base, "x-api-key": key } : { ...base }
}

function log(level: "INFO" | "ERROR", message: string): void {
  try {
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${level} ${message}\n`)
  } catch {
    // Diagnostics must never break capture.
  }
  if (level === "ERROR") console.error(`[distill-capture] ${message}`)
}

type PluginV2Context = {
  location: { directory: string }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
  session: {
    get(input: { sessionID: string }): Promise<any>
    context(input: { sessionID: string }): Promise<any[]>
    hook?(name: string, callback: (event: any) => void | Promise<void>): Promise<unknown>
    instructions?: {
      entry: {
        put(input: { sessionID: string; key: string; value: string }): Promise<void>
      }
    }
  }
  model?: { default(): any }
  experimental?: {
    generate?: {
      text(input: {
        model: { providerID: string; id: string }
        prompt: string
      }): Promise<{ text: string }>
    }
  }
  event: {
    subscribe(options?: {
      types?: string[]
      signal?: AbortSignal
    }): AsyncIterable<any>
  }
  tool?: {
    hook(name: string, callback: (event: any) => void): Promise<unknown>
  }
}

let rpcID = 0
let mcpSessionID: string | undefined
let initialized: Promise<void> | undefined

async function mcpCall(method: string, params?: object): Promise<any> {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: apiHeaders({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(mcpSessionID ? { "mcp-session-id": mcpSessionID } : {}),
    }),
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcID, method, params }),
  })
  const sessionHeader = response.headers.get("mcp-session-id")
  if (sessionHeader) mcpSessionID = sessionHeader
  const contentType = response.headers.get("content-type") ?? ""
  const body = await response.text()
  let payload: any = undefined
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue
      try {
        const parsed = JSON.parse(line.slice(5).trim())
        // Ignore server->client requests/notifications; keep the RPC response.
        if (parsed.result !== undefined || parsed.error !== undefined) payload = parsed
      } catch {
        // Partial SSE frame — the next data line carries the response.
      }
    }
  } else {
    payload = body ? JSON.parse(body) : {}
  }
  if (payload?.error) throw new Error(`distill-mem ${method}: ${JSON.stringify(payload.error)}`)
  return payload?.result
}

function ensureInitialized(): Promise<void> {
  initialized ??= (async () => {
    await mcpCall("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "opencode-distill-capture", version: "1.0.0" },
    })
    await mcpCall("notifications/initialized").catch(() => undefined)
  })()
  initialized.catch(() => {
    initialized = undefined
  })
  return initialized
}

async function distillRemember(args: {
  project: string
  name: string
  type: string
  observations: string[]
  importance?: number
}): Promise<void> {
  await ensureInitialized()
  await mcpCall("tools/call", { name: "remember", arguments: args })
}

function messageText(message: any): { role: string; text: string } {
  const role = message?.role ?? message?.info?.role ?? "?"
  const parts = message?.parts ?? message?.info?.parts ?? []
  const text = parts
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text as string)
    .join(" ")
  return { role, text }
}

function summarizeTranscript(messages: any[]): string {
  const lines = messages.map((m) => `${messageText(m).role}: ${messageText(m).text}`)
  const tail = lines.join("\n").slice(-TRANSCRIPT_CHARS)
  return tail
}

function parseObservations(text: string): string[] {
  const match = text.match(/\[[\s\S]*\]/)
  let parsed: unknown
  try {
    parsed = match ? JSON.parse(match[0]) : undefined
  } catch {
    parsed = undefined
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 300))
  }
  return text
    .split("\n")
    .map((line) => line.replace(/^[-*\d.\s]+/, "").trim())
    .filter((line) => line.length > 0)
    .map((line) => line.slice(0, 300))
}

async function captureSession(
  ctx: PluginV2Context,
  sessionID: string,
  inflight: Set<string>,
): Promise<void> {
  if (inflight.has(sessionID)) return
  inflight.add(sessionID)
  try {
    const storageKey = `captured/${sessionID}`
    if (await ctx.storage.get(storageKey)) {
      log("INFO", `skip ${sessionID}: already captured`)
      return
    }

    const session = await ctx.session.get({ sessionID })
    if (session?.parentID) {
      log("INFO", `skip ${sessionID}: subagent of ${session.parentID}`)
      return
    }

    const messages = await ctx.session.context({ sessionID })
    const userMessages = messages.filter((m) => messageText(m).role === "user").length
    log("INFO", `capturing ${sessionID}: ${messages.length} messages, ${userMessages} user`)
    if (userMessages < MIN_USER_MESSAGES) return

    const directory: string =
      session?.location?.directory ?? session?.directory ?? ctx.location.directory
    const project = projectName(directory)
    log("INFO", `project=${project} directory=${directory}`)
    const title: string = session?.title ?? "untitled session"
    const shortID = sessionID.replace(/[^a-zA-Z0-9]/g, "").slice(-8)
    const day = new Date().toISOString().slice(0, 10)
    const entityName = `session-${day}-${shortID}`

    let observations: string[] = []
    const model = resolveModel(session?.model ?? ctx.model?.default?.())
    try {
      const text = await generateObserverText(
        ctx,
        "Summarize this coding session for a project memory store. Return ONLY a JSON " +
          "array of up to 5 short strings, each one atomic fact worth remembering later " +
          "(goal, decisions, outcomes, follow-ups). Omit small talk and anything git " +
          "history would show.\n\nSession transcript (tail):\n" +
          summarizeTranscript(messages),
        model,
      )
      observations = parseObservations(text).slice(0, MAX_OBSERVATIONS)
    } catch (error) {
      log("ERROR", `summary generation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (observations.length === 0) {
      observations = [`Session "${title}" (${userMessages} user messages) ended without a summary.`]
    }
    observations.push(
      `Captured automatically from OpenCode session ${sessionID} ("${title}", ` +
        `${userMessages} user messages) on ${day}.`,
    )

    // Make sure the project entity exists, then record and relate the session.
    await distillRemember({ project, name: project, type: "project", importance: 1, observations: [] })
    await distillRemember({
      project,
      name: entityName,
      type: "session",
      importance: 0.5,
      observations,
    })
    await ensureInitialized()
    await mcpCall("tools/call", {
      name: "relate",
      arguments: { project, from: entityName, to: project, relation_type: "part_of" },
    })

    await ctx.storage.set(storageKey, { at: Date.now() })
    log("INFO", `stored ${entityName} for ${project} (${observations.length} observations)`)
  } catch (error) {
    log("ERROR", `capture failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    inflight.delete(sessionID)
  }
}

function projectName(directory?: string): string {
  if (!directory) return "unknown"
  return directory.split(/[\\/]/).filter(Boolean).pop() ?? "unknown"
}

/** `ctx.model.default()` wraps the model in `{data}`; a session carries a plain ref. */
function resolveModel(selected: any): { providerID: string; id: string } | undefined {
  const model = selected?.data ?? selected
  const id = model?.id ?? model?.modelID
  if (!model?.providerID || !id) return undefined
  return { providerID: model.providerID, id }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

let endpointRetryAt = 0
let endpointFallbackLogged = false

/** Ask distill-mem to run the prompt. `undefined` means the server has no LLM configured. */
async function serverObserverText(prompt: string): Promise<string | undefined> {
  if (Date.now() < endpointRetryAt) return undefined
  try {
    const response = await fetch(`${REST_URL}/llm/chat`, {
      method: "POST",
      headers: apiHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(OBSERVER_TIMEOUT_MS),
    })
    // 503 = the server has no observer endpoint; fall back quietly.
    if (response.status === 503) {
      endpointRetryAt = Date.now() + 5 * 60_000
      return undefined
    }
    if (!response.ok) throw new Error(`distill-mem llm ${response.status}`)
    const body = (await response.json()) as { text?: string }
    if (typeof body.text !== "string") throw new Error("distill-mem llm returned no text")
    return body.text
  } catch (error) {
    endpointRetryAt = Date.now() + 5 * 60_000
    if (!endpointFallbackLogged) {
      endpointFallbackLogged = true
      log(
        "ERROR",
        `distill-mem llm failed: ${error instanceof Error ? error.message : String(error)}; ` +
          "falling back to the OpenCode model for 5 minutes",
      )
    }
    return undefined
  }
}

async function generateObserverText(
  ctx: PluginV2Context,
  prompt: string,
  selected: { providerID: string; id: string } | undefined,
): Promise<string> {
  const text = await serverObserverText(prompt)
  if (text !== undefined) return text
  if (!selected || !ctx.experimental?.generate?.text) throw new Error("no observer model")
  const result = await withTimeout(
    ctx.experimental.generate.text({ model: selected, prompt }),
    OBSERVER_TIMEOUT_MS,
    "observer",
  )
  return result.text
}

function toolName(event: any): string {
  if (typeof event?.tool === "string") return event.tool
  if (typeof event?.tool?.name === "string") return event.tool.name
  if (typeof event?.name === "string") return event.name
  return ""
}

let loggedToolShape = false

async function ingestTool(ctx: PluginV2Context, event: any): Promise<void> {
  const name = toolName(event)
  if (!name) {
    if (!loggedToolShape) {
      loggedToolShape = true
      log("INFO", `tool event keys: ${Object.keys(event ?? {}).join(",")}`)
    }
    return
  }
  if (NOISE_TOOLS.has(name.toLowerCase()) || name.toLowerCase().includes("distill")) return
  const sessionID: string | undefined = event?.sessionID ?? event?.sessionId
  let directory = ctx.location.directory
  if (sessionID) {
    const session = await ctx.session.get({ sessionID }).catch(() => undefined)
    directory = session?.location?.directory ?? session?.directory ?? directory
  }
  const failed = event?.status === "error"
  const response = await fetch(`${REST_URL}/ingest`, {
    method: "POST",
    headers: apiHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: name,
      tool_input: event?.input ?? event?.args ?? {},
      tool_response: failed ? event?.error?.message ?? "error" : event?.result ?? event?.output,
      is_error: failed,
      session_id: sessionID,
      cwd: directory,
    }),
    signal: AbortSignal.timeout(2000),
  })
  if (!response.ok) log("ERROR", `ingest ${name} failed: ${response.status}`)
}

let draining = false
let retryAt = 0

async function drainPending(): Promise<void> {
  if (draining) return
  if (Date.now() < retryAt) return
  draining = true
  try {
    // The server owns the model and the event batch; this is one round trip.
    const response = await fetch(`${REST_URL}/drain`, {
      method: "POST",
      headers: apiHeaders(),
      signal: AbortSignal.timeout(OBSERVER_TIMEOUT_MS + 10_000),
    })
    if (response.status === 503) {
      // No server-side LLM configured; nothing to consolidate here.
      retryAt = Date.now() + 5 * 60_000
      return
    }
    if (response.status === 409) {
      // Another client is draining; try again shortly without an error.
      retryAt = Date.now() + 15_000
      return
    }
    if (!response.ok) throw new Error(`drain ${response.status}`)
    const body = (await response.json()) as {
      events?: number
      stored?: number
      unparsed?: number
    }
    if (body.unparsed) {
      // Retrying immediately would spin on the same batch.
      retryAt = Date.now() + 5 * 60_000
      log("ERROR", `drain: ${body.unparsed} project(s) returned unparsed output`)
      return
    }
    if (body.events) log("INFO", `drained ${body.events} events, stored ${body.stored ?? 0}`)
    retryAt = 0
  } catch (error) {
    retryAt = Date.now() + 5 * 60_000
    log("ERROR", `drain failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    draining = false
  }
}

let drainTimer: ReturnType<typeof setTimeout> | undefined

function scheduleDrain(): void {
  if (drainTimer) return
  drainTimer = setTimeout(() => {
    drainTimer = undefined
    void drainPending()
  }, 5_000)
}

const primed = new Set<string>()

async function injectIndex(ctx: PluginV2Context, event: any): Promise<void> {
  const sessionID: string | undefined = event?.sessionID
  if (!sessionID || primed.has(sessionID)) return
  primed.add(sessionID)
  try {
    const session = await ctx.session.get({ sessionID }).catch(() => undefined)
    const directory = session?.location?.directory ?? session?.directory ?? ctx.location.directory
    const project = projectName(directory)
    const response = await fetch(
      `${REST_URL}/context?project=${encodeURIComponent(project)}&budget=1200`,
      { headers: apiHeaders(), signal: AbortSignal.timeout(1500) },
    )
    if (!response.ok) return
    const markdown = await response.text()
    if (!markdown.includes("- [")) return
    const block =
      `${markdown}\nCall distill-mem get for a row only when its title matches the current task.`
    event.system?.push?.({ type: "text", text: block })
    await ctx.session.instructions?.entry.put({ sessionID, key: "distill-mem", value: block })
    log("INFO", `injected index for ${project} session ${sessionID}`)
  } catch (error) {
    // One try per session. Retrying on every tool round would stall the agent.
    log("ERROR", `inject failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export default {
  id: "distill-capture",
  setup(ctx: PluginV2Context) {
    const inflight = new Set<string>()
    const seenTypes = new Set<string>()
    const lastSeen = new Map<string, number>()
    log("INFO", "setup: subscribing to the event stream")
    // Sweep: capture a session once it has been quiet for IDLE_GRACE_MS.
    // This does not depend on any particular idle event being delivered.
    if (ctx.tool?.hook) {
      void ctx.tool.hook("execute.after", (event) => {
        void ingestTool(ctx, event)
          .then(() => scheduleDrain())
          .catch((error) =>
            log("ERROR", `ingest failed: ${error instanceof Error ? error.message : String(error)}`),
          )
      })
      log("INFO", "tool capture hooked")
    } else {
      log("INFO", "tool.hook missing; tool capture disabled")
    }
    if (ctx.session.hook) {
      void ctx.session.hook("context", (event) => injectIndex(ctx, event))
      void ctx.session.hook("compaction", (event) => {
        if (event?.sessionID) primed.delete(event.sessionID)
      })
      log("INFO", "context injection hooked")
    } else {
      log("INFO", "session.hook missing; index injection disabled")
    }
    const sweep = setInterval(() => {
      void drainPending()
      const now = Date.now()
      for (const [sessionID, seenAt] of lastSeen) {
        if (now - seenAt < IDLE_GRACE_MS) continue
        lastSeen.delete(sessionID)
        log("INFO", `sweep: ${sessionID} quiet, capturing`)
        void captureSession(ctx, sessionID, inflight)
      }
    }, SWEEP_MS)
    let disposed = false
    void (async () => {
      // No `types` filter: on this server version a filtered subscription ends
      // immediately (probed 2026-11-30); match the event type client-side.
      // The server also closes idle streams, so reconnect with backoff.
      let backoffMs = 1_000
      while (!disposed) {
        try {
          for await (const event of ctx.event.subscribe()) {
            backoffMs = 1_000
            const type: string | undefined = event?.type
            if (type && !seenTypes.has(type)) {
              seenTypes.add(type)
              log("INFO", `event type seen: ${type}`)
            }
            const sessionID: string | undefined = event?.data?.sessionID
            if (!sessionID) continue
            lastSeen.set(sessionID, Date.now())
            if (type === "session.idle") {
              log("INFO", `event session.idle sessionID=${sessionID}`)
              lastSeen.delete(sessionID)
              void captureSession(ctx, sessionID, inflight)
            }
          }
          log("INFO", "event stream ended; reconnecting")
        } catch (error) {
          log("ERROR", `event stream failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (disposed) break
        await new Promise((resolve) => setTimeout(resolve, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 60_000)
      }
    })()
    return () => {
      disposed = true
      clearInterval(sweep)
      if (drainTimer) clearTimeout(drainTimer)
      log("INFO", "setup cleanup: plugin unloading")
    }
  },
}
