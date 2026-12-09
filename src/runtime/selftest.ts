// Standalone engine test: runs workflow scripts against a mocked opencode client.
// Usage: node src/runtime/selftest.ts

import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert"
import { generateRunId, loadPriorRun, RunEngine } from "./engine.ts"
import { parseScript } from "./script.ts"
import { extractJson, validateSchema } from "./schema.ts"
import { engineLiveness, pendingSlots, phaseTotal, type PhaseDef, type RunState } from "../shared/state.ts"

const tmp = mkdtempSync(join(tmpdir(), "wf-selftest-"))
const opencodeDir = join(tmp, ".opencode")
const runsRoot = join(tmp, "runs")

let sessionSeq = 0
let promptCount = 0
const seenSessions: string[] = []

const fakeClient = {
  session: {
    async create(args: any) {
      const id = `ses_fake_${++sessionSeq}`
      seenSessions.push(id)
      console.log(`  [mock] session.create  title=${args.body?.title} -> ${id}`)
      return { id, parentID: args.body?.parentID }
    },
    async prompt(args: any) {
      promptCount++
      const id = args.path.id
      const text = String(args.body?.parts?.[0]?.text ?? "")
      console.log(`  [mock] session.prompt  ${id} model=${args.body?.model ? JSON.stringify(args.body.model) : "(inherit)"} chars=${text.length}`)
      // emulate the model: if the task asks for JSON tips, return JSON; synthesis returns JSON report
      if (/\bJSON\b/i.test(text)) {
        if (/synthes/i.test(text)) {
          const extracted = text.match(/\[.*\]/s)?.[0]
          let parsed: any[] = []
          try {
            parsed = JSON.parse(extracted ?? "[]")
          } catch {}
          const best = parsed.slice(0, 3).map((p: any) => p?.tip ?? "")
          return {
            info: assistantMsg(id),
            parts: [{ type: "text", id: "p1", sessionID: id, messageID: "m1", text: JSON.stringify({ report: { count: best.length, best }, }) }],
          }
        }
        const angleMatch = text.match(/about (\w+) multi-agent workflows/i)
        const angle = angleMatch?.[1] ?? "general"
        return {
          info: assistantMsg(id),
          parts: [{ type: "text", id: "p1", sessionID: id, messageID: "m1", text: JSON.stringify({ angle: `${angle} multi-agent workflows: mock tip`, tip: `A mock tip about ${angle}.` }) }],
        }
      }
      return {
        info: assistantMsg(id),
        parts: [{ type: "text", id: "p1", sessionID: id, messageID: "m1", text: "plain text answer" }],
      }
    },
    async abort(args: any) {
      console.log(`  [mock] session.abort ${args.path.id}`)
      return true
    },
  },
}

function assistantMsg(sessionID = "x") {
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    sessionID,
    role: "assistant",
    time: { created: Date.now(), completed: Date.now() },
    parentID: "p",
    modelID: "mock-model",
    providerID: "mock",
    mode: "workflow",
    path: { cwd: "/", root: "/" },
    cost: 0.001,
    tokens: { input: 10_000, output: 3_600, reasoning: 0, cache: { read: 20_000, write: 500 } },
  }
}

const DEMO = `
export const meta = {
  name: "demo-fanout",
  description: "Demo: 3 agents write tips on multi-agent workflows, 1 agent synthesizes",
  phases: [
    { title: "Generate", detail: "3 agents, one tip each" },
    { title: "Synthesize", detail: "merge the tips into the final set" },
  ],
}

const ANGLES = ["design", "execution", "debugging"]

phase("Generate")
const results = await parallel(ANGLES.map((a) => () =>
  agent(
    \`Write one concise tip (2-3 sentences) about \${a.toUpperCase()} multi-agent workflows: concurrency limits, token budget, and isolation. Respond with JSON.\`,
    {
      label: \`tip:\${a}\`,
      schema: { type: "object", properties: { angle: { type: "string" }, tip: { type: "string" } }, required: ["angle", "tip"] },
    },
  ),
))
const tips = results.filter(Boolean)
log(\`\${tips.length}/\${ANGLES.length} tips generated\`)

phase("Synthesize")
const final = await agent(
  \`Synthesize these tips into the single best set (pick up to 3). Respond with JSON. Tips: \${JSON.stringify(tips, null, 2)}\`,
  {
    label: "tip:synthesis",
    schema: { type: "object", properties: { report: { type: "object" } }, required: ["report"] },
  },
)
return { tips, final }
`

async function main() {
  // ---- test 1: meta parsing ------------------------------------------------
  console.log("test 1: parseScript meta + body")
  const parsed = parseScript(DEMO)
  assert.equal(parsed.meta.name, "demo-fanout")
  assert.equal(parsed.meta.phases?.length, 2)
  assert.ok(!/^export\s+const\s+meta/m.test(parsed.body.trimStart()), "body should not retain meta")
  assert.ok(parsed.body.includes("parallel("))
  console.log("  ok: meta parsed, body clean")

  const bad = () => parseScript("const meta = { name: 'x' };\nagent('hi')")
  assert.throws(bad, /must start with/)
  // meta is PARSED, not evaluated: every impure form is rejected up front with a
  // position, instead of slipping past a regex and blowing up at eval time
  const impure: Array<[string, RegExp]> = [
    [`export const meta = { name: "x", description: f() };\nphase("a")`, /`f` is not a literal.*line 1:/],
    [`export const meta = { name: "x", description: NAME };\nphase("a")`, /`NAME` is not a literal/],
    [`export const meta = { name: "x", description: \`hi \${x}\` };\nphase("a")`, /template strings are not allowed/],
    [`export const meta = { name: "x", go() { return 1 } };\nphase("a")`, /`go\(\.\.\.\)` is a method/],
    [`export const meta = { name: "x", description: "a" + "b" };\nphase("a")`, /expected `,` or `}`/],
    [`export const meta = { name: "x", ...rest };\nphase("a")`, /computed or spread keys/],
    [`export const meta = { name: "x", description: () => 1 };\nphase("a")`, /pure object literal/],
  ]
  for (const [src, re] of impure) {
    assert.throws(() => parseScript(src), re, `should reject: ${src.split("\n")[0]}`)
  }
  // ...while every legal literal form still parses, comments and trailing commas included
  const ok = parseScript(
    `export const meta = {
  name: "x", // the name
  description: 'it\\'s fine',
  /* block */ whenToUse: "later",
  phases: [{ title: "A", detail: "d" }, { title: "B" },],
}
phase("A")`,
  )
  assert.equal(ok.meta.name, "x")
  assert.equal(ok.meta.description, "it's fine")
  assert.equal(ok.meta.phases?.length, 2)
  assert.ok(ok.body.includes('phase("A")') && !/export\s+const\s+meta/.test(ok.body))
  console.log(`  ok: invalid scripts rejected (${impure.length} impure forms), literals + comments accepted`)

  // ---- test 1b: schema validation ------------------------------------------
  console.log("test 1b: additionalProperties:false keeps declared-but-optional properties")
  {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "number" }, note: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    }
    validateSchema({ a: "x" }, schema)
    validateSchema({ a: "x", b: 2, note: "opt" }, schema) // optional, declared → must pass
    assert.throws(() => validateSchema({ a: "x", other: 1 }, schema), /additional property not allowed/)
    assert.throws(() => validateSchema({ b: 2 }, schema), /missing required property "a"/)
    // additionalProperties:false with no `required` at all must still be enforced
    const noReq = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false }
    validateSchema({ a: "x" }, noReq)
    assert.throws(() => validateSchema({ a: "x", z: 1 }, noReq), /additional property not allowed/)
    console.log("  ok: optional properties accepted, undeclared ones rejected")
  }

  // ---- test 1d: un-awaited agent() lint -----------------------------------------
  console.log("test 1d: parseScript rejects agent() promises that leak into prompts, warns on lost ones")
  {
    const wrap = (body: string) => `export const meta = {\n  name: 'x',\n  description: 'd',\n}\n${body}`
    // the shape that bit a real run: fan-out stored without await, stringified into the verify prompt
    const leak = wrap(`const a = agent('x', { schema: {} })\nconst b = agent('y')\nlog('research done')\nconst v = await agent('verify ' + JSON.stringify({ a, b }))\nreturn { a, b, v }`)
    assert.throws(() => parseScript(leak), /line 5: `a` holds an un-awaited agent\(\) promise and is put into a prompt/)
    assert.throws(() => parseScript(leak), /line 6: `b` holds an un-awaited/)
    assert.throws(() => parseScript(wrap("const a = agent('x')\nawait agent(`verify ${a}`)")), /`a` holds an un-awaited.*put into a prompt/)
    assert.throws(() => parseScript(wrap("const a = agent('x')\nawait agent('verify ' + a)")), /`a` holds an un-awaited.*put into a prompt/)
    // a discarded call is always an error: the run would end without waiting for it
    assert.throws(() => parseScript(wrap("log('hi')\nagent('x')\nlog('bye')")), /line 6: agent\(\) is called without `await` and its result is discarded/)
    assert.throws(() => parseScript(wrap("log('hi'); agent('x')")), /result is discarded/)
    assert.throws(() => parseScript(wrap("if (args)\n  agent('x')")), /result is discarded/)
    // never read as a promise but not stringified either → warning, run proceeds
    const warned = parseScript(wrap("const a = agent('x')\nif (a) log('ok')"))
    assert.equal(warned.warnings.length, 1)
    assert.match(warned.warnings[0], /line 5: `a` holds an un-awaited agent\(\) promise and is never awaited/)
    // every legitimate way of consuming the promise passes clean
    const clean = [
      "const a = await agent('x')\nlog(a)",
      "const [a, b] = await parallel([() => agent('x'), () => agent('y')])\nlog(a + b)",
      "const pa = agent('x')\nconst pb = agent('y')\nconst [a, b] = await Promise.all([pa, pb])\nlog(a + b)",
      "const p = agent('x')\nlog('started')\nconst r = await p\nlog(r)",
      "const p = agent('x')\nreturn p",
      "const p = agent('x')\np.then((r) => log(r))",
      "const a = await\n  agent('x')\nlog(a)",
      "await pipeline([1], (x) =>\n  agent('x ' + x), (r) => agent('v ' + r))",
      // agent( inside strings and comments is text, not a call
      "const a = await agent('call agent(x) and\\n agent(y)')\n// agent('nope')\n/* agent('nope') */\nlog(`${a} agent(`)",
    ]
    for (const body of clean) {
      const r = parseScript(wrap(body))
      assert.deepEqual(r.warnings, [], `should be clean: ${body.split("\n")[0]}`)
    }
    console.log(`  ok: ${clean.length} clean shapes accepted, leaked/discarded promises rejected with line numbers, lost ones warned`)
  }

  // ---- test 1c: JSON extraction ----------------------------------------------
  console.log("test 1c: extractJson takes the outermost value, repairs common slips, and explains failures")
  {
    // prose around a nested object: the OUTER object wins (the old lastIndexOf('{') picked the inner one)
    const nested = extractJson('Here is the result: {"a":{"b":[1,2]},"c":"x"} hope it helps')
    assert.deepEqual(nested, { ok: true, value: { a: { b: [1, 2] }, c: "x" } })
    // prose around an array: the array, not its last element
    const arr = extractJson('Findings: [{"f":1},{"f":2}] done')
    assert.ok(arr.ok && Array.isArray(arr.value) && arr.value.length === 2, JSON.stringify(arr))
    // brackets inside strings do not confuse the scan
    const braces = extractJson('{"code":"if (a) { return [1]; }","n":1}')
    assert.ok(braces.ok && (braces.value as any).n === 1, JSON.stringify(braces))
    // fenced block still works
    const fenced = extractJson('Sure:\n```json\n{"ok":true}\n```\n')
    assert.deepEqual(fenced, { ok: true, value: { ok: true } })
    // raw line break inside a string + trailing comma: repaired, and the repair is reported
    const slips = extractJson('{"notes":"line one\nline two",}')
    assert.ok(slips.ok && (slips.value as any).notes === "line one\nline two", JSON.stringify(slips))
    assert.ok(slips.ok && /escaped 1 raw control character/.test(slips.repaired ?? "") && /removed 1 trailing comma/.test(slips.repaired ?? ""), JSON.stringify(slips))
    // cut off (output limit): no inner object is mistaken for the answer, the error says so
    const cut = extractJson('{"matches":[{"file":"a.ts","score":0.9},{"file":"b.ts"')
    assert.ok(!cut.ok, "a truncated response must not resolve to an inner object")
    assert.ok(!cut.ok && /cut off/.test(cut.error) && /`\{` opened at offset 0/.test(cut.error) && /received 5\d chars/.test(cut.error), cut.ok ? "" : cut.error)
    // no JSON at all: says so and shows what came back
    const prose = extractJson("I could not find anything relevant.")
    assert.ok(!prose.ok && /no JSON object or array/.test(prose.error) && /I could not find anything relevant/.test(prose.error), prose.ok ? "" : prose.error)
    // invalid JSON: the real JSON.parse message reaches the caller
    const bad = extractJson('{"a": undefined}')
    assert.ok(!bad.ok && /JSON\.parse: /.test(bad.error) && /"a": undefined/.test(bad.error), bad.ok ? "" : bad.error)
    // long text: head and tail only
    const long = extractJson("x".repeat(1000))
    assert.ok(!long.ok && /received 1000 chars/.test(long.error) && long.error.length < 400, long.ok ? "" : long.error)
    assert.deepEqual(extractJson("   "), { ok: false, error: "the response was empty" })
    console.log("  ok: outer value wins, repairs reported, failures explained with a snippet")
  }

  // ---- test 2: full demo run ----------------------------------------------
  console.log("test 2: full demo-fanout run (4 agents)")
  const runId = generateRunId()
  const engine = new RunEngine(
    { client: fakeClient as any, opencodeDir, runsRoot, mainSessionID: "ses_main", defaultModel: "mock/sonnet", availableModels: new Set(["mock/sonnet", "mock/haiku"]), runArgs: { extra: 1 } },
    runId,
  )
  const t0 = Date.now()
  const res = await engine.run({ script: DEMO })
  const dt = Date.now() - t0
  console.log(`  result: status=${res.status} in ${dt}ms`)
  assert.equal(res.status, "completed", `expected completed, error=${res.error}`)
  assert.ok(res.result, "expected a result payload")
  const result = JSON.parse(res.result!)
  assert.ok(Array.isArray(result.tips) && result.tips.length === 3, "expected 3 tips")
  assert.ok(result.final?.report?.best?.length <= 3, "expected synthesized report")

  // state file
  const state = JSON.parse(readFileSync(join(runsRoot, runId, "state.json"), "utf8"))
  assert.equal(state.status, "completed")
  assert.equal(state.agentCount, 4)
  assert.equal(state.agentDone, 4)
  assert.equal(state.phases.length, 2)
  assert.equal(state.phases[0].title, "Generate")
  assert.equal(state.phases[0].agentIds.length, 3)
  assert.equal(state.phases[1].agentIds.length, 1)
  const labels = state.agentOrder.map((id: string) => state.agents[id].label)
  assert.deepEqual(labels, ["tip:design", "tip:execution", "tip:debugging", "tip:synthesis"])
  const synth = state.agents[state.agentOrder[3]]
  assert.equal(synth.model, "mock/sonnet", "agent should inherit session model")
  assert.ok(synth.tokens > 0, "tokens tracked")
  // mock message: input 10k + cache read 20k + cache write 500 = 30.5k context per call
  assert.equal(synth.contextTokens, 30_500, "context = prompt size of the latest call")
  assert.ok(synth.tokens >= synth.contextTokens + 3_600, "billed includes output on top of context")
  assert.ok(synth.outcome, "outcome stored")
  assert.ok(state.totalTokens > 0)
  assert.equal(
    state.totalContextTokens,
    state.agentOrder.reduce((n: number, id: string) => n + state.agents[id].contextTokens, 0),
    "run context = sum of agent contexts",
  )
  console.log(`  ok: state.json (4 agents, 2 phases, billed=${state.totalTokens}, context=${state.totalContextTokens})`)

  // liveness: the run records who drove it, so a reader can prove life/death
  assert.equal(state.enginePid, process.pid, "engine pid recorded")
  assert.ok(state.engineHost, "engine host recorded")
  assert.ok(state.heartbeatAt >= state.startedAt, "heartbeat recorded")
  const env = (alive: boolean | undefined) => ({ hostname: state.engineHost, pidAlive: () => alive })
  assert.equal(engineLiveness(state, Date.now(), env(true)), "alive", "live pid wins over an old heartbeat")
  assert.equal(engineLiveness(state, Date.now() + 3_600_000, env(true)), "alive", "a blocked engine is not declared dead")
  assert.equal(engineLiveness(state, Date.now(), env(false)), "dead", "a gone pid is proof of death")
  assert.equal(engineLiveness({ ...state, enginePid: undefined }, state.heartbeatAt + 1_000, env(undefined)), "alive", "fresh heartbeat, no pid → alive")
  assert.equal(engineLiveness({ ...state, enginePid: undefined }, state.heartbeatAt + 60_000, env(undefined)), "unknown", "stale heartbeat alone is not proof")
  assert.equal(engineLiveness({ ...state, engineHost: "some-other-host" }, state.heartbeatAt + 60_000, env(false)), "unknown", "a pid from another host says nothing")
  console.log("  ok: engine liveness (pid proof, heartbeat fallback, unknown when unprovable)")

  // journal
  const journal = readFileSync(join(runsRoot, runId, "journal.jsonl"), "utf8").trim().split("\n")
  assert.ok(journal.length >= 9, `journal lines = ${journal.length}`)
  const kinds = journal.map((l) => JSON.parse(l).type)
  assert.ok(kinds.includes("run-start") && kinds.includes("run-end"))
  assert.equal(kinds.filter((k: string) => k === "agent-start").length, 4)
  assert.equal(kinds.filter((k: string) => k === "agent-done").length, 4)
  console.log("  ok: journal (run-start, 4x agent-start/done, run-end)")

  // script.js persisted
  assert.ok(existsSync(join(runsRoot, runId, "script.js")), "script.js persisted")
  console.log("  ok: script.js persisted")

  // ---- test 3: deterministic sandbox ---------------------------------------
  console.log("test 3: sandbox blocks Date.now / Math.random / fetch / process")
  const S1 = `
export const meta = { name: "t3", description: "sandbox", phases: [{ title: "A" }] }
phase("A")
try { Date.now() } catch (e) { log("date-now-blocked:" + (String(e.message).includes("not available"))) }
try { Math.random() } catch (e) { log("math-random-blocked:" + (String(e.message).includes("not available"))) }
try { fetch("http://x") } catch (e) { log("fetch-blocked:" + (String(e.message).includes("not available"))) }
try { process.exit } catch (e) { log("process-blocked:" + true) }
await agent("say hi", { label: "t3a" })
return "done"
`
  const rid3 = generateRunId()
  const e3 = new RunEngine({ client: fakeClient as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid3)
  const r3 = await e3.run({ script: S1 })
  assert.equal(r3.status, "completed")
  const s3 = JSON.parse(readFileSync(join(runsRoot, rid3, "state.json"), "utf8"))
  const logs = s3.logs.map((l: any) => l.message).join(" | ")
  console.log(`  logs: ${logs}`)
  assert.ok(logs.includes("date-now-blocked:true"))
  assert.ok(logs.includes("math-random-blocked:true"))
  assert.ok(logs.includes("fetch-blocked:true"))
  assert.ok(logs.includes("process-blocked:true"))
  console.log("  ok: sandbox blocks verified")

  // Date with args still works
  const S2 = `
export const meta = { name: "t3b", description: "date-with-args", phases: [{ title: "A" }] }
phase("A")
log("date-ok:" + (new Date(1700000000000).getTime() === 1700000000000))
return 42
`
  const rid3b = generateRunId()
  const e3b = new RunEngine({ client: fakeClient as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid3b)
  const r3b = await e3b.run({ script: S2 })
  assert.equal(r3b.status, "completed")
  const s3b = JSON.parse(readFileSync(join(runsRoot, rid3b, "state.json"), "utf8"))
  assert.ok(s3b.logs.some((l: any) => l.message === "date-ok:true"))
  assert.equal(r3b.result, "42")
  console.log("  ok: new Date(ts) + return values work")

  // ---- test 4: pipeline stages (no barrier) + error -> null -----------------
  console.log("test 4: pipeline + error handling")
  const S4 = `
export const meta = { name: "t4", description: "pipeline", phases: [{ title: "P" }] }
phase("P")
const items = ["a", "b", "c"]
const out = await pipeline(items,
  (prev, item) => agent("work on " + item, { label: "work:" + item }),
  (prev, item, i) => { if (item === "b") throw new Error("boom"); return prev + "/" + i },
)
const bad = await parallel([() => agent("fine"), () => Promise.reject(new Error("nope"))])
log("pipeline:" + out.map(x => x ?? "null").join(","))
log("parallel-nulls:" + bad.filter(Boolean).length + "/" + bad.length)
return out
`
  const rid4 = generateRunId()
  const e4 = new RunEngine({ client: fakeClient as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid4)
  const r4 = await e4.run({ script: S4 })
  assert.equal(r4.status, "completed")
  const s4 = JSON.parse(readFileSync(join(runsRoot, rid4, "state.json"), "utf8"))
  const l4 = s4.logs.map((l: any) => l.message).join(" | ")
  console.log(`  logs: ${l4}`)
  const pm = l4.match(/pipeline:(.*) \| parallel-nulls/)
  assert.ok(pm, `no pipeline line: ${l4}`)
  const line = pm[1] // "<item0>,<item1>,<item2>" where item1 is null
  const mid = line.indexOf(",null,")
  assert.ok(mid > 0, `expected a null middle item: ${line}`)
  assert.ok(line.slice(0, mid).endsWith("/0"), `item0 should end with /0: ${line.slice(0, mid)}`)
  assert.ok(line.endsWith("/2"), `item2 should end with /2: ${line}`)
  assert.ok(line.slice(mid + 6).startsWith("{"), `item2 should be a result object: ${line}`)
  assert.ok(l4.includes("parallel-nulls:1/2"))
  const failed = s4.agentOrder.map((id: string) => s4.agents[id]).filter((a: any) => a.status === "failed")
  assert.equal(failed.length, 0, "pipeline stage throw should drop item, not fail agent (agent itself succeeded)")
  console.log("  ok: pipeline stages, item drop on stage error, parallel null on reject")

  // ---- test 4b: the first pipeline stage receives the item; values leaked into a prompt are reported ----
  console.log("test 4b: pipeline's first stage gets the item as its first argument; \"[object Object]\" in a prompt is logged")
  {
    const S4b = `
export const meta = { name: "t4b", description: "first stage", phases: [{ title: "P" }] }
phase("P")
const dims = [{ key: "bugs", prompt: "review bugs" }, { key: "perf", prompt: "review perf" }]
const out = await pipeline(
  dims,
  d => agent(d.prompt, { label: "review:" + d.key }),
  (r, d, i) => d.key + "#" + i + "=" + r,
)
const obj = { findings: 3 }
await agent(\`summarize \${obj}\`, { label: "leaky" })
await agent("summarize " + JSON.stringify(obj), { label: "fine" })
return out
`
    let seq = 0
    const client = {
      session: {
        async create() {
          return { id: `ses_t4b_${++seq}` }
        },
        async prompt(args: any) {
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "answer" }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    const e = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r = await e.run({ script: S4b })
    assert.equal(r.status, "completed", r.error)
    assert.deepEqual(JSON.parse(r.result!), ["bugs#0=answer", "perf#1=answer"], "first stage saw the item, later stages the previous result")
    const s: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const byLabel = (l: string) => Object.values(s.agents).find((a: any) => a.label === l) as any
    assert.equal(byLabel("review:bugs").prompt, "review bugs")
    assert.equal(byLabel("review:perf").prompt, "review perf")
    assert.ok(!s.logs.some((l: any) => /dropped/.test(l.message)), "no item was dropped")
    const leaks = s.logs.filter((l: any) => /the prompt contains "\[object Object\]"/.test(l.message))
    assert.equal(leaks.length, 1, "only the prompt built without JSON.stringify is reported")
    assert.ok(/^leaky: /.test(leaks[0].message) && /JSON\.stringify\(\)/.test(leaks[0].message), leaks[0].message)
    console.log("  ok: `d => agent(d.prompt)` works as a first stage; the leaked object is named in the run log")
  }

    // ---- test 5: resume after the engine died ----------------------------------
  console.log("test 5: resume a stopped run (completed agents replay from the journal)")
  {
    const rid = generateRunId()
    const deps = { client: fakeClient as any, opencodeDir, runsRoot, mainSessionID: "ses_main", defaultModel: "mock/sonnet", availableModels: new Set(["mock/sonnet"]) }
    const e1 = new RunEngine(deps, rid)
    // make the synthesis agent die mid-run: stop the run once the Generate phase is done
    const origPrompt = fakeClient.session.prompt
    let calls = 0
    fakeClient.session.prompt = async (args: any) => {
      calls++
      if (calls === 4) {
        e1.shutdown("opencode exited while the workflow was running")
        throw new Error("connection closed")
      }
      return origPrompt(args)
    }
    const r1 = await e1.run({ script: DEMO, args: { extra: 7 } })
    fakeClient.session.prompt = origPrompt
    assert.equal(r1.status, "stopped", `expected stopped, got ${r1.status} (${r1.error})`)
    const s1: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    assert.equal(s1.mainSessionID, "ses_main")
    assert.deepEqual(s1.args, { extra: 7 })
    const done1 = Object.values(s1.agents).filter((a: any) => a.status === "completed").length
    assert.equal(done1, 3, `3 tip agents should have completed before the stop (got ${done1})`)

    const prior = loadPriorRun(runsRoot, rid)
    assert.ok(prior, "prior run loads")
    assert.equal(prior!.replayable, 3)
    const before = promptCount
    const e2 = new RunEngine(deps, rid)
    const r2 = await e2.run({ resume: prior! })
    assert.equal(r2.status, "completed", `resumed run should complete, error=${r2.error}`)
    assert.equal(promptCount - before, 1, "only the synthesis agent should call the model again")
    const s2: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const replayed = Object.values(s2.agents).filter((a: any) => a.replayed).length
    assert.equal(replayed, 3, "3 agents replayed")
    assert.equal(s2.agentCount, 4)
    assert.equal(s2.resumeCount, 1)
    assert.equal(s2.startedAt, s1.startedAt, "original start time kept")
    assert.ok(s2.logs.some((l: any) => /paused|stopped|exited/.test(l.message)), "prior logs carried over")
    assert.ok(s2.logs.some((l: any) => /^resumed \(3 completed agents replay/.test(l.message)), "resume log line")
    const final = JSON.parse(r2.result!)
    assert.equal(final.tips.length, 3, "replayed results feed the rest of the script")
    assert.ok(!s2.error, "error cleared on successful resume")
    console.log(`  ok: resume replayed ${replayed} agents, re-ran 1, completed`)
  }

  // ---- test 6: a failed agent holds the script; retry continues in its session --
  console.log("test 6: failed agent waits for a decision — R retries in the same session with the note, X skips")
  {
    const SCHEMA_SCRIPT = `
export const meta = { name: "t6", description: "hold", phases: [{ title: "A" }] }
phase("A")
const out = await parallel([
  () => agent("FAILME first task", { label: "flaky", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }),
  () => agent("FAILME second task", { label: "hopeless", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }),
])
log("out:" + JSON.stringify(out))
return out
`
    const prompts: Array<{ session: string; text: string }> = []
    let seq = 0
    const client = {
      session: {
        async create() {
          return { id: `ses_t6_${++seq}` }
        },
        async prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          // only a follow-up carrying the user's note is answered correctly
          const good = /Note from the user: please just answer/.test(text)
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: good ? '{"ok":true}' : "sorry, no json here" }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const done = engine.run({ script: SCHEMA_SCRIPT })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => Object.values(s.agents).filter((a: any) => a.held).length === 2, "both agents held")
    const flaky = Object.values(s1.agents).find((a: any) => a.label === "flaky") as any
    const hopeless = Object.values(s1.agents).find((a: any) => a.label === "hopeless") as any
    assert.equal(flaky.status, "failed")
    assert.equal(flaky.attempts, 2, "two automatic attempts before holding")
    assert.ok(/not valid JSON/.test(flaky.error), flaky.error)
    assert.equal(s1.status, "running", "run keeps running while agents are held")
    assert.equal(s1.agentDone, 0, "held agents do not count as done")
    // both automatic attempts went to the same session; the second was a follow-up (no TASK repeated)
    const flakyPrompts = prompts.filter((p) => p.session === flaky.sessionId)
    assert.equal(flakyPrompts.length, 2)
    assert.ok(/--- TASK ---/.test(flakyPrompts[0].text) && !/--- TASK ---/.test(flakyPrompts[1].text), "automatic retry is a follow-up in the same session")
    assert.ok(/Your previous attempt did not go through — previous response was not valid JSON/.test(flakyPrompts[1].text), "the follow-up carries the error")
    assert.ok(/no JSON object or array in the response; received 19 chars: "sorry, no json here"/.test(flakyPrompts[1].text), "the follow-up shows the model what was received")

    // R with a note on the first, X on the second (what the TUI writes to control.json)
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "retry", agentId: flaky.id, note: "please just answer", at: 1 }))
    await waitFor((s) => s.agents[flaky.id].status === "completed", "flaky completed after retry")
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "stop", agentId: hopeless.id, at: 1 }))
    const r6 = await done
    assert.equal(r6.status, "completed", `run should complete, error=${r6.error}`)
    const s2 = stateOf()
    assert.equal(s2.agents[flaky.id].attempts, 3)
    assert.equal(s2.agents[flaky.id].retryNote, "please just answer")
    assert.equal(s2.agents[flaky.id].held, false)
    assert.deepEqual(s2.agents[flaky.id].outcome, { ok: true })
    assert.equal(s2.agents[hopeless.id].status, "failed", "skipped agent keeps its failure")
    assert.equal(s2.agents[hopeless.id].held, false)
    const retryPrompt = prompts.filter((p) => p.session === flaky.sessionId)[2].text
    assert.ok(/Note from the user: please just answer/.test(retryPrompt) && /not valid JSON/.test(retryPrompt) && !/--- TASK ---/.test(retryPrompt), "user retry = same session, error + note, no task repeat")
    assert.equal(prompts.filter((p) => p.session === flaky.sessionId).length, 3, "three prompts, one session")
    assert.equal(seq, 2, "no new sessions were created")
    assert.ok(s2.logs.some((l: any) => l.message === "out:[{\"ok\":true},null]"), "script saw the retried result and null for the skipped one")
    console.log("  ok: hold → retry with note (same session) → completed; hold → skip → null")
  }

  // ---- test 6b: an attempt that raises is held too (no silent null) --------------
  console.log("test 6b: a prompt call that throws, or a session that cannot be opened, holds the agent — R sends the task again, S opens a new session")
  {
    const S6b = `
export const meta = { name: "t6b", description: "raised", phases: [{ title: "A" }] }
phase("A")
const out = await parallel([
  () => agent("task one", { label: "net" }),
  () => agent("task two", { label: "nosession" }),
  () => agent("task three", { label: "again" }),
])
log("out:" + JSON.stringify(out))
return out
`
    const prompts: Array<{ session: string; text: string }> = []
    const creates: string[] = []
    let seq = 0
    const failedOnce = new Set<string>()
    const once = (key: string) => (failedOnce.has(key) ? false : (failedOnce.add(key), true))
    const client = {
      session: {
        async create(args: any) {
          const label = String(args.body?.title).split("/").pop()!
          // the first attempt to open a session for "nosession" fails
          if (label === "nosession" && once("create")) throw new Error("server unavailable")
          const id = `ses_t6b_${label}_${++seq}`
          creates.push(id)
          return { id }
        },
        async prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          // the first prompt of "net" and of "again" never comes back
          if (/task one/.test(text) && once("net")) throw new Error("ECONNRESET")
          if (/task three/.test(text) && once("again")) throw new Error("socket hang up")
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "done" }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const done = engine.run({ script: S6b })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => Object.values(s.agents).filter((a: any) => a.held).length === 3, "all three agents held")
    const by = (s: any, l: string) => Object.values(s.agents).find((a: any) => a.label === l) as any
    const net = by(s1, "net")
    const nosession = by(s1, "nosession")
    const again = by(s1, "again")
    assert.equal(net.status, "failed")
    assert.equal(net.error, "ECONNRESET", "the raised error is the agent's error")
    assert.equal(net.attempts, 1, "an attempt that raised is not retried automatically")
    assert.equal(nosession.status, "failed")
    assert.equal(nosession.error, "server unavailable")
    assert.equal(nosession.attempts ?? 0, 0, "no prompt was sent without a session")
    assert.equal(nosession.sessionId, undefined)
    assert.equal(s1.status, "running", "the run waits instead of handing null to the script")
    assert.equal(s1.agentDone, 0)

    // R on "net": same session, and the task is sent again because it may never have arrived
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "retry", agentId: net.id, note: "try again", at: 1 }))
    await waitFor((s) => s.agents[net.id].status === "completed", "net completed after retry")
    const netPrompts = prompts.filter((p) => p.session === net.sessionId)
    assert.equal(netPrompts.length, 2, "both prompts went to the same session")
    assert.ok(/--- TASK ---\ntask one/.test(netPrompts[1].text) && /Note from the user: try again/.test(netPrompts[1].text), "retry repeats the task with the note")
    assert.ok(!/earlier in this conversation/.test(netPrompts[1].text), "no follow-up that points at a task the session may not have")

    // R on "nosession": the session is opened now, the first prompt is the plain task
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "retry", agentId: nosession.id, at: 1 }))
    const s2 = await waitFor((s) => s.agents[nosession.id].status === "completed", "nosession completed after retry")
    const nsPrompts = prompts.filter((p) => p.session === s2.agents[nosession.id].sessionId)
    assert.equal(nsPrompts.length, 1)
    assert.ok(/--- TASK ---\ntask two/.test(nsPrompts[0].text))

    // S on "again": a new session, the task from the start
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "restart", agentId: again.id, at: 1 }))
    const r = await done
    assert.equal(r.status, "completed", r.error)
    const s3 = stateOf()
    assert.notEqual(s3.agents[again.id].sessionId, again.sessionId, "restart moved the agent to a new session")
    assert.equal(s3.agents[again.id].restarts, 1)
    assert.ok(s3.logs.some((l: any) => l.message === 'out:["done","done","done"]'), "the script got all three results, no null")
    assert.equal(creates.length, 4, "one session per agent, plus the restarted one")
    console.log("  ok: raised attempts are held; retry re-sends the task, a missing session is opened on retry, restart uses a new session")

    // with the hold switched off a raised attempt still ends as null
    process.env.ULTRACODE_HOLD_FAILED = "0"
    try {
      failedOnce.clear()
      const rid2 = generateRunId()
      const e2 = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid2)
      const r2 = await e2.run({ script: S6b })
      assert.equal(r2.status, "completed")
      assert.deepEqual(JSON.parse(r2.result!), [null, null, null])
      console.log("  ok: ULTRACODE_HOLD_FAILED=0 keeps handing null")
    } finally {
      delete process.env.ULTRACODE_HOLD_FAILED
    }
  }

  // ---- test 7: pause / resume one agent while it runs ---------------------------
  console.log("test 7: P pauses one running agent (session kept), P again resumes it in the same session")
  {
    const S7 = `
export const meta = { name: "t7", description: "pause one agent", phases: [{ title: "A" }] }
phase("A")
const [slow, fast] = await parallel([() => agent("slow task", { label: "slow" }), () => agent("fast task", { label: "fast" })])
return { slow, fast }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string }> = []
    let releaseSlow: ((v: any) => void) | undefined
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          if (/_slow$/.test(args.path.id) && !/follow-up/.test(text)) {
            // first prompt of the slow agent: generation runs until abort()
            return new Promise((res) => {
              releaseSlow = res
            })
          }
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          // opencode answers the pending prompt with an aborted message
          releaseSlow?.({ info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] })
          releaseSlow = undefined
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const done = engine.run({ script: S7 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => Object.values(s.agents).some((a: any) => a.label === "fast" && a.status === "completed") && Object.values(s.agents).some((a: any) => a.label === "slow" && a.status === "running"), "fast done, slow running")
    const slow = Object.values(s1.agents).find((a: any) => a.label === "slow") as any
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "pause", agentId: slow.id, at: 1 }))
    await waitFor((s) => s.agents[slow.id].status === "paused" && s.agents[slow.id].held === true, "slow paused")
    assert.equal(stateOf().status, "running", "only the agent is paused, not the run")
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "resume", agentId: slow.id, at: 1 }))
    const r7 = await done
    assert.equal(r7.status, "completed", `run should complete, error=${r7.error}`)
    const s2 = stateOf()
    assert.equal(s2.agents[slow.id].status, "completed")
    assert.equal(s2.agents[slow.id].attempts, 2)
    const slowPrompts = prompts.filter((p) => p.session === slow.sessionId)
    assert.equal(slowPrompts.length, 2, "resume = one follow-up prompt in the same session")
    assert.ok(/you were paused by the user/.test(slowPrompts[1].text), slowPrompts[1].text)
    assert.equal(JSON.parse(r7.result!).slow, `done ${slow.sessionId}`)
    console.log("  ok: pause kept the session, resume continued it, run completed")
  }

  // ---- test 7b: S restarts one running agent in a fresh session -------------------
  console.log("test 7b: S drops the running agent's session and sends the full task again in a new one")
  {
    const S7 = `
export const meta = { name: "t7b", description: "restart one agent", phases: [{ title: "A" }] }
phase("A")
const [slow, fast] = await parallel([() => agent("slow task", { label: "slow" }), () => agent("fast task", { label: "fast" })])
return { slow, fast }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string }> = []
    let releaseSlow: ((v: any) => void) | undefined
    let firstSlow: string | undefined
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7b_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          if (/_slow$/.test(args.path.id) && !firstSlow) firstSlow = args.path.id
          if (args.path.id === firstSlow) {
            // the first session of the slow agent never answers on its own
            return new Promise((res) => {
              releaseSlow = res
            })
          }
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          releaseSlow?.({ info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] })
          releaseSlow = undefined
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const done = engine.run({ script: S7 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => Object.values(s.agents).some((a: any) => a.label === "slow" && a.status === "running" && a.attempts === 1), "slow running")
    const slow = Object.values(s1.agents).find((a: any) => a.label === "slow") as any
    const firstSession = slow.sessionId
    assert.ok(firstSession.endsWith("_slow"), firstSession)
    assert.ok(slow.tokens === 0 || slow.tokens > 0)
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "restart", agentId: slow.id, note: "focus on X", at: 1 }))
    const r = await done
    assert.equal(r.status, "completed", `run should complete, error=${r.error}`)
    const s2 = stateOf()
    const a = s2.agents[slow.id]
    assert.equal(a.status, "completed")
    assert.notEqual(a.sessionId, firstSession, "a new session was opened")
    assert.equal(a.restarts, 1)
    assert.equal(a.attempts, 2, "one prompt per session")
    assert.equal(a.retryNote, "focus on X")
    assert.ok(a.tokens > 0, "billed tokens of the aborted call are kept")
    const slowPrompts = prompts.filter((p) => /_slow$/.test(p.session))
    assert.equal(slowPrompts.length, 2)
    assert.equal(slowPrompts[0].session, firstSession)
    assert.equal(slowPrompts[1].session, a.sessionId)
    assert.ok(/--- TASK ---\nslow task/.test(slowPrompts[1].text), "the second prompt is the full task again")
    assert.ok(/Note from the user: focus on X/.test(slowPrompts[1].text), slowPrompts[1].text)
    assert.ok(!/follow-up in the same session/.test(slowPrompts[1].text), "not framed as a follow-up")
    assert.equal(JSON.parse(r.result!).slow, `done ${a.sessionId}`)
    assert.ok(s2.logs.some((l: any) => /slow: starting over in a fresh session with your note/.test(l.message)), "log line")
    console.log("  ok: restart opened a new session, sent the task again, run completed")
  }

  // ---- test 7c: t delivers a message to a running agent in its own session ----------
  console.log("test 7c: t interrupts the running agent and continues it in the same session with the text")
  {
    const S7 = `
export const meta = { name: "t7c", description: "message one agent", phases: [{ title: "A" }] }
phase("A")
return { slow: await agent("slow task", { label: "slow" }) }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string }> = []
    let releaseSlow: ((v: any) => void) | undefined
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7c_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          if (!/follow-up/.test(text)) {
            return new Promise((res) => {
              releaseSlow = res
            })
          }
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          releaseSlow?.({ info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] })
          releaseSlow = undefined
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const done = engine.run({ script: S7 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => Object.values(s.agents).some((a: any) => a.status === "running" && a.attempts === 1), "slow running")
    const slow = Object.values(s1.agents)[0] as any
    // an empty message is ignored and does not interrupt
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "message", agentId: slow.id, note: "   ", at: 1 }))
    await waitFor((s) => s.logs.some((l: any) => /empty message ignored/.test(l.message)), "empty message logged")
    assert.equal(prompts.length, 1, "no interruption for an empty message")
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "message", agentId: slow.id, note: "also check the tests folder", at: 2 }))
    const r = await done
    assert.equal(r.status, "completed", `run should complete, error=${r.error}`)
    const a = stateOf().agents[slow.id]
    assert.equal(a.sessionId, slow.sessionId, "same session")
    assert.equal(a.attempts, 2)
    assert.equal(prompts.length, 2)
    assert.ok(/follow-up in the same session/.test(prompts[1].text), "delivered as a follow-up")
    assert.ok(/Note from the user: also check the tests folder/.test(prompts[1].text), prompts[1].text)
    assert.ok(!/did not go through/.test(prompts[1].text), "no failure framing for a plain message")
    assert.ok(stateOf().logs.some((l: any) => /slow: your message is delivered/.test(l.message)))
    console.log("  ok: message interrupted, follow-up carried the text, same session")
  }

  // ---- test 7e: m / M switch an agent (or the whole run) to another model mid-run ----
  console.log("test 7e: m switches a running agent's model (interrupted, same session), a queued one starts on it; M moves the whole run; unknown models are refused")
  {
    const S7 = `
export const meta = { name: "t7e", description: "model switch", phases: [{ title: "A" }] }
phase("A")
const first = await parallel([() => agent("slow task", { label: "slow" }), () => agent("other task", { label: "other", model: "mock/opus" })])
const late = await agent("late task", { label: "late" })
return { first, late }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string; model?: string }> = []
    const release = new Map<string, (v: any) => void>()
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7e_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          const m = args.body?.model
          prompts.push({ session: args.path.id, text, model: m ? `${m.providerID}/${m.modelID}` : undefined })
          // the first prompt of "slow" and "other" hangs until aborted or released; everything else answers at once
          if (/slow task|other task/.test(text) && !/follow-up/.test(text)) {
            return new Promise((res) => release.set(args.path.id, res))
          }
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          release.get(args.path.id)?.({ info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] })
          release.delete(args.path.id)
          return true
        },
      },
    }
    const rid = generateRunId()
    const engine = new RunEngine(
      { client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", defaultModel: "mock/sonnet", availableModels: new Set(["mock/sonnet", "mock/opus", "mock/haiku"]), concurrency: 1 },
      rid,
    )
    const done = engine.run({ script: S7 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const byLabel = (s: any, l: string): any => Object.values(s.agents).find((a: any) => a.label === l)
    const s1 = await waitFor((s) => byLabel(s, "slow")?.status === "running" && byLabel(s, "other")?.status === "queued", "slow running, other queued (concurrency 1)")
    assert.equal(byLabel(s1, "slow").model, "mock/sonnet", "inherits the session model")
    assert.equal(prompts[0].model, "mock/sonnet")

    // an unknown model changes nothing
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "model", agentId: byLabel(s1, "slow").id, model: "mock/nope", at: 1 }))
    await waitFor((s) => s.logs.some((l: any) => /model "mock\/nope" is not available/.test(l.message)), "unknown model refused")
    assert.equal(prompts.length, 1, "no interruption for a refused model")
    assert.equal(stateOf().agents[byLabel(s1, "slow").id].model, "mock/sonnet")

    // m on the running agent: interrupted, continues in the same session on the new model
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "model", agentId: byLabel(s1, "slow").id, model: "haiku", at: 2 }))
    const s2 = await waitFor((s) => byLabel(s, "slow")?.status === "completed", "slow done on the new model")
    const slow = byLabel(s2, "slow")
    assert.equal(slow.model, "mock/haiku", "bare model id resolved against the available models")
    assert.equal(slow.modelOverride, "mock/haiku")
    assert.equal(slow.attempts, 2)
    assert.equal(prompts.filter((p) => p.session === prompts[0].session).length, 2, "two prompts to slow (other may already have started)")
    assert.equal(prompts[1].session, prompts[0].session, "same session")
    assert.equal(prompts[1].model, "mock/haiku", "the follow-up goes to the new model")
    assert.ok(/follow-up in the same session/.test(prompts[1].text))
    assert.ok(s2.logs.some((l: any) => /slow: model → mock\/haiku \(was mock\/sonnet\)/.test(l.message)), "switch is logged")

    // M while "other" runs on its script model: it switches too, and "late" (spawned afterwards) starts on it
    const s3 = await waitFor((s) => byLabel(s, "other")?.status === "running", "other running")
    assert.equal(prompts[2].model, "mock/opus", "script's explicit model")
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "model", model: "mock/haiku", at: 3 }))
    const r = await done
    assert.equal(r.status, "completed", `run should complete, error=${r.error}`)
    const s4 = stateOf()
    assert.equal(s4.modelOverride, "mock/haiku", "run-wide override is recorded")
    assert.equal(byLabel(s4, "other").model, "mock/haiku")
    assert.equal(byLabel(s4, "other").attempts, 2, "other was interrupted and continued")
    assert.equal(prompts[3].model, "mock/haiku")
    assert.equal(prompts[3].session, prompts[2].session, "other kept its session")
    assert.equal(byLabel(s4, "late").model, "mock/haiku", "an agent spawned after M starts on the run model")
    assert.equal(byLabel(s4, "late").modelOverride, "mock/haiku")
    assert.equal(prompts[4].model, "mock/haiku")
    assert.ok(!/follow-up/.test(prompts[4].text), "late got its task, not a follow-up")
    assert.ok(s4.logs.some((l: any) => /run switched to mock\/haiku: 1 unfinished agent and every agent still to come/.test(l.message)), s4.logs.map((l: any) => l.message).join("\n"))
    void s3
    console.log("  ok: m interrupted + continued on the new model, M switched the running agent and the later one, unknown model refused")
  }

  // ---- test 7f: a queued agent switched with m starts on the new model; a resume keeps the switch ----
  console.log("test 7f: m on a queued agent applies to its first prompt; after the engine dies the resumed agent keeps the switched model")
  {
    const S7 = `
export const meta = { name: "t7f", description: "model switch on a queued agent", phases: [{ title: "A" }] }
phase("A")
const [a, b] = await parallel([() => agent("task a", { label: "a" }), () => agent("task b", { label: "b" })])
return { a, b }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string; model?: string }> = []
    let releaseA: ((v: any) => void) | undefined
    let releaseB: ((v: any) => void) | undefined
    let hangB = true
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7f_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        async get(args: any) {
          return { id: args.path.id }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          const m = args.body?.model
          prompts.push({ session: args.path.id, text, model: m ? `${m.providerID}/${m.modelID}` : undefined })
          if (/task a/.test(text) && !/follow-up/.test(text)) return new Promise((res) => (releaseA = res))
          if (/task b/.test(text) && hangB) return new Promise((res) => (releaseB = res))
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          const aborted = { info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] }
          if (/_a$/.test(args.path.id)) releaseA?.(aborted)
          if (/_b$/.test(args.path.id)) releaseB?.(aborted)
          return true
        },
      },
    }
    const rid = generateRunId()
    const deps = { client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", defaultModel: "mock/sonnet", availableModels: new Set(["mock/sonnet", "mock/haiku"]), concurrency: 1 }
    const engine = new RunEngine(deps, rid)
    const done = engine.run({ script: S7 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const byLabel = (s: any, l: string): any => Object.values(s.agents).find((a: any) => a.label === l)
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    const s1 = await waitFor((s) => byLabel(s, "a")?.status === "running" && byLabel(s, "b")?.status === "queued", "a running, b queued")
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "model", agentId: byLabel(s1, "b").id, model: "mock/haiku", at: 1 }))
    await waitFor((s) => byLabel(s, "b")?.model === "mock/haiku", "b switched while queued")
    assert.equal(prompts.length, 1, "a queued agent is not interrupted")
    releaseA?.({ info: assistantMsg(prompts[0].session), parts: [{ type: "text", text: "done a" }] })
    await waitFor((s) => byLabel(s, "b")?.status === "running", "b running")
    assert.equal(prompts[1].model, "mock/haiku", "b's first prompt uses the switched model")
    assert.ok(!/follow-up/.test(prompts[1].text), "b got its task")
    // the engine dies while b runs; the resumed run continues b in its session, still on haiku
    engine.shutdown("test: engine died")
    await done
    const prior = loadPriorRun(runsRoot, rid)!
    assert.equal(byLabel(prior.state, "b").modelOverride, "mock/haiku")
    hangB = false
    const e2 = new RunEngine(deps, rid)
    const r2 = await e2.run({ resume: prior })
    assert.equal(r2.status, "completed", r2.error)
    const s2 = stateOf()
    assert.equal(byLabel(s2, "b").continued, true)
    assert.equal(byLabel(s2, "b").model, "mock/haiku", "the switch survives a resume")
    assert.equal(prompts[2].model, "mock/haiku")
    assert.equal(prompts[2].session, prompts[1].session)
    assert.ok(s2.logs.some((l: any) => /b: keeps the model you switched it to \(mock\/haiku\)/.test(l.message)))
    // a resume may also ask for yet another model for one agent
    const prior2 = loadPriorRun(runsRoot, rid)!
    assert.equal(prior2.state.status, "completed")
    console.log("  ok: queued agent started on the switched model; the switch survived a resume")
  }

  // ---- test 7d: S after the run ended redoes even a completed agent from scratch ----
  console.log("test 7d: resume with restartAgents re-runs a completed agent in a fresh session, the rest replay")
  {
    const S7 = `
export const meta = { name: "t7d", description: "restart a completed agent", phases: [{ title: "A" }] }
phase("A")
const [a, b] = await parallel([() => agent("task a", { label: "a" }), () => agent("task b", { label: "b" })])
return { a, b }
`
    let seq = 0
    const prompts: Array<{ session: string; text: string }> = []
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t7d_${++seq}_${String(args.body?.title).split("/").pop()}` }
        },
        async prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id} #${prompts.length}` }] }
        },
        async abort() {
          return true
        },
        async get(args: any) {
          return { id: args.path.id }
        },
      },
    }
    const rid = generateRunId()
    const e1 = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r1 = await e1.run({ script: S7 })
    assert.equal(r1.status, "completed", r1.error)
    const s1 = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const idA = s1.agentOrder.find((id: string) => s1.agents[id].label === "a")
    const idB = s1.agentOrder.find((id: string) => s1.agents[id].label === "b")
    const oldSessionA = s1.agents[idA].sessionId
    const prior = loadPriorRun(runsRoot, rid)!
    assert.equal(prior.replayable, 2)
    const e2 = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r2 = await e2.run({ resume: prior, retryNotes: { [idA]: "second opinion" }, restartAgents: [idA] })
    assert.equal(r2.status, "completed", r2.error)
    const s2 = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const A = Object.values(s2.agents).find((x: any) => x.label === "a") as any
    const B = Object.values(s2.agents).find((x: any) => x.label === "b") as any
    assert.equal(B.replayed, true, "b replays")
    assert.ok(!A.replayed && !A.continued, "a is neither replayed nor continued")
    assert.notEqual(A.sessionId, oldSessionA, "a got a fresh session")
    assert.equal(A.restarts, 1)
    assert.equal(A.retryNote, "second opinion")
    assert.equal(prompts.length, 3, "only a was prompted again")
    assert.ok(/--- TASK ---\ntask a/.test(prompts[2].text) && /Note from the user: second opinion/.test(prompts[2].text), prompts[2].text)
    assert.equal(JSON.parse(r2.result!).a, `done ${A.sessionId} #3`)
    assert.ok(s2.logs.some((l: any) => /1 starts over in a fresh session/.test(l.message)), s2.logs.map((l: any) => l.message).join("\n"))
    console.log("  ok: completed agent left the replay set, ran fresh with the note, the other replayed")
  }

  // ---- test 8: resume of a dead run continues failed agents in their session, with a note --
  console.log("test 8: resume with retryNotes — the failed agent continues its old session with the note")
  {
    const S8 = `
export const meta = { name: "t8", description: "resume note", phases: [{ title: "A" }] }
phase("A")
const r = await agent("FAILME research", { label: "res", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } })
return r
`
    const prompts: Array<{ session: string; text: string }> = []
    let seq = 0
    let sessionGone = false
    const client = {
      session: {
        async create() {
          return { id: `ses_t8_${++seq}` }
        },
        async prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          const good = /Note from the user: use the cached data/.test(text)
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: good ? '{"ok":true}' : "nope" }] }
        },
        async abort() {
          return true
        },
        async get(args: any) {
          if (sessionGone) return { data: undefined, error: { data: { message: "not found" } } }
          return { data: { id: args.path.id }, error: undefined }
        },
      },
    }
    const deps = { client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set<string>() }
    // first run: the agent fails and nobody decides; the engine dies (shutdown)
    const rid = generateRunId()
    const e1 = new RunEngine(deps, rid)
    const p1 = e1.run({ script: S8 })
    for (let i = 0; i < 100; i++) {
      e1.flushNow()
      const s = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
      if (Object.values(s.agents).some((a: any) => a.held)) break
      await new Promise((r) => setTimeout(r, 50))
    }
    e1.shutdown("opencode exited")
    const r1 = await p1
    assert.equal(r1.status, "stopped")
    const s1: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const agentId = s1.agentOrder[0]
    assert.equal(s1.agents[agentId].status, "failed")
    assert.equal(s1.agents[agentId].held, false)
    assert.ok(s1.agents[agentId].sessionId)

    // resume with a note for that agent → same session, note in the follow-up
    const prior = loadPriorRun(runsRoot, rid)!
    assert.equal(prior.replayable, 0)
    assert.equal([...prior.continuable.values()].flat().length, 1)
    const before = prompts.length
    const e2 = new RunEngine(deps, rid)
    const r2 = await e2.run({ resume: prior, retryNotes: { [agentId]: "use the cached data" } })
    assert.equal(r2.status, "completed", `resumed run should complete, error=${r2.error}`)
    assert.equal(prompts.length - before, 1)
    const p = prompts[prompts.length - 1]
    assert.equal(p.session, s1.agents[agentId].sessionId, "continued in the earlier session")
    assert.ok(/Note from the user: use the cached data/.test(p.text) && /not valid JSON/.test(p.text) && !/--- TASK ---/.test(p.text), p.text)
    const s2: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const a2 = s2.agents[s2.agentOrder[0]]
    assert.equal(a2.continued, true)
    assert.equal(a2.attempts, 3, "attempt count carries over (2 before, 1 now)")
    assert.ok(a2.tokens > s1.agents[agentId].tokens, "billed tokens carry over and grow")
    assert.equal(seq, 1, "no new session")
    assert.equal(JSON.parse(r2.result!).ok, true)

    // the same resume when the session no longer exists → fresh session, note still delivered
    sessionGone = true
    const rid2 = generateRunId()
    const e3 = new RunEngine(deps, rid2)
    const p3 = e3.run({ script: S8 })
    for (let i = 0; i < 100; i++) {
      e3.flushNow()
      const s = JSON.parse(readFileSync(join(runsRoot, rid2, "state.json"), "utf8"))
      if (Object.values(s.agents).some((a: any) => a.held)) break
      await new Promise((r) => setTimeout(r, 50))
    }
    e3.shutdown("opencode exited")
    await p3
    const prior2 = loadPriorRun(runsRoot, rid2)!
    const id2 = prior2.state.agentOrder[0]
    const seqBefore = seq
    const e4 = new RunEngine(deps, rid2)
    const r4 = await e4.run({ resume: prior2, retryNotes: { [id2]: "use the cached data" } })
    assert.equal(r4.status, "completed", r4.error)
    assert.equal(seq, seqBefore + 1, "a fresh session was created")
    const last = prompts[prompts.length - 1].text
    assert.ok(/--- TASK ---/.test(last) && /Note from the user: use the cached data/.test(last), "fresh session gets the full task plus the note")
    console.log("  ok: resume continued the old session with the note; fell back to a fresh session when it was gone")
  }

  // ---- test 9: ULTRACODE_HOLD_FAILED=0 → old behaviour (null right away) --------
  console.log("test 9: ULTRACODE_HOLD_FAILED=0 hands null to the script immediately")
  {
    process.env.ULTRACODE_HOLD_FAILED = "0"
    try {
      const S9 = `
export const meta = { name: "t9", description: "no hold", phases: [{ title: "A" }] }
phase("A")
const r = await agent("FAILME", { label: "x", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } })
return { r }
`
      const client = {
        session: {
          async create() {
            return { id: "ses_t9" }
          },
          async prompt(args: any) {
            return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "nope" }] }
          },
          async abort() {
            return true
          },
        },
      }
      const rid = generateRunId()
      const e = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
      const r = await e.run({ script: S9 })
      assert.equal(r.status, "completed")
      assert.deepEqual(JSON.parse(r.result!), { r: null })
      const s: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
      assert.equal(s.agents[s.agentOrder[0]].status, "failed")
      assert.equal(s.agentDone, 1)
      console.log("  ok: no hold, null delivered")
    } finally {
      delete process.env.ULTRACODE_HOLD_FAILED
    }
  }

  // ---- test 10: agentType → body.agent; sub-agents never get the workflow tool ----
  console.log("test 10: agentType is passed as the opencode agent; workflow tool disabled for sub-agents")
  {
    const S10 = `
export const meta = { name: "t10", description: "agent type", phases: [{ title: "A" }] }
phase("A")
const a = await agent("scan", { label: "scout", agentType: "explore" })
const b = await agent("plain", { label: "plain", effort: "high" })
return { a, b }
`
    const bodies: any[] = []
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t10_${String(args.body?.title).split("/").pop()}` }
        },
        async prompt(args: any) {
          bodies.push(args.body)
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "done" }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    const e = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r = await e.run({ script: S10 })
    assert.equal(r.status, "completed", r.error)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].agent, "explore", "agentType goes out as body.agent")
    assert.equal(bodies[1].agent, undefined, "no agentType → default agent")
    for (const b of bodies) assert.strictEqual(b.tools?.workflow, false, "workflow tool is off for every sub-agent")
    const s: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    assert.ok(s.logs.some((l: any) => /plain: option "effort" is not supported/.test(l.message)), "unsupported option is reported, not dropped silently")
    console.log("  ok: body.agent=explore, tools.workflow=false, effort reported")
  }

  // ---- test 11: pipeline stages flow — a later stage outranks queued earlier stages ----
  console.log("test 11: pipeline: verify of item 1 starts before the last review is picked up")
  {
    const S11 = `
export const meta = { name: "t11", description: "stage priority", phases: [{ title: "Review" }, { title: "Verify" }] }
const items = ["a", "b", "c", "d", "e", "f"]
const out = await pipeline(
  items,
  (_, f) => agent("review " + f, { label: "review:" + f, phase: "Review" }),
  (r, f) => agent("verify " + f, { label: "verify:" + f, phase: "Verify" }),
)
return out
`
    const starts: string[] = []
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t11_${String(args.body?.title).split("/").pop()}` }
        },
        async prompt(args: any) {
          const task = String(args.body?.parts?.[0]?.text ?? "").split("--- TASK ---")[1]?.trim() ?? ""
          starts.push(task)
          await new Promise((r) => setTimeout(r, 15))
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "ok " + task }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    const e = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set(), concurrency: 2 }, rid)
    const r = await e.run({ script: S11 })
    assert.equal(r.status, "completed", r.error)
    assert.equal(starts.length, 12)
    const firstVerify = starts.findIndex((t) => t.startsWith("verify"))
    const lastReview = starts.length - 1 - [...starts].reverse().findIndex((t) => t.startsWith("review"))
    assert.ok(firstVerify < lastReview, `verify should interleave with reviews, got: ${starts.join(", ")}`)
    assert.ok(firstVerify <= 4, `first verify should start within the first few slots, got index ${firstVerify}: ${starts.join(", ")}`)
    assert.deepEqual(JSON.parse(r.result!), ["a", "b", "c", "d", "e", "f"].map((f) => `ok verify ${f}`))
    console.log(`  ok: start order = ${starts.map((t) => t.replace("review ", "r:").replace("verify ", "v:")).join(" ")}`)
  }

  // ---- test 12: run-level pause interrupts running agents; resume continues them ----
  console.log("test 12: run-level p interrupts every running agent (session kept); p again continues them, hand-paused agents stay paused")
  {
    const S12 = `
export const meta = { name: "t12", description: "run pause", phases: [{ title: "A" }] }
phase("A")
const [a, b, c] = await parallel([
  () => agent("slow task one", { label: "slow1" }),
  () => agent("slow task two", { label: "slow2" }),
  () => agent("queued task", { label: "queued" }),
])
return { a, b, c }
`
    const prompts: Array<{ session: string; text: string }> = []
    const pendingByLabel = new Map<string, (v: any) => void>()
    const client = {
      session: {
        async create(args: any) {
          return { id: `ses_t12_${String(args.body?.title).split("/").pop()}` }
        },
        prompt(args: any) {
          const text = String(args.body?.parts?.[0]?.text ?? "")
          prompts.push({ session: args.path.id, text })
          const label = String(args.path.id).split("_").pop()!
          if (/^slow/.test(label) && !/follow-up/.test(text)) {
            // first prompt of a slow agent: generation runs until abort()
            return new Promise((res) => pendingByLabel.set(label, res))
          }
          return Promise.resolve({ info: assistantMsg(args.path.id), parts: [{ type: "text", text: `done ${args.path.id}` }] })
        },
        async abort(args: any) {
          const label = String(args.path.id).split("_").pop()!
          pendingByLabel.get(label)?.({ info: { ...assistantMsg(args.path.id), error: { name: "MessageAbortedError", data: { message: "aborted" } } }, parts: [] })
          pendingByLabel.delete(label)
          return true
        },
      },
    }
    const rid = generateRunId()
    // concurrency 2: slow1 + slow2 run, "queued" waits for a slot
    const engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set(), concurrency: 2 }, rid)
    const done = engine.run({ script: S12 })
    const stateOf = () => JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const byLabel = (s: any, label: string) => Object.values(s.agents).find((a: any) => a.label === label) as any
    const waitFor = async (pred: (s: any) => boolean, what: string) => {
      for (let i = 0; i < 100; i++) {
        engine.flushNow()
        const s = stateOf()
        if (pred(s)) return s
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`timed out waiting for: ${what}`)
    }
    await waitFor((s) => byLabel(s, "slow1")?.status === "running" && byLabel(s, "slow2")?.status === "running" && byLabel(s, "queued")?.status === "queued", "two running, one queued")

    // hand-pause slow2 first: the run-level resume must NOT release it
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "pause", agentId: byLabel(stateOf(), "slow2").id, at: 1 }))
    await waitFor((s) => byLabel(s, "slow2").status === "paused", "slow2 hand-paused")
    // slow2 gave its slot back → "queued" starts and finishes at once
    await waitFor((s) => byLabel(s, "queued").status === "completed", "queued ran in the freed slot")

    // run-level pause: slow1 (running) is interrupted, its session kept
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "pause", at: 1 }))
    const s1 = await waitFor((s) => s.status === "paused" && byLabel(s, "slow1").status === "paused", "run paused, slow1 interrupted")
    assert.equal(byLabel(s1, "slow1").held, true)
    assert.equal(byLabel(s1, "slow2").status, "paused")
    assert.ok(s1.logs.some((l: any) => /^paused by user — 1 running agent interrupted/.test(l.message)), "log names the interrupted agent count")
    const slow1Session = byLabel(s1, "slow1").sessionId
    assert.equal(prompts.filter((p) => p.session === slow1Session).length, 1, "no new prompt while paused")

    // run-level resume: slow1 continues in its session; slow2 stays hand-paused
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "resume", at: 1 }))
    const s2 = await waitFor((s) => byLabel(s, "slow1").status === "completed", "slow1 completed after run resume")
    assert.equal(s2.status, "running")
    assert.equal(byLabel(s2, "slow2").status, "paused", "hand-paused agent is not released by the run-level resume")
    const slow1Prompts = prompts.filter((p) => p.session === slow1Session)
    assert.equal(slow1Prompts.length, 2, "resume = one follow-up in the same session")
    assert.ok(/you were paused by the user/.test(slow1Prompts[1].text) && !/--- TASK ---/.test(slow1Prompts[1].text), slow1Prompts[1].text)

    // release slow2 by hand → the run completes
    writeFileSync(join(runsRoot, rid, "control.json"), JSON.stringify({ action: "resume", agentId: byLabel(s2, "slow2").id, at: 1 }))
    const r12 = await done
    assert.equal(r12.status, "completed", `run should complete, error=${r12.error}`)
    const out = JSON.parse(r12.result!)
    assert.equal(out.a, `done ${slow1Session}`)
    assert.equal(out.b, `done ${byLabel(s2, "slow2").sessionId}`)
    assert.equal(out.c, `done ${byLabel(s2, "queued").sessionId}`)
    assert.equal(prompts.length, 5, "slow1 ×2, slow2 ×2, queued ×1")
    console.log("  ok: run pause interrupted the running agent, resume continued it in its session, hand-paused agent untouched")
  }

  // ---- test 13: context compaction shows up as an activity row ------------------
  console.log("test 13: a compaction part opens a compact row, session.compacted closes it; not counted as a tool call")
  {
    const S13 = `
export const meta = { name: "t13", description: "compaction", phases: [{ title: "A" }] }
phase("A")
return await agent("long research", { label: "res" })
`
    let engine!: RunEngine
    const client = {
      session: {
        async create() {
          return { id: "ses_t13" }
        },
        async prompt(args: any) {
          const sid = args.path.id
          // the host streams: a tool call, then the context fills up and is auto-compacted, then the answer
          engine.onMessageUpdated({ ...assistantMsg(sid), id: "msg_a", tokens: { input: 150_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } })
          engine.onPartUpdated({ type: "tool", id: "prt_tool", callID: "call_1", sessionID: sid, tool: "grep", state: { status: "completed", title: "grep foo", output: "x" } })
          engine.onPartUpdated({ type: "compaction", id: "prt_cmp", sessionID: sid, messageID: "msg_b", auto: true, overflow: true })
          engine.onSessionCompacted(sid)
          // a second event for the same part must not add a second row
          engine.onPartUpdated({ type: "compaction", id: "prt_cmp", sessionID: sid, messageID: "msg_b", auto: true, overflow: true })
          return { info: { ...assistantMsg(sid), id: "msg_c", tokens: { input: 20_000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [{ type: "text", text: "answer" }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    engine = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r = await engine.run({ script: S13 })
    assert.equal(r.status, "completed", r.error)
    const s: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    const a = s.agents[s.agentOrder[0]]
    const compacts = a.activity.filter((x: any) => x.kind === "compact")
    assert.equal(compacts.length, 1, "exactly one compact row")
    assert.equal(compacts[0].title, "auto compaction · context overflow")
    assert.equal(compacts[0].preview, "context before: 150k tokens")
    assert.ok(compacts[0].endedAt >= compacts[0].startedAt, "row closed by session.compacted")
    assert.equal(a.toolCalls, 1, "compaction is not a tool call")
    assert.equal(a.contextTokens, 20_000, "context reflects the call after the compaction")
    assert.ok(a.liveFeed.some((f: any) => f.kind === "compact" && /compacting context/.test(f.text)), "feed has the start")
    assert.ok(a.liveFeed.some((f: any) => f.kind === "compact" && f.text === "context compacted"), "feed has the end")
    assert.ok(s.logs.some((l: any) => l.message === "res: context compacted"), "run log line")
    console.log("  ok: compact row with context-before, closed on session.compacted, tool count unaffected")
  }

  // ---- test 14: meta.phases agents: pending slots before the script gets there ----
  console.log("test 14: meta.phases `agents` counts every planned agent from the start; completed drops unused slots, failed keeps them")
  {
    for (const bad of ["-1", "1.5", '"3"', '[""]', "[1]", "1001"]) {
      assert.throws(
        () => parseScript(`export const meta = { name: "x", description: "d", phases: [{ title: "A", agents: ${bad} }] }\nphase("A")`),
        /agents must be a count/,
        `should reject agents: ${bad}`,
      )
    }
    assert.equal(parseScript(`export const meta = { name: "x", description: "d", phases: [{ title: "A", agents: 0 }, { title: "B", agents: ["b:1"] }] }\n`).meta.phases?.length, 2)

    const labels: Record<string, { label: string }> = { a1: { label: "a" }, b1: { label: "b" }, c1: { label: "c" }, x1: { label: "x" }, y1: { label: "y" } }
    const slots = (agents: PhaseDef["agents"], ids: string[]) => pendingSlots({ agents, agentIds: ids }, labels)
    assert.deepEqual(slots(["a", "b", "c"], []), ["a", "b", "c"])
    assert.deepEqual(slots(["a", "b", "c"], ["b1"]), ["a", "c"], "a spawned agent fills its own slot")
    assert.deepEqual(slots(["a", "b", "c"], ["x1"]), ["b", "c"], "an unplanned label fills the first free slot")
    assert.deepEqual(slots(["a", "b", "c"], ["c1", "x1"]), ["b"])
    assert.deepEqual(slots(3, ["x1"]), ["", ""], "a bare count has anonymous slots")
    assert.deepEqual(slots(2, ["a1", "b1", "c1"]), [], "spawning more than planned just grows the phase")
    assert.deepEqual(slots(undefined, ["a1"]), [])
    assert.equal(phaseTotal({ agents: 2, agentIds: ["a1", "b1", "c1"] }), 3)
    assert.equal(phaseTotal({ agents: ["a", "b"], agentIds: ["y1"] }), 2)

    const META14 = `export const meta = { name: "t14", description: "planned agents", phases: [
  { title: "Scan", agents: ["scan:a", "scan:b", "scan:c"] },
  { title: "Check", agents: 2 },
  { title: "Report", agents: 1 },
  { title: "Extra" },
] }
phase("Scan")
await parallel(["a", "b", "c"].map((k) => () => agent("scan " + k, { label: "scan:" + k })))
`
    // Check spawns one agent fewer than it planned
    const S14 = META14 + `phase("Check")
await agent("check 1", { label: "check:1" })
phase("Report")
return await agent("report", { label: "report" })
`
    const seen: Record<string, { total: number; count: number; pending: string[][] }> = {}
    let e14: RunEngine | undefined
    const client = {
      session: {
        async create() {
          return { id: `ses_t14_${++sessionSeq}` }
        },
        async prompt(args: any) {
          const task = String(args.body?.parts?.[0]?.text ?? "").split("--- TASK ---")[1]?.trim() ?? ""
          const s = (e14 as any).state as RunState
          seen[task] = { total: s.agentTotal!, count: s.agentCount, pending: s.phases.map((p) => pendingSlots(p, s.agents)) }
          return { info: assistantMsg(args.path.id), parts: [{ type: "text", text: "ok " + task }] }
        },
        async abort() {
          return true
        },
      },
    }
    const rid = generateRunId()
    e14 = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid)
    const r = await e14.run({ script: S14 })
    assert.equal(r.status, "completed", r.error)
    assert.deepEqual(seen["scan a"], { total: 6, count: 3, pending: [[], ["", ""], [""], []] }, "Check and Report are pending while Scan runs")
    assert.deepEqual(seen["check 1"], { total: 6, count: 4, pending: [[], [""], [""], []] })
    assert.deepEqual(seen["report"], { total: 6, count: 5, pending: [[], [""], [], []] }, "the unused Check slot stays until the run ends")
    const s: any = JSON.parse(readFileSync(join(runsRoot, rid, "state.json"), "utf8"))
    assert.equal(s.agentTotal, 5, "a completed run drops the slots it never filled")
    assert.equal(s.agentCount, 5)
    assert.ok(s.phases.every((p: any) => p.agents === undefined))
    const start = readFileSync(join(runsRoot, rid, "journal.jsonl"), "utf8").split("\n").map((l) => (l ? JSON.parse(l) : null)).find((j) => j?.type === "run-start")
    assert.equal(start.agentEstimate, 6, "journal records the planned agent count")

    const rid2 = generateRunId()
    e14 = new RunEngine({ client: client as any, opencodeDir, runsRoot, mainSessionID: "ses_main", availableModels: new Set() }, rid2)
    const r2 = await e14.run({ script: META14 + `throw new Error("boom")\n` })
    assert.equal(r2.status, "failed")
    const s2: any = JSON.parse(readFileSync(join(runsRoot, rid2, "state.json"), "utf8"))
    assert.equal(s2.agentTotal, 6, "a failed run keeps the agents that never got to run")
    assert.equal(s2.agentDone, 3)
    console.log("  ok: 6 agents planned up front (3/2/1), progress 5/5 on completion, 3/6 on failure")
  }

console.log(`\nALL TESTS PASSED (${Date.now() - t0}ms total, tmp=${tmp})`)
}

main().catch((e) => {
  console.error("\nSELFTEST FAILED:", e)
  process.exit(1)
})
