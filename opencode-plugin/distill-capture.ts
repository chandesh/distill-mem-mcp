// distill-capture — guarantees project memory is written to the distill-mem
// MCP server even when the agent forgets. On every session going idle it
// stores a short summary as a `session-…` entity; the agent still records
// decisions per the Memory section in AGENTS.md.

import { appendFileSync } from "node:fs"
import { join } from "node:path"

const MCP_URL = process.env.DISTILL_MEM_URL ?? "http://127.0.0.1:8181/mcp"
const MIN_USER_MESSAGES = 2
const MAX_OBSERVATIONS = 6
const TRANSCRIPT_CHARS = 6000
/** A session is idle once no event carried its ID for this long. */
const IDLE_GRACE_MS = 120_000
const SWEEP_MS = 30_000
const DEBUG_LOG =
  process.env.DISTILL_CAPTURE_LOG ??
  join(process.env.HOME ?? "", ".local/share/opencode", "distill-capture.log")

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
  }
  model?: { default(): { providerID: string; modelID: string } | undefined }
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
}

let rpcID = 0
let mcpSessionID: string | undefined
let initialized: Promise<void> | undefined

async function mcpCall(method: string, params?: object): Promise<any> {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(mcpSessionID ? { "mcp-session-id": mcpSessionID } : {}),
    },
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
    const project = directory.split("/").filter(Boolean).pop() ?? "unknown"
    log("INFO", `project=${project} directory=${directory}`)
    const title: string = session?.title ?? "untitled session"
    const shortID = sessionID.replace(/[^a-zA-Z0-9]/g, "").slice(-8)
    const day = new Date().toISOString().slice(0, 10)
    const entityName = `session-${day}-${shortID}`

    let observations: string[] = []
    const defaultModel = ctx.model?.default?.()
    if (defaultModel && ctx.experimental?.generate?.text) {
      try {
        const { text } = await ctx.experimental.generate.text({
          model: { providerID: defaultModel.providerID, id: defaultModel.modelID },
          prompt:
            "Summarize this coding session for a project memory store. Return ONLY a JSON " +
            "array of up to 5 short strings, each one atomic fact worth remembering later " +
            "(goal, decisions, outcomes, follow-ups). Omit small talk and anything git " +
            "history would show.\n\nSession transcript (tail):\n" +
            summarizeTranscript(messages),
        })
        observations = parseObservations(text).slice(0, MAX_OBSERVATIONS)
      } catch (error) {
        log("ERROR", `summary generation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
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

export default {
  id: "distill-capture",
  setup(ctx: PluginV2Context) {
    const inflight = new Set<string>()
    const seenTypes = new Set<string>()
    const lastSeen = new Map<string, number>()
    log("INFO", "setup: subscribing to the event stream")
    // Sweep: capture a session once it has been quiet for IDLE_GRACE_MS.
    // This does not depend on any particular idle event being delivered.
    const sweep = setInterval(() => {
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
      log("INFO", "setup cleanup: plugin unloading")
    }
  },
}
