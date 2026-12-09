// Workflow engine: runs a parsed workflow script against the opencode SDK.
// Deterministic-ish sandbox (see script.ts), concurrency pool, live state
// writing to /tmp/opencode-workflows/<project>/<runId>/state.json, pause/stop control.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { cpus, hostname } from "node:os"
import { AsyncLocalStorage } from "node:async_hooks"
import { join } from "node:path"
import {
  type AgentState,
  type AgentStatus,
  type PhaseDef,
  type RunState,
  type RunStatus,
  controlPath,
  isSettled,
  journalPath,
  phaseTotal,
  runDir,
  statePath,
} from "../shared/state.ts"
import { fmtTok } from "../shared/format.ts"
import { extractJson, validateSchema } from "./schema.ts"
import { buildScriptFunction, parseScript, type AgentOpts, type Primitives } from "./script.ts"

export interface EngineClient {
  session: {
    create(args: { body: { parentID?: string; title?: string } }): Promise<any>
    prompt(args: { path: { id: string }; body: any }): Promise<any>
    abort(args: { path: { id: string } }): Promise<any>
    /** optional: used on resume to check that an agent's earlier session still exists */
    get?(args: { path: { id: string } }): Promise<any>
  }
}

/** what the user (or the tool) asked an agent to do next */
type Decision =
  | {
      kind: "retry"
      note?: string
      /** only meant to interrupt (model switch): an answer that came back complete anyway is kept */
      ifInterrupted?: boolean
    }
  | { kind: "restart"; note?: string }
  | { kind: "skip" }

/** why the next prompt to an agent is a follow-up rather than the task itself */
interface FollowUp {
  /** what went wrong with the previous attempt (error text), if anything */
  reason?: string
  /** free-text note from the user */
  note?: string
  /**
   * true when the session does not hold the task yet — a fresh session (the
   * earlier one is gone) or a first prompt that never arrived: the full task
   * is sent instead of a follow-up that refers back to it
   */
  fresh: boolean
}

/**
 * ULTRACODE_HOLD_FAILED=0 restores the old behaviour: a failed agent hands
 * `null` to the script immediately instead of waiting for retry / skip.
 */
function holdFailedByDefault(): boolean {
  const v = (process.env.ULTRACODE_HOLD_FAILED ?? "").trim().toLowerCase()
  return !(v === "0" || v === "false" || v === "off" || v === "no")
}

export interface EngineDeps {
  client: EngineClient
  /** absolute path to the project's .opencode dir (saved workflows live in <dir>/workflows) */
  opencodeDir: string
  /** absolute directory that holds one folder per run (see runsRoot() in shared/state.ts) */
  runsRoot: string
  mainSessionID: string
  defaultModel?: string
  availableModels: Set<string>
  runArgs?: any
  /** called when a child session is created for an agent (agentId, sessionId) */
  onChildSession?: (agentId: string, sessionId: string) => void
  /** max agents running at once; defaults to min(16, cpus - 2) */
  concurrency?: number
  log?: (level: "debug" | "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void
}

export interface RunOptions {
  script?: string
  scriptPath?: string
  name?: string
  args?: any
  budgetTotal?: number | null
  /**
   * Resume a run whose engine died (opencode exited/crashed, or it was stopped).
   * The engine must be constructed with the SAME runId. The prior script is
   * re-executed; every agent() whose (phase, label, prompt) matches a completed
   * agent of the prior run returns that agent's journaled result instantly and
   * is marked `replayed`. Everything else runs for real.
   */
  resume?: PriorRun
  /**
   * With `resume`: notes for agents of the prior run that should be retried,
   * keyed by that run's agent id. The agent continues in its own session with
   * the note (see FollowUp).
   */
  retryNotes?: Record<string, string>
  /**
   * With `resume`: agents of the prior run (by id) that start over in a fresh
   * session instead of continuing their old one — even completed ones, which
   * are then taken out of the replay set. A note for them goes in `retryNotes`.
   */
  restartAgents?: string[]
  /**
   * With `resume`: models for agents of the prior run (by id) that continue or
   * start over with a different model ("provider/model" or a bare model id).
   */
  retryModels?: Record<string, string>
  /**
   * With `resume`: every agent that still has to run uses this model (the
   * prior run's own `modelOverride` applies when this is left out).
   */
  modelOverride?: string
}

/** what loadPriorRun() recovers from a run folder for a resume */
export interface PriorRun {
  state: RunState
  script: string
  /** replay key (see replayKey) -> journaled results + agent snapshots, in spawn order */
  replay: Map<string, Array<{ result: any; agent: AgentState }>>
  /** completed agents that can be replayed */
  replayable: number
  /**
   * replay key -> agents that did NOT complete but still have a session
   * (failed, cancelled, paused, or running when the engine died). A resumed
   * run continues them in that session instead of starting over.
   */
  continuable: Map<string, AgentState[]>
}

/** agents are matched across runs by where they ran and what they were asked */
function replayKey(phase: string, label: string, prompt: string): string {
  return `${phase}\u0000${label}\u0000${createHash("sha1").update(prompt).digest("hex")}`
}

/**
 * Read a finished/stopped run's folder so it can be resumed in place. Returns
 * undefined when the folder has no usable state or script. Results come from
 * journal.jsonl (`agent-done` entries carry the full value); the state file
 * supplies prompts and token/cost snapshots. A result that was truncated in
 * the journal is not replayable, so that agent simply runs again.
 */
export function loadPriorRun(runsRootDir: string, runId: string): PriorRun | undefined {
  let state: RunState
  let script: string
  try {
    state = JSON.parse(readFileSync(statePath(runsRootDir, runId), "utf8"))
    script = readFileSync(join(runDir(runsRootDir, runId), "script.js"), "utf8")
  } catch {
    return undefined
  }
  if (!state || typeof state !== "object" || !state.agents || !script) return undefined
  // The run directory IS the id. Older/copied state files can carry a different
  // runId; pin it to the directory so the resume identity is derivable from disk
  // and never depends on a value the caller happened to keep around.
  state.runId = runId
  const results = new Map<string, any>()
  try {
    for (const line of readFileSync(journalPath(runsRootDir, runId), "utf8").split("\n")) {
      if (!line) continue
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (e?.type !== "agent-done" || e.status !== "completed" || typeof e.result !== "string") continue
      try {
        results.set(e.id, JSON.parse(e.result))
      } catch {
        // truncated or otherwise unparsable → not replayable
      }
    }
  } catch {}
  const replay = new Map<string, Array<{ result: any; agent: AgentState }>>()
  const continuable = new Map<string, AgentState[]>()
  let replayable = 0
  for (const id of state.agentOrder ?? Object.keys(state.agents)) {
    const a = state.agents[id]
    if (!a) continue
    const key = replayKey(a.phase, a.label, a.prompt ?? "")
    if (a.status !== "completed") {
      if (a.sessionId) {
        const list = continuable.get(key) ?? []
        list.push(a)
        continuable.set(key, list)
      }
      continue
    }
    let result: any
    if (results.has(id)) result = results.get(id)
    else if (a.outcome !== undefined) result = a.outcome
    else continue
    const list = replay.get(key) ?? []
    list.push({ result, agent: a })
    replay.set(key, list)
    replayable++
  }
  return { state, script, replay, replayable, continuable }
}

export class RunAbortedError extends Error {
  constructor() {
    super("workflow run was stopped")
  }
}

interface ModelRef {
  providerID: string
  modelID: string
  label: string
}

/**
 * Run ids are time-sortable and collision-free: a millisecond timestamp plus 40
 * bits of CSPRNG entropy (Math.random gives no such guarantee, and two runs
 * started in the same millisecond used to be able to land on the same id).
 * The id is also recorded inside state.json as `runId`, so a resume can always
 * be derived from the state file instead of an out-of-band value.
 */
export function generateRunId(): string {
  const ts = Date.now().toString(36).padStart(9, "0")
  const rand = randomBytes(5).toString("hex")
  return `run_${ts}${rand}`
}

export class RunEngine {
  state!: RunState
  private stopRequested = false
  private paused = false
  private flushTimer: any = null
  private flushScheduled = false
  private heartbeat: any = null
  private controlTimer: any = null
  private agentSeq = 0
  private sessionToAgent = new Map<string, string>()
  private sessionMsgTotals = new Map<string, Map<string, { t: number; o: number; c: number; ctx: number }>>()
  private lastTextPart = new Map<string, string>()
  private sem = 0
  private semMax: number
  /**
   * Agents waiting for a slot. A later pipeline stage outranks an earlier one
   * (see pipeline()), so an item's verify step does not queue behind every
   * still-pending review step; equal priority is FIFO.
   */
  private waiters: Array<{ priority: number; seq: number; resolve: () => void }> = []
  private waiterSeq = 0
  /** pipeline stage depth of the code currently running (0 outside any pipeline) */
  private stageDepth = new AsyncLocalStorage<number>()
  /** agents the user stopped individually (X): abort, then hand null to the script */
  private stoppedAgents = new Set<string>()
  /** agents the user paused individually (P): abort, keep the session, wait for a decision */
  private pausedAgents = new Set<string>()
  /**
   * the subset of pausedAgents that a run-level pause interrupted: a run-level
   * resume releases exactly these, never an agent the user paused by hand
   */
  private runPausedAgents = new Set<string>()
  /** retry / skip decisions waiting to be consumed by the agent's loop */
  private decisions = new Map<string, Decision>()
  /** token/cost totals an agent brought along from its earlier run (resume continues its session) */
  private carried = new Map<string, { t: number; o: number; c: number }>()
  private holdFailed = holdFailedByDefault()
  private replay: Map<string, Array<{ result: any; agent: AgentState }>> | undefined
  private continuable: Map<string, AgentState[]> | undefined
  private retryNotes: Record<string, string> = {}
  /** agents of the prior run that start over in a fresh session (resume with restartAgents) */
  private restartAgents = new Set<string>()
  private retryModels: Record<string, string> = {}
  /** model the user switched an agent to (m): read by its attempt loop before every prompt */
  private agentModels = new Map<string, ModelRef>()
  /** model the user switched the whole run to (M): every agent spawned from then on uses it */
  private runModel: ModelRef | undefined
  private startedAt: number
  private resolveModelLabel: (m: ModelRef) => string

  private deps: EngineDeps
  private runId: string
  constructor(deps: EngineDeps, runId: string) {
    this.deps = deps
    this.runId = runId
    this.semMax =
      deps.concurrency && deps.concurrency > 0 ? Math.floor(deps.concurrency) : Math.max(1, Math.min(16, (cpus()?.length ?? 4) - 2))
    this.startedAt = Date.now()
    this.resolveModelLabel = (m) => `${m.providerID}/${m.modelID}`
  }

  get runDir() {
    return runDir(this.deps.runsRoot, this.runId)
  }

  registerSession(agentId: string, sessionId: string) {
    this.sessionToAgent.set(sessionId, agentId)
  }

  // --- public API used by the server plugin -------------------------------
  // Token/cost accounting is per assistant message (deduped by message id):
  // bus `message.updated` events stream it live, and the final prompt response
  // records the last message (same id → overwrite, no double count). Bus
  // `message.part.updated` events drive LIVE tool activity (onPartUpdated).
  onMessageUpdated(msg: any): void {
    this.recordMessage(msg)
  }

  recordMessage(msg: any): void {
    if (!msg || typeof msg.id !== "string" || !msg.sessionID) return
    if (msg.role && msg.role !== "assistant") return
    const agentId = this.sessionToAgent.get(msg.sessionID)
    if (!agentId) return
    const a = this.state.agents[agentId]
    if (!a) return
    const tk = tokenTotal(msg.tokens)
    const entry = {
      t: Math.max(0, tk | 0),
      o: Math.max(0, Number(msg.tokens?.output ?? 0) | 0),
      c: typeof msg.cost === "number" ? msg.cost : 0,
      ctx: Math.max(0, contextTokens(msg.tokens) | 0),
    }
    const per = this.sessionMsgTotals.get(msg.sessionID) ?? new Map<string, { t: number; o: number; c: number; ctx: number }>()
    const prev = per.get(msg.id)
    if (prev && prev.t === entry.t && prev.o === entry.o && prev.c === entry.c && prev.ctx === entry.ctx) return
    per.set(msg.id, entry)
    this.sessionMsgTotals.set(msg.sessionID, per)
    // billed = sum over all calls; context = prompt size of the latest call
    // (message ids are time-ordered, so the greatest id is the newest call;
    // a still-streaming message may report 0 until the provider fills it in,
    // so keep the previous non-zero context in that case)
    const base = this.carried.get(agentId)
    let T = base?.t ?? 0
    let O = base?.o ?? 0
    let C = base?.c ?? 0
    let newestId = ""
    let ctx = 0
    for (const [id, e] of per) {
      T += e.t
      O += e.o
      C += e.c
      if (id > newestId && e.ctx > 0) {
        newestId = id
        ctx = e.ctx
      }
    }
    a.tokens = T
    a.outputTokens = O
    a.contextTokens = ctx
    a.cost = C
    this.recount()
    this.markDirty()
  }

  onPartUpdated(part: any): void {
    const agentId = this.sessionToAgent.get(part?.sessionID)
    if (!agentId) return
    const a = this.state.agents[agentId]
    if (!a) return
    if (part?.type === "reasoning") {
      this.onReasoningPart(a, part)
      return
    }
    if (part?.type === "compaction") {
      this.onCompactionPart(a, part)
      return
    }
    if (part?.type === "text") {
      const txt = typeof part?.text === "string" ? part.text : ""
      if (!txt.trim()) return
      a.liveText = txt.slice(-800)
      const pid = typeof part?.id === "string" ? part.id : ""
      if (pid !== this.lastTextPart.get(agentId)) {
        this.lastTextPart.set(agentId, pid)
        this.pushLiveFeed(a, "text", txt)
      } else {
        // same part still streaming: refresh the newest feed line in place
        const f = a.liveFeed?.[a.liveFeed.length - 1]
        if (f && f.kind === "text") f.text = txt.trim().replace(/\s+/g, " ").slice(0, 160)
      }
      this.markDirty()
      return
    }
    if (part?.type !== "tool") return
    const st = part.state
    const callId = typeof part?.callID === "string" ? part.callID : typeof part?.id === "string" ? part.id : undefined
    // match the open activity entry by call id first; fall back to "latest
    // open entry of the same tool" for hosts that do not send ids
    const existing =
      (callId && a.activity.find((x) => x.callId === callId)) ||
      a.activity.find((x) => !x.callId && x.tool === part.tool && !x.endedAt)
    const title = toolTitle(part.tool, st)
    if (!existing) {
      a.activity.push({
        callId,
        tool: part.tool,
        title,
        preview: undefined,
        startedAt: Date.now(),
      })
      a.toolCalls = a.activity.filter((x) => !x.kind || x.kind === "tool").length
      this.pushLiveFeed(a, "tool", `${part.tool} ${title !== part.tool ? title : ""}`)
      this.recount()
      this.markDirty()
      return
    }
    if (existing.title === existing.tool && title !== part.tool) existing.title = title
    if (!existing.endedAt && (st?.status === "completed" || st?.status === "error")) {
      existing.endedAt = Date.now()
      existing.preview = truncate(String(st?.output ?? st?.error ?? ""), 300)
      const tail = st?.status === "error" ? `failed · ${oneLine(String(st?.error ?? ""))}` : "done"
      this.pushLiveFeed(a, "tool", `${existing.tool} ${tail} · ${existing.title !== existing.tool ? existing.title : ""}`)
      this.markDirty()
    } else {
      this.markDirty()
    }
  }

  /**
   * Thinking blocks become "think" activity rows: one per reasoning part,
   * matched by part id. The row's title is the first line of the thought
   * (empty when the provider hides the text), its duration comes from the
   * part's own time.start/time.end so it is exact even when events lag.
   */
  private onReasoningPart(a: AgentState, part: any): void {
    const pid = typeof part?.id === "string" ? part.id : undefined
    if (!pid) return
    const txt = typeof part?.text === "string" ? part.text : ""
    const start = typeof part?.time?.start === "number" ? part.time.start : Date.now()
    const end = typeof part?.time?.end === "number" ? part.time.end : undefined
    const title = oneLine(txt).slice(0, 120)
    const feedText = title ? `think · ${title}` : "think"
    let act = a.activity.find((x) => x.kind === "think" && x.callId === pid)
    if (!act) {
      act = { kind: "think", callId: pid, tool: "think", title, startedAt: start }
      a.activity.push(act)
      this.pushLiveFeed(a, "think", feedText)
    } else {
      if (title) act.title = title
      // keep the feed line for this thought fresh while the text streams
      const feed = a.liveFeed ?? []
      const f = [...feed].reverse().find((x) => x.kind === "think")
      if (f && !act.endedAt) f.text = feedLine(feedText)
    }
    if (txt.trim()) act.preview = truncate(txt, 300)
    if (end && !act.endedAt) {
      act.endedAt = end
      const feed = a.liveFeed ?? []
      const f = [...feed].reverse().find((x) => x.kind === "think")
      const dur = fmtSecs(end - act.startedAt)
      if (f) f.text = feedLine(act.title ? `think ${dur} · ${act.title}` : `think ${dur}`)
    }
    this.markDirty()
  }

  /**
   * Context compaction becomes a "compact" activity row. The host announces the
   * start with a `compaction` part (auto vs manual, overflow) and the end with a
   * `session.compacted` event (see onSessionCompacted). The row records how big
   * the context was, so the drop in the CONTEXT column afterwards is explained.
   */
  private onCompactionPart(a: AgentState, part: any): void {
    const pid = typeof part?.id === "string" ? part.id : undefined
    if (pid && a.activity.some((x) => x.kind === "compact" && x.callId === pid)) return
    const auto = part?.auto !== false
    const title = `${auto ? "auto" : "manual"} compaction${part?.overflow ? " · context overflow" : ""}`
    a.activity.push({
      kind: "compact",
      callId: pid,
      tool: "compact",
      title,
      preview: a.contextTokens ? `context before: ${fmtTok(a.contextTokens)} tokens` : undefined,
      startedAt: Date.now(),
    })
    this.pushLiveFeed(a, "compact", `compacting context · ${title}`)
    this.markDirty()
  }

  /** `session.compacted` from the host: close the open compaction row (or record one when the start was missed) */
  onSessionCompacted(sessionId: string): void {
    const agentId = this.sessionToAgent.get(sessionId)
    const a = agentId ? this.state.agents[agentId] : undefined
    if (!a) return
    const now = Date.now()
    const open = [...a.activity].reverse().find((x) => x.kind === "compact" && !x.endedAt)
    if (open) open.endedAt = now
    else {
      a.activity.push({
        kind: "compact",
        tool: "compact",
        title: "compaction",
        preview: a.contextTokens ? `context before: ${fmtTok(a.contextTokens)} tokens` : undefined,
        startedAt: now,
        endedAt: now,
      })
    }
    this.pushLiveFeed(a, "compact", "context compacted")
    this.logLine("log", `${a.label}: context compacted`)
    this.markDirty()
  }

  private pushLiveFeed(a: AgentState, kind: "text" | "tool" | "think" | "compact", text: string): void {
    const line = feedLine(text)
    if (!line) return
    const feed = a.liveFeed ?? (a.liveFeed = [])
    feed.push({ at: Date.now(), kind, text: line })
    while (feed.length > 10) feed.shift()
  }

  // --- run lifecycle -------------------------------------------------------

  async run(opts: RunOptions): Promise<{ runId: string; status: RunStatus; name: string; error?: string; result?: string }> {
    mkdirSync(this.runDir, { recursive: true })
    const prior = opts.resume
    if (prior) {
      if (prior.state.runId !== this.runId) throw new Error(`resume: engine runId ${this.runId} does not match prior run ${prior.state.runId}`)
      opts = { ...opts, script: prior.script, scriptPath: undefined, name: undefined, args: opts.args ?? prior.state.args }
      this.replay = prior.replay
      this.continuable = prior.continuable
      this.retryNotes = opts.retryNotes ?? {}
      this.retryModels = opts.retryModels ?? {}
      this.restartAgents = new Set(opts.restartAgents ?? [])
      const wanted = opts.modelOverride ?? prior.state.modelOverride
      if (wanted) {
        this.runModel = this.lookupModel(wanted)
        if (!this.runModel) this.deps.log?.("warn", `workflow resume: model "${wanted}" is not available; agents keep their own models`)
      }
      // an agent the user wants to start over: even a completed one leaves the
      // replay set so its agent() call runs again (in a fresh session)
      for (const id of this.restartAgents) {
        const a = prior.state.agents[id]
        if (!a || a.status !== "completed") continue
        const key = replayKey(a.phase, a.label, a.prompt ?? "")
        const list = this.replay.get(key)
        const i = list?.findIndex((e) => e.agent.id === id) ?? -1
        if (list && i >= 0) list.splice(i, 1)
        const cont = this.continuable.get(key) ?? []
        cont.push(a)
        this.continuable.set(key, cont)
      }
      this.startedAt = prior.state.startedAt || this.startedAt
    }
    const parsed = this.resolveScript(opts)
    const meta = parsed.meta
    const total = countAgents(meta)

    this.state = {
      runId: this.runId,
      status: "running",
      name: meta.name,
      description: meta.description,
      whenToUse: meta.whenToUse,
      phases: (meta.phases ?? []).map((p: any, i: number) => ({ ...p, index: i + 1, agentIds: [], done: 0 })),
      agents: {},
      agentOrder: [],
      logs: [],
      agentCount: 0,
      agentTotal: total,
      agentDone: 0,
      startedAt: this.startedAt,
      totalTokens: 0,
      totalContextTokens: 0,
      totalCost: 0,
      scriptPath: opts.scriptPath ?? (opts.name ? this.findSavedScript(opts.name) : undefined),
      directory: join(this.deps.opencodeDir, ".."),
      mainSessionID: this.deps.mainSessionID || undefined,
      defaultModel: this.deps.defaultModel,
      modelOverride: this.runModel ? this.resolveModelLabel(this.runModel) : undefined,
      args: opts.args,
      // liveness proof for readers (TUI): whoever finds this file can check the
      // pid instead of guessing from the file's age
      enginePid: process.pid,
      engineHost: hostname(),
      heartbeatAt: this.startedAt,
    }
    if (prior) {
      // keep the story of the run: earlier logs, then a marker for this resume
      this.state.logs = (prior.state.logs ?? []).slice(-150)
      this.state.scriptPath = prior.state.scriptPath
      this.state.resumedAt = Date.now()
      this.state.resumeCount = (prior.state.resumeCount ?? 0) + 1
      const cont = [...prior.continuable.values()].reduce((n, l) => n + l.length, 0)
      const fresh = this.restartAgents.size
      const notes = Object.keys(this.retryNotes).filter((id) => this.retryNotes[id]).length
      const models = Object.keys(this.retryModels).filter((id) => this.retryModels[id]).length
      this.logLine(
        "log",
        `resumed (${prior.replayable} completed agent${prior.replayable === 1 ? "" : "s"} replay from the journal` +
          (cont - fresh > 0 ? `, ${cont - fresh} continue in their own session${cont - fresh === 1 ? "" : "s"}` : "") +
          (fresh ? `, ${fresh} start${fresh === 1 ? "s" : ""} over in a fresh session` : "") +
          (notes ? `, ${notes} with a note from you` : "") +
          (models ? `, ${models} with a different model` : "") +
          (this.runModel ? `, every agent on ${this.resolveModelLabel(this.runModel)}` : "") +
          ")",
      )
      this.writeJournal({ type: "run-start", runId: this.runId, name: meta.name, agentEstimate: total, at: Date.now(), resumed: true, replayable: prior.replayable })
    } else {
      this.writeJournal({ type: "run-start", runId: this.runId, name: meta.name, agentEstimate: total, at: this.startedAt })
    }
    for (const w of parsed.warnings) this.logLine("log", `script warning — ${w}`)
    this.flushNow()

    this.heartbeat = setInterval(() => this.markDirty(), 2000)
    this.controlTimer = setInterval(() => this.pollControl(), 300)

    try {
      this.deps.runArgs = opts.args
      const fn = buildScriptFunction(this.primitives(opts.budgetTotal ?? null), parsed.body)
      const result = await fn()
      this.finish(meta, this.stopRequested ? "stopped" : "completed", undefined, result)
    } catch (e: any) {
      const stopped = this.stopRequested
      this.finish(meta, stopped ? "stopped" : "failed", stopped ? undefined : (e?.message ?? String(e)), undefined, stopped ? undefined : e)
    } finally {
      this.cleanupTimers()
      this.flushNow()
    }
    return {
      runId: this.runId,
      status: this.state.status,
      name: meta.name,
      error: this.state.error,
      result: this.state.result,
    }
  }

  private finish(meta: { name: string; description: string }, status: RunStatus, error?: string, result?: any, rawError?: unknown): void {
    this.state.status = status
    this.state.endedAt = Date.now()
    // the script is done spawning: slots it never filled were an overestimate.
    // A failed or stopped run keeps them — they show what never got to run.
    if (status === "completed") {
      for (const p of this.state.phases) delete p.agents
      this.recount()
    }
    this.state.error = this.state.error ?? error
    if (result !== undefined) {
      this.state.result = truncate(typeof result === "string" ? result : JSON.stringify(result, null, 2), 200_000)
    }
    this.logLine(status, error ? `failed: ${error}` : "completed")
    this.writeJournal({ type: "run-end", runId: this.runId, status, at: Date.now() })
    this.deps.log?.(status === "failed" ? "error" : "info", `workflow ${meta.name}: ${status}`, {
      runId: this.runId,
      agents: this.state.agentCount,
      tokens: this.state.totalTokens,
      contextTokens: this.state.totalContextTokens,
      error: rawError ? String(rawError) : undefined,
    })
  }

  private budgetTotal: number | null = null
  private primitives(budgetTotal: number | null): Primitives {
    this.budgetTotal = budgetTotal
    return {
      agent: (prompt, opts) => this.spawnAgent(prompt, opts ?? {}),
      parallel: (thunks) => this.parallel(thunks),
      pipeline: (items, ...stages) => this.pipeline(items, stages),
      phase: (title) => this.setPhase(title),
      log: (message) => this.logLine("log", String(message)),
      args: this.deps.runArgs,
      budget: {
        total: budgetTotal,
        spent: () => this.outputTokensSpent(),
        remaining: () => (budgetTotal == null ? Infinity : Math.max(0, budgetTotal - this.outputTokensSpent())),
      },
    }
  }

  // --- primitives ----------------------------------------------------------

  private currentPhase = ""

  private setPhase(title: string) {
    this.currentPhase = title
    if (!this.state.phases.find((p) => p.title === title)) {
      this.state.phases.push({ title, index: this.state.phases.length + 1, agentIds: [], done: 0 })
      this.recount()
    }
    this.markDirty()
  }

  private ensurePhase(title: string): number {
    let p = this.state.phases.find((x) => x.title === title)
    if (!p) {
      p = { title, index: this.state.phases.length + 1, agentIds: [], done: 0 }
      this.state.phases.push(p)
    }
    return p.index
  }

  private async parallel(thunks: Array<() => Promise<any>>): Promise<any[]> {
    if (!Array.isArray(thunks)) throw new Error("parallel() expects an array of thunks")
    if (thunks.length > 4096) throw new Error("parallel() accepts at most 4096 items")
    const out: any[] = new Array(thunks.length)
    await Promise.all(
      thunks.map(async (t, i) => {
        try {
          if (typeof t !== "function") throw new Error(`parallel(${i}) is not a thunk`)
          out[i] = await t()
        } catch (e) {
          this.logLine("log", `parallel item ${i} failed: ${errText(e)}`)
          out[i] = null
        }
      }),
    )
    return out
  }

  private async pipeline(items: any[], stages: Array<(prev: any, item: any, index: number) => Promise<any> | any>): Promise<any[]> {
    if (!Array.isArray(items)) throw new Error("pipeline() expects an items array")
    if (items.length > 4096) throw new Error("pipeline() accepts at most 4096 items")
    if (!stages.length) throw new Error("pipeline() needs at least one stage")
    const results = await Promise.all(
      items.map(async (item, index) => {
        // the first stage has no previous result, so it receives the item itself:
        // both `item => agent(...)` and `(prev, item) => agent(...)` work
        let prev: any = item
        try {
          // each stage runs one level deeper than the code that called pipeline(),
          // so agents it spawns take priority over agents of earlier stages
          const base = this.stageDepth.getStore() ?? 0
          for (let si = 0; si < stages.length; si++) {
            const stage = stages[si]
            prev = await this.stageDepth.run(base + si, () => stage(prev, item, index))
          }
        } catch (e) {
          this.logLine("log", `pipeline item ${index} dropped: ${errText(e)}`)
          return null
        }
        return prev
      }),
    )
    return results
  }

  private async spawnAgent(prompt: string, opts: AgentOpts): Promise<any> {
    if (this.state.agentCount >= 1000) throw new Error("workflow agent cap (1000) reached")
    const total = this.budgetTotal
    if (total != null && this.outputTokensSpent() >= total)
      throw new Error("token budget exhausted; further agent() calls are blocked")

    this.agentSeq++
    const id = `ag-${String(this.agentSeq).padStart(3, "0")}`
    const label = opts.label ?? `agent-${this.agentSeq}`
    const phaseTitle = opts.phase ?? this.currentPhase ?? "main"
    const phaseIndex = this.ensurePhase(phaseTitle)
    if (this.currentPhase === "" && !opts.phase) this.currentPhase = phaseTitle

    // the run-wide switch (M) beats the script's choice; a per-agent switch (m)
    // is picked up by the attempt loop before each prompt
    let model = this.runModel ?? this.resolveModel(opts.model)
    const agentType = this.resolveAgentType(opts, label)
    const agent: AgentState = {
      id,
      label,
      phase: phaseTitle,
      phaseIndex,
      status: "queued",
      model: model ? this.resolveModelLabel(model) : this.deps.defaultModel ?? "default",
      modelOverride: this.runModel ? this.resolveModelLabel(this.runModel) : undefined,
      tokens: 0,
      contextTokens: 0,
      outputTokens: 0,
      cost: 0,
      toolCalls: 0,
      activity: [],
      prompt: String(prompt),
      sessionId: undefined,
    }
    this.state.agents[id] = agent
    this.state.agentOrder.push(id)
    this.state.phases.find((p) => p.title === phaseTitle)?.agentIds.push(id)
    this.state.agentCount++
    this.recount()
    this.markDirty()
    this.writeJournal({ type: "agent-start", id, label, phase: phaseTitle, at: Date.now() })

    // an object (or a pending promise) dropped into the prompt without
    // JSON.stringify / await: the agent would be working from a placeholder
    const leaked = /\[object (?:Object|Promise)\]/.exec(agent.prompt)
    if (leaked)
      this.logLine(
        "log",
        `${label}: the prompt contains "${leaked[0]}" — a value was put into it without JSON.stringify()${leaked[0].includes("Promise") ? " / await" : ""}, so the agent cannot see that data`,
      )

    const hit = this.takeReplay(phaseTitle, label, agent.prompt)
    if (hit) {
      const p = hit.agent
      agent.status = "completed"
      agent.replayed = true
      agent.model = p.model || agent.model
      agent.tokens = p.tokens || 0
      agent.contextTokens = p.contextTokens || 0
      agent.outputTokens = p.outputTokens || 0
      agent.cost = p.cost || 0
      agent.toolCalls = p.toolCalls || 0
      agent.activity = Array.isArray(p.activity) ? p.activity : []
      agent.outcome = p.outcome
      agent.outcomeText = p.outcomeText ?? truncate(typeof hit.result === "string" ? hit.result : JSON.stringify(hit.result, null, 2), 4000)
      agent.sessionId = p.sessionId
      agent.startedAt = p.startedAt
      agent.endedAt = p.endedAt ?? Date.now()
      this.onAgentTerminal(agent)
      this.writeJournal({ type: "agent-done", id, status: "completed", replayed: true, result: truncate(JSON.stringify(hit.result ?? null), 100_000), at: Date.now() })
      return hit.result
    }

    // resuming: an earlier attempt of this same agent that did not finish but
    // still has a session → continue there instead of starting over
    const prior = this.takeContinuation(phaseTitle, label, agent.prompt)

    await this.acquireSem(this.stageDepth.getStore() ?? 0)
    let sessionId: string | undefined
    let followUp: FollowUp | undefined
    try {
      if (this.stopRequested) return this.cancel(agent, "run stopped")
      await this.waitIfPaused()
      if (this.stopRequested) return this.cancel(agent, "run stopped")
      if (this.stoppedAgents.has(id)) return this.cancel(agent, "stopped by user")
      // paused before it even started (P on a queued agent)
      if (this.pausedAgents.has(id)) {
        const d = await this.holdForDecision(agent, "paused")
        if (d.kind === "skip") return this.cancel(agent, "stopped by user")
        // S or R on an agent that never ran: nothing to throw away, the note rides along
        if (d.note) followUp = { note: d.note, fresh: true }
      }
      agent.status = "running"
      agent.startedAt = Date.now()
      this.markDirty()

      // --- session: the agent's own earlier one (resume) or a fresh one -----
      if (prior) {
        const note = this.retryNotes[prior.id]
        const fresh = this.restartAgents.has(prior.id)
        // the model the user asked for on this resume, else the one the agent
        // was already switched to before the engine died
        const wantedModel = this.retryModels[prior.id] || (!this.runModel ? prior.modelOverride : undefined)
        if (wantedModel) {
          const m = this.lookupModel(wantedModel)
          if (m) this.switchAgentModel(agent, m, this.retryModels[prior.id] ? "resume" : "carried")
          else this.logLine("log", `${label}: model "${wantedModel}" is not available; keeps ${agent.model}`)
        }
        if (fresh) {
          // S after the run ended: the earlier session is dropped on purpose;
          // what it cost stays on the agent, everything else starts from zero
          followUp = note ? { note, fresh: true } : undefined
          agent.restarts = (prior.restarts ?? 0) + 1
          agent.attempts = prior.attempts ?? 0
          agent.tokens = prior.tokens || 0
          agent.outputTokens = prior.outputTokens || 0
          agent.cost = prior.cost || 0
          this.carried.set(id, { t: agent.tokens, o: agent.outputTokens, c: agent.cost })
          this.logLine("log", `${label}: starting over in a fresh session${note ? " with your note" : ""}`)
        } else if (await this.sessionExists(prior.sessionId!)) {
          sessionId = prior.sessionId
          agent.continued = true
          agent.startedAt = prior.startedAt ?? agent.startedAt
          agent.attempts = prior.attempts ?? 0
          agent.toolCalls = prior.toolCalls || 0
          agent.activity = Array.isArray(prior.activity) ? prior.activity : []
          agent.liveFeed = Array.isArray(prior.liveFeed) ? prior.liveFeed : undefined
          agent.tokens = prior.tokens || 0
          agent.outputTokens = prior.outputTokens || 0
          agent.contextTokens = prior.contextTokens || 0
          agent.cost = prior.cost || 0
          this.carried.set(id, { t: agent.tokens, o: agent.outputTokens, c: agent.cost })
          const reason =
            prior.status === "failed" ? prior.error : prior.status === "paused" ? "you were paused by the user" : "the run was interrupted"
          followUp = { reason, note, fresh: false }
          this.logLine("log", `${label}: continuing its earlier session${note ? " with your note" : ""}`)
        } else {
          followUp = note ? { note, fresh: true } : undefined
          this.logLine("log", `${label}: earlier session is gone; starting over${note ? " with your note" : ""}`)
        }
        if (note) agent.retryNote = note
      }
      // A session carried over from the earlier run is tracked right away. A new
      // one is opened by the attempt itself, so failing to open it is handled
      // like any other failed attempt instead of ending the agent.
      if (sessionId) this.trackSession(agent, sessionId)
      // does the session hold the task? (a carried-over one does; a new one only
      // once a prompt came back, or once the host reported a message in it;
      // no session, no task)
      let taskInSession = !!sessionId
      const hasTask = () => !!sessionId && (taskInSession || !!this.sessionMsgTotals.get(sessionId)?.size)

      // --- attempt loop -------------------------------------------------------
      // Every prompt goes to the same session, so a retry (automatic or by the
      // user) never throws away the work the agent already did.
      const maxAuto = opts.schema ? 2 : 1
      let autoAttempts = 0
      for (;;) {
        if (this.stoppedAgents.has(id)) {
          this.decisions.delete(id)
          return this.cancel(agent, "stopped by user")
        }
        // paused (P, or a run-level pause): wait for the decision. It is checked
        // before a loose decision so a resume that already arrived is consumed
        // by the hold itself instead of being eaten here and then waited for.
        if (this.pausedAgents.has(id)) {
          const d = await this.holdForDecision(agent, "paused")
          if (d.kind === "skip") return this.cancel(agent, "stopped by user")
          if (d.kind === "restart") {
            followUp = this.freshStart(agent, label, d.note)
            sessionId = agent.sessionId
          } else {
            followUp = { reason: "you were paused by the user", note: d.note, fresh: !hasTask() }
            if (d.note) agent.retryNote = d.note
          }
          agent.status = "running"
          this.markDirty()
        }
        // a decision that arrived while the agent was between prompts
        const early = this.decisions.get(id)
        if (early?.kind === "skip") {
          this.decisions.delete(id)
          return this.cancel(agent, "stopped by user")
        }
        if (early?.kind === "restart") {
          this.decisions.delete(id)
          followUp = this.freshStart(agent, label, early.note)
          sessionId = agent.sessionId
          agent.status = "running"
          this.markDirty()
        }
        if (early?.kind === "retry") {
          this.decisions.delete(id)
          // without the task in the session (nothing was sent yet, or it never
          // arrived) the note rides along with the task instead of a follow-up
          followUp = { reason: followUp?.reason, note: early.note ?? followUp?.note, fresh: !agent.attempts || !hasTask() }
          if (early.note) agent.retryNote = early.note
        }

        // m / M while it was queued, running or held: from now on every prompt uses the new model
        const switched = this.agentModels.get(id)
        if (switched) model = switched

        // --- one attempt: open the session if there is none, send the prompt ---
        // Anything that raises here (the session cannot be opened, the prompt
        // call fails, an empty response) is a failed attempt like a provider
        // error: the agent is held for the user instead of handing null to the script.
        let res: any
        let raised: string | undefined
        try {
          if (!sessionId) {
            sessionId = await this.openSession(agent, label)
            taskInSession = false
          }
          agent.attempts = (agent.attempts ?? 0) + 1
          const body: any = {
            parts: [{ type: "text", text: this.subagentPrompt(prompt, phaseTitle, opts, followUp) }],
            // a sub-agent never starts a workflow of its own: the run would nest
            // and escape the concurrency cap, the budget and the /workflows view
            tools: { workflow: false },
          }
          if (model) body.model = { providerID: model.providerID, modelID: model.modelID }
          if (agentType) body.agent = agentType
          res = unwrap(await this.deps.client.session.prompt({ path: { id: sessionId }, body }))
          if (!res?.info) throw new Error("empty session response")
          taskInSession = true
        } catch (e) {
          // a run-level stop and X are settled by the outer handler (cancelled, not failed)
          if (this.stopRequested || e instanceof RunAbortedError || this.stoppedAgents.has(id)) throw e
          // interrupted on purpose (P / R / S / m): the loop picks the decision up
          if (this.pausedAgents.has(id) || this.decisions.has(id)) continue
          raised = errText(e)
        }

        let failure: string | undefined
        const info = res?.info
        if (raised !== undefined) {
          failure = raised
        } else {
          this.recordMessage(info)
          if (info.time?.completed) agent.endedAt = info.time.completed
          this.recount()
          this.markDirty()

          // interrupted on purpose (P / X / R / m while it was running)?
          if (this.stoppedAgents.has(id)) return this.cancel(agent, "stopped by user")
          const pendingD = this.decisions.get(id)
          if (pendingD?.kind === "retry" && pendingD.ifInterrupted && !info.error) this.decisions.delete(id)
          if (this.pausedAgents.has(id) && !info.error && !this.decisions.has(id)) {
            // the answer came back complete just as the pause landed (likely when
            // a run-level pause interrupts many agents at once): keep it instead
            // of asking the agent to continue work it has already finished
            this.pausedAgents.delete(id)
            this.runPausedAgents.delete(id)
          } else if (this.pausedAgents.has(id) || this.decisions.has(id)) continue

          if (info.error) {
            failure = typeof info.error === "string" ? info.error : info.error?.message ?? JSON.stringify(info.error)
          } else {
            const text = finalText(res?.parts)
            if (!opts.schema) {
              agent.outcomeText = truncate(text, 4000)
              return this.terminate(agent, "completed", text)
            }
            const ex = extractJson(text)
            if (!ex.ok) {
              // the whole reason (parse error or "cut off", plus what we received)
              // goes back to the model in the follow-up, so it fixes the right thing
              failure = `previous response was not valid JSON: ${ex.error}`
              agent.activity.push({ tool: "StructuredOutput", title: "invalid output", preview: ex.error, startedAt: Date.now(), endedAt: Date.now() })
            } else {
              if (ex.repaired) {
                this.logLine("log", `${label}: JSON output repaired (${ex.repaired})`)
                agent.activity.push({ tool: "StructuredOutput", title: "repaired output", preview: ex.repaired, startedAt: Date.now(), endedAt: Date.now() })
              }
              try {
                validateSchema(ex.value, opts.schema)
                agent.outcome = ex.value
                agent.outcomeText = truncate(JSON.stringify(ex.value, null, 2), 4000)
                return this.terminate(agent, "completed", ex.value)
              } catch (e: any) {
                failure = `previous JSON failed schema validation: ${e?.message ?? e}`
              }
            }
          }
        }

        // failed attempt: an answer that came back wrong is retried on our own
        // first (the model can fix it in a follow-up); an attempt that raised
        // goes straight to the user, who knows whether trying again makes sense
        autoAttempts++
        if (raised === undefined && autoAttempts < maxAuto) {
          followUp = { reason: failure, fresh: false }
          this.markDirty()
          continue
        }
        agent.status = "failed"
        agent.error = opts.schema && raised === undefined && !info.error ? `structured output failed after ${agent.attempts} attempts (${failure})` : failure
        agent.endedAt = Date.now()
        this.writeJournal({ type: "agent-done", id, status: "failed", error: agent.error, at: Date.now() })
        if (!this.holdFailed || this.stopRequested) {
          this.onAgentTerminal(agent)
          return null
        }
        const d = await this.holdForDecision(agent, "failed")
        if (d.kind === "skip") {
          this.onAgentTerminal(agent)
          return null
        }
        if (d.kind === "restart") {
          followUp = this.freshStart(agent, label, d.note)
          sessionId = agent.sessionId
        } else {
          // the task is repeated when it may never have reached the session
          followUp = { reason: agent.error, note: d.note, fresh: !hasTask() }
          if (d.note) agent.retryNote = d.note
        }
        agent.status = "running"
        agent.error = undefined
        agent.endedAt = undefined
        autoAttempts = 0
        this.markDirty()
      }
    } catch (e: any) {
      if (this.stopRequested || e instanceof RunAbortedError) return this.cancel(agent, "run stopped")
      if (this.stoppedAgents.has(id)) return this.cancel(agent, "stopped by user")
      agent.status = "failed"
      agent.error = errText(e)
      agent.endedAt = Date.now()
      this.onAgentTerminal(agent)
      this.writeJournal({ type: "agent-done", id, status: agent.status, error: agent.error, at: Date.now() })
      return null
    } finally {
      this.releaseSem()
      this.stoppedAgents.delete(id)
      this.pausedAgents.delete(id)
      this.runPausedAgents.delete(id)
      this.decisions.delete(id)
      this.agentModels.delete(id)
    }
  }

  private terminate(agent: AgentState, status: AgentStatus, value: any): any {
    agent.status = status
    agent.held = false
    agent.error = undefined
    agent.endedAt = Date.now()
    this.onAgentTerminal(agent)
    this.writeJournal({
      type: "agent-done",
      id: agent.id,
      status,
      result: truncate(JSON.stringify(value ?? null), 100_000),
      at: Date.now(),
    })
    return value
  }

  /** the agent is over without a result; the script gets null */
  private cancel(agent: AgentState, reason: string): null {
    agent.status = "cancelled"
    agent.held = false
    agent.error = reason
    agent.endedAt = Date.now()
    this.onAgentTerminal(agent)
    this.writeJournal({ type: "agent-done", id: agent.id, status: "cancelled", error: reason, at: Date.now() })
    return null
  }

  /**
   * The script keeps waiting for this agent while the user decides: R retries
   * in the same session (optionally with a note), X skips. The concurrency
   * slot is given back meanwhile so other agents are not starved. A run-level
   * stop resolves as skip.
   */
  private async holdForDecision(agent: AgentState, why: "failed" | "paused"): Promise<Decision> {
    if (why === "paused") {
      agent.status = "paused"
      agent.error = undefined
    }
    agent.held = true
    this.recount()
    // a run-level resume may already have queued the decision (the abort was
    // still in flight); then the agent is not actually going to wait — say nothing
    if (!this.decisions.has(agent.id)) {
      this.logLine(
        "log",
        why === "failed"
          ? `${agent.label} failed — R retries in its session, S starts over, X skips`
          : this.runPausedAgents.has(agent.id)
            ? `${agent.label} paused with the run — p resumes`
            : `${agent.label} paused — P resumes, R retries with a note, S starts over, X stops`,
      )
    }
    this.releaseSem()
    let d: Decision | undefined
    try {
      while (!(d = this.decisions.get(agent.id)) && !this.stopRequested && !this.stoppedAgents.has(agent.id)) {
        await sleep(300)
      }
      this.decisions.delete(agent.id)
    } finally {
      await this.acquireSem(Infinity)
    }
    this.pausedAgents.delete(agent.id)
    agent.held = false
    if (!d || this.stopRequested || this.stoppedAgents.has(agent.id)) return { kind: "skip" }
    if (d.kind === "retry") this.logLine("log", `${agent.label}: ${why === "paused" ? "resumed" : "retry"}${d.note ? " with your note" : ""}`)
    return d
  }

  /**
   * S: start the task over. The agent's session is dropped; the next attempt
   * opens a new one (see openSession), so its prompt is the full task again
   * (plus the user's note). Billed tokens/cost so far stay on the agent;
   * context, activity, live feed and tool count start from zero. An agent that
   * was never prompted keeps its still-empty session.
   */
  private freshStart(agent: AgentState, label: string, note?: string): FollowUp | undefined {
    if (agent.attempts) {
      if (agent.sessionId) this.sessionToAgent.delete(agent.sessionId)
      agent.sessionId = undefined
      this.carried.set(agent.id, { t: agent.tokens || 0, o: agent.outputTokens || 0, c: agent.cost || 0 })
      agent.restarts = (agent.restarts ?? 0) + 1
      agent.activity = []
      agent.liveFeed = undefined
      agent.liveText = undefined
      agent.toolCalls = 0
      agent.contextTokens = 0
      agent.outcomeText = undefined
      agent.continued = false
      this.logLine("log", `${label}: starting over in a fresh session${note ? " with your note" : ""}`)
    } else {
      this.logLine("log", `${label}: restart before it started — runs as planned${note ? " with your note" : ""}`)
    }
    agent.error = undefined
    agent.endedAt = undefined
    if (note) agent.retryNote = note
    this.recount()
    this.markDirty()
    return note ? { note, fresh: true } : undefined
  }

  /** open a child session for the agent and start tracking it */
  private async openSession(agent: AgentState, label: string): Promise<string> {
    const session = unwrap(await this.deps.client.session.create({
      body: { parentID: this.deps.mainSessionID, title: `wf/${this.state.name}/${label}` },
    }))
    const sessionId = session?.id
    if (typeof sessionId !== "string" || !sessionId) throw new Error("could not open a session for the agent (no session id returned)")
    this.trackSession(agent, sessionId)
    return sessionId
  }

  /** the agent runs in this session from now on: its usage and live activity are routed to it */
  private trackSession(agent: AgentState, sessionId: string): void {
    agent.sessionId = sessionId
    this.sessionToAgent.set(sessionId, agent.id)
    this.deps.onChildSession?.(agent.id, sessionId)
  }

  private async sessionExists(sessionId: string): Promise<boolean> {
    const get = this.deps.client.session.get
    if (!get) return true
    try {
      const info = unwrap(await get.call(this.deps.client.session, { path: { id: sessionId } }))
      if (!info || typeof info !== "object" || info.error) return false
      return typeof info.id !== "string" || info.id === sessionId
    } catch {
      return false
    }
  }

  /** pop the next journaled result for this (phase, label, prompt), if resuming */
  private takeReplay(phase: string, label: string, prompt: string): { result: any; agent: AgentState } | undefined {
    if (!this.replay) return undefined
    const list = this.replay.get(replayKey(phase, label, prompt))
    if (!list?.length) return undefined
    return list.shift()
  }

  /** pop the next unfinished-but-resumable agent for this (phase, label, prompt), if resuming */
  private takeContinuation(phase: string, label: string, prompt: string): AgentState | undefined {
    if (!this.continuable) return undefined
    const list = this.continuable.get(replayKey(phase, label, prompt))
    if (!list?.length) return undefined
    return list.shift()
  }

  private onAgentTerminal(agent: AgentState): void {
    agent.held = false
    this.recount()
    this.markDirty()
  }

  // --- model resolution -----------------------------------------------------

  private resolveModel(requested?: string): ModelRef | undefined {
    if (!requested) return this.parseModel(this.deps.defaultModel)
    const hit = this.lookupModel(requested)
    if (hit) return hit
    // not in the known set: fall back to session model and note it
    this.logLine("log", `model "${requested}" not found in available models; using session model for agent`)
    return this.parseModel(this.deps.defaultModel)
  }

  /**
   * "provider/model" or a bare model id → a known model, or undefined. With no
   * model list at hand (the provider listing failed) a "provider/model" form
   * is taken at face value, so the user can still switch models.
   */
  private lookupModel(requested: string): ModelRef | undefined {
    const direct = this.parseModel(requested.trim())
    if (direct) {
      if (this.deps.availableModels.has(`${direct.providerID}/${direct.modelID}`) || this.deps.availableModels.size === 0) return direct
      return undefined
    }
    const bare = requested.trim()
    for (const m of this.deps.availableModels) {
      const i = m.indexOf("/")
      if (m.slice(i + 1) === bare || m === bare) return this.parseModel(m)
    }
    return undefined
  }

  /**
   * Point an agent at another model. The attempt loop reads it before its next
   * prompt, so a queued agent starts with it and a running / held one continues
   * with it in the same session (opencode keeps the conversation across models).
   */
  private switchAgentModel(agent: AgentState, m: ModelRef, how: "user" | "run" | "resume" | "carried"): void {
    const label = this.resolveModelLabel(m)
    const was = agent.model
    this.agentModels.set(agent.id, m)
    agent.model = label
    agent.modelOverride = label
    if (how === "carried") this.logLine("log", `${agent.label}: keeps the model you switched it to (${label})`)
    else if (was !== label) this.logLine("log", `${agent.label}: model → ${label} (was ${was})${how === "run" ? " — run-wide switch" : ""}`)
  }

  /**
   * `opts.agentType` names an opencode agent (built-in "general" / "explore" or
   * one from the agent config) whose prompt, tools and permissions the
   * sub-agent runs with. Options this engine cannot honour are reported once
   * per agent instead of being dropped silently.
   */
  private resolveAgentType(opts: AgentOpts, label: string): string | undefined {
    for (const k of ["effort", "isolation"] as const) {
      if (opts[k] !== undefined) this.logLine("log", `${label}: option "${k}" is not supported by this engine and was ignored`)
    }
    const t = typeof opts.agentType === "string" ? opts.agentType.trim() : ""
    return t || undefined
  }

  private parseModel(s?: string): ModelRef | undefined {
    if (!s) return undefined
    const i = s.indexOf("/")
    if (i <= 0 || i === s.length - 1) return undefined
    return { providerID: s.slice(0, i), modelID: s.slice(i + 1), label: s }
  }

  // --- prompting -------------------------------------------------------------

  /**
   * First prompt: the task. Follow-up in the same session: what went wrong
   * (and the user's note) plus the output contract again — the task itself is
   * already in the conversation, so the agent continues instead of restarting.
   */
  private subagentPrompt(prompt: string, phase: string, opts: AgentOpts, followUp?: FollowUp): string {
    const parts: string[] = []
    const same = followUp && !followUp.fresh
    parts.push(`You are a sub-agent of a workflow run (workflow "${this.state.name}", phase "${phase}").`)
    if (same) {
      parts.push("This is a follow-up in the same session: your task is the TASK message earlier in this conversation.")
      if (followUp.reason) parts.push(`Your previous attempt did not go through — ${followUp.reason}.`)
      if (followUp.note) parts.push(`Note from the user: ${followUp.note}`)
      parts.push("Continue from where you left off. Everything you already found in this session still counts; do not start over or repeat work.")
    } else {
      parts.push("Your final message text is the machine return value of this task — treat it as data for the orchestrator, not a message to a human.")
      parts.push("- Be concise and factual. No conversational preamble, no summaries of what you did.")
      if (followUp?.note) {
        parts.push("")
        parts.push(`Note from the user: ${followUp.note}`)
      }
    }
    if (opts.schema) {
      parts.push("")
      parts.push("Respond with ONLY a single JSON object that matches this JSON Schema exactly. No markdown fences, no text before or after:")
      parts.push(JSON.stringify(opts.schema))
    } else {
      parts.push("")
      parts.push("Return the raw result text. If the result is code or JSON, a fenced block or bare value is fine.")
    }
    if (!same) {
      parts.push("")
      parts.push("--- TASK ---")
      parts.push(prompt)
    }
    return parts.join("\n")
  }

  // --- control (pause / stop) -------------------------------------------------

  private pollControl(): void {
    const p = controlPath(this.deps.runsRoot, this.runId)
    let raw: string | undefined
    try {
      raw = readFileSync(p, "utf8")
    } catch {
      return
    }
    let ctl: any
    try {
      ctl = JSON.parse(raw)
    } catch {
      return
    }
    if (!ctl || typeof ctl !== "object") return
    try {
      rmSync(p, { force: true })
    } catch {}
    const model = typeof ctl.model === "string" ? ctl.model.trim() || undefined : undefined
    if (typeof ctl.agentId === "string" && ctl.agentId) {
      this.controlAgent(ctl.agentId, String(ctl.action ?? ""), typeof ctl.note === "string" ? ctl.note.trim() || undefined : undefined, model)
      return
    }
    if (ctl.action === "model") {
      this.controlRunModel(model)
      return
    }
    // accept both shapes: {"stop":true} and {"action":"stop"}
    const wantStop = ctl.stop === true || ctl.action === "stop"
    const wantPause = ctl.pause === true || ctl.action === "pause"
    const wantResume = ctl.resume === true || ctl.action === "resume"
    if (wantPause && !this.paused && !this.stopRequested) {
      this.paused = true
      this.state.status = "paused"
      const n = this.pauseRunningAgents()
      this.logLine("log", n ? `paused by user — ${n} running agent${n === 1 ? "" : "s"} interrupted, sessions kept` : "paused by user")
      this.markDirty()
    }
    if (wantResume && this.paused) {
      this.paused = false
      if (this.state.status === "paused") this.state.status = "running"
      const n = this.resumeRunPausedAgents()
      this.logLine("log", n ? `resumed by user — ${n} agent${n === 1 ? "" : "s"} continue in their sessions` : "resumed by user")
      this.markDirty()
    }
    if (wantStop && !this.stopRequested) {
      this.stopRequested = true
      this.state.status = "running"
      this.logLine("log", "stop requested by user")
      this.markDirty()
      this.abortAll()
    }
  }

  /**
   * One agent, by the user: pause (abort, keep the session), resume, retry
   * (continue in the same session with the last error and an optional note),
   * message (a plain note delivered in the same session; the agent continues),
   * restart (abort, drop the session, start the task over in a fresh one),
   * stop (abort and hand null to the script).
   */
  private controlAgent(id: string, action: string, note?: string, model?: string): void {
    const a = this.state.agents[id]
    if (!a) {
      this.logLine("log", `no agent ${id} in this run`)
      return
    }
    if (this.stopRequested) return
    const live = a.status === "running" || a.status === "queued"
    const waiting = !!a.held
    switch (action) {
      case "model": {
        if (!model) {
          this.logLine("log", `${a.label}: no model given`)
          return
        }
        if (!live && !waiting) {
          this.logLine("log", `${a.label} is ${a.status}; the script already has its result — S after the run ends redoes it`)
          return
        }
        const m = this.lookupModel(model)
        if (!m) {
          this.logLine("log", `${a.label}: model "${model}" is not available; keeps ${a.model}`)
          return
        }
        if (this.resolveModelLabel(m) === a.model) {
          this.logLine("log", `${a.label} already runs on ${a.model}`)
          return
        }
        this.switchAgentModel(a, m, "user")
        this.continueWithNewModel(a)
        break
      }
      case "pause":
        if (!live) {
          this.logLine("log", `${a.label} is ${a.status}; nothing to pause`)
          return
        }
        this.pausedAgents.add(id)
        this.abortAgent(a)
        this.logLine("log", `${a.label}: pause requested`)
        break
      case "resume":
      case "retry":
      case "message":
        if (action === "message" && !note) {
          this.logLine("log", `${a.label}: empty message ignored`)
          return
        }
        if (waiting || live) {
          this.decisions.set(id, { kind: "retry", note })
          if (a.status === "running") {
            // steer a running agent: interrupt it, the loop continues with the note
            this.abortAgent(a)
            this.logLine("log", action === "message" ? `${a.label}: your message is delivered — interrupted, continues with it` : `${a.label}: interrupted, continues${note ? " with your note" : ""}`)
          } else if (action === "message") {
            this.logLine("log", `${a.label}: your message is delivered — continues with it`)
          }
        } else if (a.status === "completed") {
          this.logLine("log", `${a.label} already completed; retry it after the run ends (R on the run)`)
        } else {
          this.logLine("log", `${a.label}: the script already received null for it; retry after the run ends (R resumes the run)`)
        }
        break
      case "restart":
        if (waiting || live) {
          this.decisions.set(id, { kind: "restart", note })
          if (a.status === "running") {
            this.abortAgent(a)
            this.logLine("log", `${a.label}: restart requested — interrupted, starts over in a fresh session${note ? " with your note" : ""}`)
          } else {
            this.logLine("log", `${a.label}: restart requested${note ? " with your note" : ""}`)
          }
        } else if (a.status === "completed") {
          this.logLine("log", `${a.label} already completed; start it over after the run ends (S on the agent)`)
        } else {
          this.logLine("log", `${a.label}: the script already received null for it; start it over after the run ends (S resumes the run)`)
        }
        break
      case "stop":
      case "skip":
        if (!live && !waiting) {
          this.logLine("log", `${a.label} is already ${a.status}`)
          return
        }
        this.stoppedAgents.add(id)
        this.decisions.set(id, { kind: "skip" })
        if (a.status === "running") this.abortAgent(a)
        this.logLine("log", `${a.label}: stop requested (the script gets null)`)
        break
      default:
        this.logLine("log", `unknown agent action "${action}"`)
    }
    this.markDirty()
  }

  /** after a model switch: a running agent is interrupted, a held / paused one is released — both continue in their session */
  private continueWithNewModel(a: AgentState): void {
    if (a.status === "running") {
      this.decisions.set(a.id, { kind: "retry", ifInterrupted: true })
      this.abortAgent(a)
      this.logLine("log", `${a.label}: interrupted, continues on ${a.model}`)
    } else if (a.held) {
      this.decisions.set(a.id, { kind: "retry" })
      this.logLine("log", `${a.label}: ${a.status === "paused" ? "resumes" : "retries"} on ${a.model}`)
    }
    // queued: nothing to do, the first prompt picks the model up
  }

  /**
   * M: the whole run moves to another model — every agent that has not
   * finished switches now (running ones are interrupted and continue), and
   * every agent the script spawns from here on starts on it.
   */
  private controlRunModel(model?: string): void {
    if (this.stopRequested) return
    if (!model) {
      this.logLine("log", "run-wide model switch: no model given")
      return
    }
    const m = this.lookupModel(model)
    if (!m) {
      this.logLine("log", `model "${model}" is not available; nothing changed`)
      return
    }
    const label = this.resolveModelLabel(m)
    this.runModel = m
    this.state.modelOverride = label
    let n = 0
    for (const a of Object.values(this.state.agents)) {
      if (isSettled(a) || a.model === label) continue
      this.switchAgentModel(a, m, "run")
      this.continueWithNewModel(a)
      n++
    }
    this.logLine("log", `run switched to ${label}: ${n} unfinished agent${n === 1 ? "" : "s"} and every agent still to come`)
    this.markDirty()
  }

  /**
   * Run-level pause: interrupt every running agent the way P does (abort the
   * generation, keep the session, hold) and remember which ones, so the run-level
   * resume releases exactly those. Queued agents are held by waitIfPaused();
   * agents the user paused by hand are left to their own P.
   */
  private pauseRunningAgents(): number {
    let n = 0
    for (const a of Object.values(this.state.agents)) {
      if (a.status !== "running" || this.pausedAgents.has(a.id)) continue
      this.pausedAgents.add(a.id)
      this.runPausedAgents.add(a.id)
      this.abortAgent(a)
      n++
    }
    return n
  }

  /** Run-level resume: every agent still held by the run-level pause continues in its session. */
  private resumeRunPausedAgents(): number {
    let n = 0
    for (const id of this.runPausedAgents) {
      // no longer in pausedAgents → it finished, was skipped (X) or was resumed by hand meanwhile
      if (!this.pausedAgents.has(id) || !this.state.agents[id]) continue
      this.decisions.set(id, { kind: "retry" })
      n++
    }
    this.runPausedAgents.clear()
    return n
  }

  private abortAgent(a: AgentState): void {
    if (!a.sessionId) return
    this.deps.client.session
      .abort({ path: { id: a.sessionId } })
      .catch(() => {})
  }

  private abortAll(): void {
    for (const a of Object.values(this.state.agents)) {
      if (a.status === "running" && a.sessionId) {
        this.stoppedAgents.add(a.id)
        this.abortAgent(a)
      }
    }
  }

  private async waitIfPaused(): Promise<void> {
    while (this.paused && !this.stopRequested) {
      await sleep(300)
    }
    if (this.stopRequested) throw new RunAbortedError()
  }

  // --- concurrency pool --------------------------------------------------------

  private acquireSem(priority = 0): Promise<void> {
    if (this.sem < this.semMax) {
      this.sem++
      return Promise.resolve()
    }
    return new Promise((resolve) => this.waiters.push({ priority, seq: this.waiterSeq++, resolve }))
  }
  private releaseSem(): void {
    this.sem--
    if (!this.waiters.length) return
    // highest priority first, FIFO within a priority
    let best = 0
    for (let i = 1; i < this.waiters.length; i++) {
      const w = this.waiters[i]
      const b = this.waiters[best]
      if (w.priority > b.priority || (w.priority === b.priority && w.seq < b.seq)) best = i
    }
    const [next] = this.waiters.splice(best, 1)
    this.sem++
    next.resolve()
  }

  private outputTokensSpent(): number {
    return Object.values(this.state.agents).reduce((s, a) => s + (a.outputTokens || 0), 0)
  }

  // --- state persistence ---------------------------------------------------------

  private recount(): void {
    for (const p of this.state.phases) {
      p.done = p.agentIds.filter((id) => {
        const a = this.state.agents[id]
        return a && isSettled(a)
      }).length
    }
    const agents = Object.values(this.state.agents)
    this.state.agentCount = agents.length
    this.state.agentTotal = this.state.phases.reduce((n, p) => n + phaseTotal(p), 0)
    this.state.agentDone = agents.filter((a) => isSettled(a)).length
    this.state.totalTokens = agents.reduce((s, a) => s + (a.tokens || 0), 0)
    this.state.totalContextTokens = agents.reduce((s, a) => s + (a.contextTokens || 0), 0)
    this.state.totalCost = agents.reduce((s, a) => s + (a.cost || 0), 0)
  }

  private markDirty(): void {
    if (this.flushScheduled || !this.state) return
    this.flushScheduled = true
    this.flushTimer = setTimeout(() => {
      this.flushScheduled = false
      this.flushTimer = null
      this.flushNow()
    }, 400)
  }

  flushNow(): void {
    if (!this.state) return
    try {
      // a terminal state keeps the heartbeat of its last live moment, so a
      // reader can still tell "finished" from "engine vanished"
      if (this.state.status === "running" || this.state.status === "pending" || this.state.status === "paused") {
        this.state.heartbeatAt = Date.now()
        this.state.enginePid = process.pid
        this.state.engineHost = hostname()
      }
      mkdirSync(this.runDir, { recursive: true })
      writeFileSync(statePath(this.deps.runsRoot, this.runId), JSON.stringify(this.state, null, 2))
    } catch (e: any) {
      this.deps.log?.("error", `workflow state write failed: ${errText(e)}`)
    }
  }

  private writeJournal(entry: any): void {
    try {
      mkdirSync(this.runDir, { recursive: true })
      appendFileSync(journalPath(this.deps.runsRoot, this.runId), JSON.stringify(entry) + "\n")
    } catch {}
  }

  private logLine(kind: string, message: string): void {
    this.state.logs.push({ at: Date.now(), message })
    if (this.state.logs.length > 200) this.state.logs.splice(0, this.state.logs.length - 200)
    this.deps.log?.("info", `[${this.state.name}] ${message}`)
    this.markDirty()
  }

  private resolveScript(opts: RunOptions): { meta: any; body: string; raw: string; warnings: string[] } {
    let script: string | undefined = opts.script
    if (!script && opts.scriptPath) script = readFileSync(opts.scriptPath, "utf8")
    if (!script && opts.name) {
      const p = this.findSavedScript(opts.name)
      if (p) script = readFileSync(p, "utf8")
      else throw new Error(`saved workflow "${opts.name}" not found (looked in .opencode/workflows and ~/.config/opencode/workflows)`)
    }
    if (!script) throw new Error("Workflow requires one of: script (inline), scriptPath, or name")
    const parsed = parseScript(script)
    try {
      writeFileSync(join(this.runDir, "script.js"), script)
    } catch {}
    return { ...parsed, raw: script }
  }

  findSavedScript(name: string): string | undefined {
    const candidates = [
      join(this.deps.opencodeDir, "workflows", `${safeName(name)}.js`),
      join(this.deps.opencodeDir, "workflows", `${safeName(name)}`),
    ]
    for (const c of candidates) if (existsSync(c) && statSync(c).isFile()) return c
    return undefined
  }

  /** host is shutting down: mark the run stopped so the TUI never shows a zombie "running" */
  shutdown(reason: string): void {
    if (!this.state) return
    if (this.state.status === "completed" || this.state.status === "failed" || this.state.status === "stopped") return
    this.stopRequested = true
    this.abortAll()
    for (const a of Object.values(this.state.agents)) {
      if (a.status === "running" || a.status === "queued" || a.status === "paused") {
        a.status = "cancelled"
        a.error = reason
        a.endedAt = Date.now()
      }
      // a held failure keeps its error; the session stays and continues on resume
      a.held = false
    }
    this.recount()
    this.state.status = "stopped"
    this.state.endedAt = Date.now()
    this.state.error = this.state.error ?? reason
    this.logLine("stopped", reason)
    this.writeJournal({ type: "run-end", runId: this.runId, status: "stopped", at: Date.now(), reason })
    this.cleanupTimers()
    this.flushNow()
  }

  private cleanupTimers(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    if (this.controlTimer) clearInterval(this.controlTimer)
    if (this.flushTimer) clearTimeout(this.flushTimer)
  }
}

// --- helpers -----------------------------------------------------------------

function tokenTotal(t: any): number {
  if (!t) return 0
  return (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
}

/** prompt size of one API call: everything the model read, minus what it wrote */
function contextTokens(t: any): number {
  if (!t) return 0
  return (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
}

function finalText(parts: any[]): string {
  if (!parts) return ""
  const texts: string[] = []
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    if (p?.type === "text" && typeof p.text === "string") {
      texts.unshift(p.text)
    }
  }
  // last text part wins (final answer), fall back to all
  const last = texts.length ? texts[texts.length - 1] : ""
  return last.trim() || texts.join("\n")
}

function unwrap(res: any): any {
  if (res && typeof res === "object" && "data" in res) {
    const r = res as any
    if (r.error) {
      const msg = r.error?.data?.message ?? r.error?.message ?? "opencode API error"
      throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg))
    }
    return r.data
  }
  return res
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n) + `… [truncated ${s.length - n} chars]`
}

function errText(e: any): string {
  return e?.message ?? String(e)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** agents meta.phases declares up front (PhaseDef.agents) */
function countAgents(meta: { phases?: PhaseDef[] }): number {
  return (meta.phases ?? []).reduce((n, p) => n + phaseTotal({ agents: p.agents, agentIds: [] }), 0)
}

function safeName(n: string): string {
  return n.replace(/[^a-zA-Z0-9_-]/g, "-")
}

export type { Primitives }

/** human title for a tool call: host title → recognisable input field → tool name */
function toolTitle(tool: string, st: any): string {
  const t = typeof st?.title === "string" ? st.title.trim() : ""
  if (t) return oneLine(t).slice(0, 120)
  const input = st?.input
  if (input && typeof input === "object") {
    for (const k of ["command", "filePath", "path", "pattern", "query", "url", "description", "prompt", "title"]) {
      const v = (input as any)[k]
      if (typeof v === "string" && v.trim()) return oneLine(v).slice(0, 120)
    }
    for (const v of Object.values(input)) if (typeof v === "string" && v.trim()) return oneLine(v).slice(0, 120)
  }
  return String(tool)
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

function feedLine(text: string): string {
  return String(text ?? "").trim().replace(/\s+/g, " ").slice(0, 160)
}

function fmtSecs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`
}
