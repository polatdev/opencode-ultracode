---
name: workflow-authoring
description: "Reference for authoring opencode workflow scripts: meta block, agent()/parallel()/pipeline()/phase()/log(), passing results between agents, structured output schemas, quality patterns. Use ONLY when writing or editing a workflow script for the workflow tool."
---

# Workflow authoring (opencode-workflow)

A workflow structures work across many agents — to be comprehensive (decompose and
cover in parallel), to be confident (independent perspectives and adversarial checks
before committing), or to take on scale one context can't hold (migrations, audits,
broad sweeps). The script is where you encode that structure: what fans out, what
verifies, what synthesizes.

Hybrid tip: scout inline first (list the files, scope the diff) to discover the
work-list, then call the `workflow` tool and pipeline over it.

## Meta block (required, pure literal)

Every script starts with:

```js
export const meta = {
  name: 'find-flaky-tests',
  description: 'Find flaky tests and propose fixes', // one line, shown in the approval dialog
  whenToUse: 'when tests are flaky',                // optional
  phases: [                                          // optional; one entry per phase() call
    { title: 'Scan', detail: 'grep test logs for retries', agents: ['scan:unit', 'scan:e2e'] },
    { title: 'Fix', detail: 'one agent per flaky test' },
    { title: 'Report', agents: 1 },
  ],
}
```

- `meta` must be a PURE LITERAL — no variables, function calls, spreads, template strings.
- Use the SAME phase titles in `meta.phases` as in `phase()` calls (and `opts.phase`).
  A title that differs opens an extra phase and leaves the declared one empty.
- `agents` — the agents a phase will spawn: a count (`agents: 3`) or their labels
  (`agents: ['scan:unit', 'scan:e2e']`, same strings as `opts.label`). /workflows lists
  them as pending from the start and counts them in the run's progress, so the user
  sees the whole plan instead of only the phases reached so far. Declare it for every
  phase whose fan-out is fixed; omit it when the count depends on earlier results
  (one agent per finding) — such a phase grows as its agents spawn.
- `name` is used for saving (`s` in /workflows) and for invoking saved workflows by name.

## Script body primitives

- `agent(prompt, opts?)` → spawns a sub-agent in an isolated child session; resolves to
  its structured result (with `schema`) or final text (without). Resolves to `null` if
  the run is stopped or the user stops or skips the agent — filter with `.filter(Boolean)`.
  A failed agent does not resolve to `null` on its own: the script waits on that one
  result while the user retries it with a note (R), restarts it from scratch in a fresh
  session (S) or skips it (X) in /workflows. Other agents keep running meanwhile. With
  a `schema`, one automatic follow-up in the same session comes first.
  - `opts.label` — display name (shown in /workflows), e.g. `'tip:design'`
  - `opts.phase` — assign to a progress group (use inside pipeline/parallel stages)
  - `opts.schema` — JSON Schema with a top-level `type: 'object'`; the agent is told to
    answer with one JSON object and the answer is validated against it. Enforced
    keywords: `type`, `enum`, `properties`, `required`, `items`, `additionalProperties`.
    Anything else (`minItems`, `minimum`, `pattern`, `oneOf`, …) reaches the agent as
    part of the instruction but is not checked — check it in the script if it matters.
  - `opts.model` — e.g. `'anthropic/claude-sonnet-4'`; omit to inherit the session model
  - `opts.agentType` — opencode agent to run as: `'explore'` (read-only search), `'general'`,
    or any agent from the project's config. Omit for the default agent. Sub-agents never get
    the `workflow` tool, so a script cannot nest workflows.
  - These are all the options. `isolation`, `effort`, timeouts and the like are ignored
    (with a line in the run log).
  - **`agent()` returns a Promise — ALWAYS `await` it** (or hand it to `parallel()` /
    `pipeline()`). `const a = agent(...)` without `await` does NOT run agents "in the
    background and collect later": `a` is a pending Promise, so `if (a)` and
    `.filter(Boolean)` are always true, `JSON.stringify({ a })` is `{"a":{}}` and
    `${a}` is `[object Promise]` — the next agent gets empty data and the run still
    "succeeds". The runtime rejects a script whose un-awaited agent promise reaches a
    prompt or string, and logs a warning when one is simply never awaited. For fan-out
    write `const [a, b] = await parallel([() => agent(...), () => agent(...)])`.
- `parallel(thunks)` → run `Array<() => Promise>` concurrently; BARRIER (awaits all).
  A throwing thunk yields `null` in the result array — the call never rejects.
- `pipeline(items, stage1, stage2, ...)` → run each item through all stages INDEPENDENTLY,
  no barrier between stages. Each stage is called with `(prev, item, index)`: `prev` is
  what the previous stage returned, and for the first stage it is the item itself — so
  `item => agent(...)` works as a first stage and `(result, item) => ...` after it.
  Resolves to one final value per item. A throwing stage drops that item to `null` and
  skips its remaining stages.
  When more agents are requested than can run at once, a later stage gets the next
  free slot before queued earlier-stage agents, so finished items flow through to the
  end instead of waiting for every item to clear the first stage.
- `phase(title)` → start a display phase; subsequent agents group under it.
- `log(message)` → narrator line in /workflows.
- `args` → value passed via the tool's `args` input (undefined if omitted).
- `return value` → the script's return value is the result of the run. It is delivered
  as a new turn to the session that started the workflow (objects are JSON-stringified;
  cut at 200,000 characters). Without a `return`, that session learns only that the run
  finished.
- There is no token budget: a run is never capped, so size the fan-out by what the
  task needs, not by cost. (The `budget` global exists, but `budget.total` is `null`
  and `budget.remaining()` is `Infinity`; `budget.spent()` is the output tokens used
  so far.)

**DEFAULT TO pipeline().** Use `parallel()` (a barrier) only when stage N genuinely needs
ALL of stage N-1's results at once (dedup across findings, early-exit on zero, comparing
"the other findings"). Otherwise a barrier wastes the fast finders' time.

## Passing results: nothing travels on its own

A sub-agent starts with an empty context. It receives one line naming the workflow and
its phase, the output contract, and the prompt string you wrote. It does not see the
conversation that led to the workflow, `args`, or anything another agent found.
Whatever it needs has to be in that string: the goal, the paths, the constraints, and
the earlier results it should build on.

What comes back is only the value `agent()` resolves to:

- With `schema`: the validated object. Use it for everything a later step reads, and
  name the fields that step needs (`file`, `line`, `evidence`, `severity`), so nothing
  depends on how the agent happens to phrase its answer.
- Without `schema`: the last text block of the agent's final message — not what it
  wrote or found before that. Sub-agents are told to keep this text short and not to
  recap their work, so a schema-less agent returns a brief answer, not a report. When
  you want long-form text back (the final report), say in the prompt what it must
  contain and that the whole answer is the deliverable.

To hand a result to a later agent, put it into that agent's prompt as text:

- Objects and arrays go through `JSON.stringify(...)`. `${someObject}` puts
  `[object Object]` into the prompt; the run log reports it, but by then the agent is
  already working without the data.
- Drop `null`s (skipped agents, dropped pipeline items) before passing a list on, and
  decide what happens when nothing came back: `log()` it and `return` early instead of
  asking an agent to synthesize an empty list.
- Pass what the next step needs rather than everything: every embedded result is
  context the receiving agent pays for. Select fields, or for bulky material have the
  earlier agent write a file and return its path — all agents work in the same
  project directory.
- End with `return`. A final synthesis agent whose answer you return is usually the
  right last step: the starting session gets a finished result instead of raw findings.

A complete script with the hand-offs in place:

```js
export const meta = {
  name: 'audit-route-auth',
  description: 'Find routes that skip the auth check and write a report',
  phases: [
    { title: 'Scan', agents: ['scan'] },
    { title: 'Review', detail: 'one agent per route file' },
    { title: 'Report', agents: ['report'] },
  ],
}

const FILES = { type: 'object', properties: { files: { type: 'array', items: { type: 'string' } } }, required: ['files'] }
const FINDINGS = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { file: { type: 'string' }, line: { type: 'number' }, problem: { type: 'string' }, evidence: { type: 'string' } },
        required: ['file', 'problem', 'evidence'],
      },
    },
  },
  required: ['findings'],
}

phase('Scan')
const scan = await agent(
  'List every route file under src/routes, as paths relative to the project root.',
  { label: 'scan', agentType: 'explore', schema: FILES },
)
const files = scan?.files ?? []
if (!files.length) return 'No route files found under src/routes; nothing was reviewed.'

// each file is reviewed on its own; the file path is the only input the reviewer needs
const reviews = await pipeline(
  files,
  file => agent(
    `Review ${file} for handlers that can be reached without an auth check. Report only what you confirmed by reading the code, and quote the line as evidence.`,
    { label: `review:${file}`, phase: 'Review', schema: FINDINGS },
  ),
)
const done = reviews.filter(Boolean)
const findings = done.flatMap(r => r.findings)
log(`${findings.length} findings from ${done.length}/${files.length} files`)

phase('Report')
// the report agent sees the findings only because they are embedded here
return await agent(
  `Write the audit report in Markdown: one section per file, most severe first, each finding with its evidence. Your whole answer is the report.\n\nFindings (JSON):\n${JSON.stringify(findings, null, 2)}`,
  { label: 'report' },
)
```

## Constraints in scripts

- Plain JavaScript (not TypeScript). No filesystem, no Node API, no network.
  `console.*` throws — use `log()`.
- `Date.now()`, `Math.random()`, and no-arg `new Date()` THROW (determinism for resume:
  a resumed run replays every agent whose phase, label and prompt are unchanged).
  Pass timestamps in via `args`; vary prompts/labels by index instead of randomness.
- Concurrency is capped (~min(16, cpus-2) parallel agents); the total agent cap is 1000.
- All agents work in the same project directory at the same time; there is no
  per-agent worktree. Give agents that edit files disjoint sets of files, and keep
  project-wide commands (formatters, test suites, git) for a single agent that runs
  after the parallel part.
- Sub-agents run in their own sessions with the project's tools and permissions — for
  long autonomous runs, pre-allow the tools agents need, or start opencode with
  `ULTRACODE_AUTO_ALLOW=1` (or a type list like `bash,edit`) so sub-agent permission
  prompts are approved automatically. The chat session itself keeps asking.

## Quality patterns

- Adversarial verify: N independent skeptics per finding prompted to REFUTE; kill if
  ≥majority refute.
- Perspective-diverse verify: distinct lenses (correctness, security, perf, repro)
  instead of N identical refuters.
- Judge panel: N independent attempts from different angles, scored by parallel judges,
  synthesize from the winner.
- Loop-until-dry: keep spawning finders until K consecutive rounds return nothing new.
- Multi-modal sweep: parallel agents each searching a different way (by-container,
  by-content, by-entity).
- Completeness critic: final agent asks "what's missing?" — its findings become the
  next round.
- No silent caps: `log()` anything you truncate top-N or drop.

## Scale

"find any bugs" → a few finders, single-vote verify. "thoroughly audit this" → larger
finder pool, 3-vote adversarial pass, synthesis stage. Every run asks the user to
approve the plan first — name, description, and the phases with their declared agent
counts — so declare `agents` where the fan-out is fixed and keep the plan proportional
to the task.
