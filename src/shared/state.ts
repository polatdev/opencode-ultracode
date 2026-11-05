// Shared types between the server plugin (engine) and the TUI plugin (views).
// The state file written by the server is the single source of truth the TUI polls.

import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { basename } from "node:path"

export type RunStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped"

export type AgentStatus =
  | "queued"
  | "running"
  /** paused by the user (P in the TUI); its session is kept and continues on resume */
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"

export interface PhaseDef {
  title: string
  detail?: string
  model?: string
  /**
   * agents the phase is expected to spawn: a count, or their labels. They show
   * as pending rows (and count toward the run's progress) before the script
   * reaches them; a phase that spawns more simply grows
   */
  agents?: number | string[]
}

export interface PhaseState extends PhaseDef {
  /** 1-based progress index shown in the left pane */
  index: number
  /** agent ids that belong to this phase, in spawn order */
  agentIds: string[]
  /** how many of those agents reached a terminal state */
  done: number
}

export interface AgentActivity {
  /**
   * "tool" (default) for tool calls, "think" for a reasoning/thinking block,
   * "compact" for a context compaction (the host summarised the session because
   * its context filled up, or the user asked for it)
   */
  kind?: "tool" | "think" | "compact"
  /** host tool-call id (when the host sends one) — used to match updates */
  callId?: string
  /** tool name, e.g. "StructuredOutput" or "bash"; "think" / "compact" for the other kinds */
  tool: string
  /** short title / first words of the call */
  title: string
  /** preview of the result (truncated) */
  preview?: string
  startedAt: number
  endedAt?: number
}

export interface AgentState {
  id: string
  /** display label, e.g. "tip:design" */
  label: string
  /** phase title this agent runs under */
  phase: string
  phaseIndex: number
  status: AgentStatus
  /** resolved model, e.g. "anthropic/claude-sonnet-4" or "qwen3.8" */
  model: string
  /**
   * BILLED tokens: sum over every API call this agent made of
   * input+output+reasoning+cache read/write. Each call re-sends the whole
   * context, so this grows quadratically with tool-call count and is much
   * larger than the context size. Matches `cost`.
   */
  tokens: number
  /**
   * CONTEXT size: prompt tokens (input + cache read/write) of the LATEST API
   * call, i.e. how big the agent's context actually is right now.
   */
  contextTokens: number
  outputTokens: number
  cost: number
  toolCalls: number
  activity: AgentActivity[]
  prompt: string
  outcome?: unknown
  /** raw final text (truncated for display) */
  outcomeText?: string
  /** latest LLM text chunk seen while the agent is running (live view) */
  liveText?: string
  /** recent live activity (text chunks, thinking, tool calls, compactions), newest last, capped */
  liveFeed?: { at: number; kind: "text" | "tool" | "think" | "compact"; text: string }[]
  startedAt?: number
  endedAt?: number
  error?: string
  sessionId?: string
  /** true when this agent's result was replayed from a previous run of the same runId (resume) */
  replayed?: boolean
  /** true when this agent picked up its own earlier session after a resume (nothing was redone) */
  continued?: boolean
  /**
   * failed (or paused) while the script still waits for its result: the run is
   * blocked on a decision — retry in the same session (R) or skip with null (X)
   */
  held?: boolean
  /** how many prompts this agent has been sent (automatic retries and user retries included) */
  attempts?: number
  /** the last note the user attached to a retry */
  retryNote?: string
  /** how many times the user started this agent over in a fresh session (S) */
  restarts?: number
  /**
   * model the user switched this agent to (m in the TUI, or a run-wide M),
   * e.g. "anthropic/claude-haiku-4-5": every prompt from then on uses it, also
   * after a resume. `model` shows the same value once it is applied.
   */
  modelOverride?: string
}

export interface RunLogEntry {
  at: number
  message: string
}

export interface RunState {
  runId: string
  status: RunStatus
  /** workflow meta */
  name: string
  description: string
  whenToUse?: string
  /** phases in display order (from meta.phases, plus any discovered) */
  phases: PhaseState[]
  /** every agent, in spawn order */
  agents: Record<string, AgentState>
  /** agent ids in spawn order */
  agentOrder: string[]
  logs: RunLogEntry[]
  /** total agents spawned so far */
  agentCount: number
  /**
   * spawned agents plus the ones meta.phases still expects (see PhaseDef.agents):
   * the denominator of the run's progress. Missing in state files of older runs.
   */
  agentTotal?: number
  /** agents that reached a terminal state */
  agentDone: number
  startedAt: number
  endedAt?: number
  /** total BILLED tokens across all agents (see AgentState.tokens) */
  totalTokens: number
  /** sum of every agent's current context size (see AgentState.contextTokens) */
  totalContextTokens: number
  totalCost: number
  /** resolved script path (for save) */
  scriptPath?: string
  /** the workflow's final return value (stringified for storage) */
  result?: string
  /** error message if failed */
  error?: string
  /** the directory this run was created in */
  directory: string
  /** opencode session that started the run; the result turn is delivered here (also after a resume) */
  mainSessionID?: string
  /** model the starting session used; agents without an explicit model inherit it (needed to resume) */
  defaultModel?: string
  /**
   * model the user switched the whole run to (M in the TUI): every agent that
   * still has to run, including ones the script spawns later, uses it instead
   * of the script's choice. Kept across a resume.
   */
  modelOverride?: string
  /** the script's `args` value, kept so a resume re-runs the script with the same input */
  args?: unknown
  /** set when the run was resumed after its engine died (opencode exit/crash) */
  resumedAt?: number
  /** how many times the run has been resumed */
  resumeCount?: number
  /** pid of the process driving this run — lets a reader PROVE the engine is gone */
  enginePid?: number
  /** host that `enginePid` is valid on; a pid from another host says nothing */
  engineHost?: string
  /** wall clock of the last write by a live engine (heartbeats every ~2s) */
  heartbeatAt?: number
}

/** the engine heartbeats state.json every ~2s; a live run whose heartbeat is
 *  this old is *suspected* dead (only the pid check can confirm it) */
export const STALE_AFTER_MS = 20_000

/**
 * Is the process that drives this run still there?
 * - "alive"/"dead" come from the recorded pid (proof, same host only)
 * - "unknown" means we can only guess from the heartbeat age — a long-blocked
 *   engine and a crashed one look the same, so callers must not treat a stale
 *   heartbeat alone as a death certificate.
 */
export function engineLiveness(
  state: Pick<RunState, "enginePid" | "engineHost" | "heartbeatAt" | "startedAt">,
  now: number,
  env: { hostname: string; pidAlive: (pid: number) => boolean | undefined },
): "alive" | "dead" | "unknown" {
  const pid = state.enginePid
  if (pid && pid > 0 && (!state.engineHost || state.engineHost === env.hostname)) {
    const alive = env.pidAlive(pid)
    if (alive === true) return "alive"
    if (alive === false) return "dead"
  }
  const beat = state.heartbeatAt ?? state.startedAt
  if (beat && now - beat <= STALE_AFTER_MS) return "alive"
  return "unknown"
}

/**
 * control.json written by the TUI. A live engine polls it for pause/resume/stop.
 * `resume` on a run with no live engine (opencode exited while it ran) asks the
 * server plugin to restart the run: completed agents replay from the journal,
 * the rest continue in their own sessions.
 *
 * With `agentId` the action targets ONE agent of a live run:
 * - `pause`  aborts the agent's current generation; its session is kept
 * - `resume` continues a paused agent in the same session
 * - `retry`  continues a failed/paused/running agent in the same session with
 *            its last error and the optional `note` appended to the prompt
 * - `message` delivers `note` to the agent in its session as a plain message
 *            from the user: a running agent is interrupted and continues with
 *            it, a paused or held one continues with it
 * - `restart` aborts the agent, drops its session and starts the task over in
 *            a fresh session (the optional `note` goes with the task); the
 *            script keeps waiting for the result
 * - `stop`   aborts the agent and hands `null` to the script (skip)
 * - `model`  switches the agent to `model` ("provider/model", or a bare model
 *            id) and continues it: a running agent is interrupted and goes on
 *            in its session with the new model, a paused or held one continues
 *            with it, a queued one starts with it. Without `agentId` the whole
 *            run switches: every agent that has not finished, plus every agent
 *            the script spawns from now on
 * `retry` / `restart` / `model` on a run with no live engine resume the whole
 * run and continue (or start over) that agent with the note / model.
 */
export interface ControlState {
  action?: "pause" | "resume" | "stop" | "retry" | "restart" | "message" | "model"
  agentId?: string
  note?: string
  /** with action "model": the model to switch to */
  model?: string
  pause?: boolean
  resume?: boolean
  stop?: boolean
  at?: number
}

/** true when the script has this agent's final answer (null counts) */
export function isSettled(a: Pick<AgentState, "status" | "held">): boolean {
  return a.status !== "queued" && a.status !== "running" && a.status !== "paused" && !a.held
}

/**
 * The agents a phase still expects but the script has not spawned yet, one
 * entry per slot: its planned label, or "" when meta only gave a count. A
 * spawned agent fills the slot with its own label, else the first free one.
 */
export function pendingSlots(p: Pick<PhaseState, "agents" | "agentIds">, agents: Record<string, Pick<AgentState, "label">>): string[] {
  const plan = p.agents
  const left = plannedCount(plan) - p.agentIds.length
  if (left <= 0) return []
  const free = Array.isArray(plan) ? plan.map(String) : []
  let unmatched = 0
  for (const id of p.agentIds) {
    const i = free.indexOf(agents[id]?.label ?? "")
    if (i >= 0) free.splice(i, 1)
    else unmatched++
  }
  free.splice(0, unmatched)
  while (free.length < left) free.push("")
  return free
}

/** agents shown for a phase: spawned plus pending */
export function phaseTotal(p: Pick<PhaseState, "agents" | "agentIds">): number {
  return Math.max(plannedCount(p.agents), p.agentIds.length)
}

function plannedCount(plan: PhaseDef["agents"]): number {
  return Array.isArray(plan) ? plan.length : typeof plan === "number" ? plan : 0
}

/** denominator of a run's progress (older state files have no agentTotal) */
export function runTotal(r: Pick<RunState, "agentTotal" | "agentCount">): number {
  return Math.max(r.agentTotal ?? 0, r.agentCount)
}

// --- wire helpers -----------------------------------------------------------

/**
 * Where run artifacts (state.json, journal.jsonl, script.js, control.json) live:
 * /tmp/opencode-workflows/<project-name>-<hash6>. Runs are scratch data, so they
 * stay out of the project tree; the hash suffix keeps two projects with the same
 * folder name (e.g. two "api" checkouts) from sharing a run list.
 * Saved workflows (<name>.js) are project assets and stay under workflowRoot().
 */
export function runsRoot(worktree: string): string {
  const base = process.platform === "win32" ? tmpdir() : "/tmp"
  const name = (basename(worktree) || "project").replace(/[^a-zA-Z0-9._-]/g, "-")
  const hash = createHash("sha1").update(worktree).digest("hex").slice(0, 6)
  return `${base}/opencode-workflows/${name}-${hash}`
}
export function runDir(runsRootDir: string, runId: string): string {
  return `${runsRootDir}/${runId}`
}
export function statePath(runsRootDir: string, runId: string): string {
  return `${runDir(runsRootDir, runId)}/state.json`
}
export function controlPath(runsRootDir: string, runId: string): string {
  return `${runDir(runsRootDir, runId)}/control.json`
}
export function journalPath(runsRootDir: string, runId: string): string {
  return `${runDir(runsRootDir, runId)}/journal.jsonl`
}
/** saved (named) workflow scripts: <worktree>/.opencode/workflows/<name>.js */
export function workflowRoot(worktree: string): string {
  return `${worktree}/.opencode/workflows`
}
