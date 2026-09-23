// Workflow script parsing and sandboxed execution context.
//
// Scripts are plain JavaScript (NOT TypeScript) that must begin with a pure
// literal `export const meta = {...}`. The body runs in an async sandbox with
// the orchestration primitives as parameters. Deterministic-safety:
// Date.now()/Math.random()/argless new Date() throw, and dangerous globals
// (process, require, fetch, Bun, ...) are shadowed so they resolve to throwers.
// This is a determinism sandbox for resume, NOT a security boundary.

import type { PhaseDef } from "../shared/state.ts"

export interface WorkflowMeta {
  name: string
  description: string
  whenToUse?: string
  phases?: PhaseDef[]
}

export interface ParsedScript {
  meta: WorkflowMeta
  body: string
  /** lint findings that do not block the run (shown in the run log) */
  warnings: string[]
}

const META_RE = /export\s+const\s+meta\s*=\s*/

export function parseScript(script: string): ParsedScript {
  const m = script.match(META_RE)
  if (!m || m.index === undefined) throw new Error("Workflow script must start with `export const meta = { ... }`")
  const start = script.indexOf("{", m.index + m[0].length)
  if (start === -1) throw new Error("Could not find meta object literal")
  // meta is parsed, never evaluated: the parser accepts ONLY literal syntax, so
  // purity is guaranteed by construction and every rejection points at an offset.
  const { value, end } = parseMetaLiteral(script, start)
  const meta = value as WorkflowMeta
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("meta must be an object")
  if (!meta.name || typeof meta.name !== "string") throw new Error("meta.name is required")
  if (!meta.description || typeof meta.description !== "string")
    throw new Error("meta.description is required (one line, shown in the approval dialog)")
  for (const p of meta.phases ?? []) {
    if (!p.title) throw new Error("each meta.phases entry needs a title")
    const n = p.agents
    if (n === undefined) continue
    const ok = Array.isArray(n)
      ? n.length <= 1000 && n.every((l) => typeof l === "string" && l.length > 0)
      : typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1000
    if (!ok)
      throw new Error(`meta.phases "${p.title}": agents must be a count (0-1000) or an array of agent labels, e.g. agents: 3 or agents: ['review:bugs', 'review:perf']`)
  }
  // meta becomes whitespace of the same shape (newlines kept) so line numbers in
  // lint messages and runtime errors match the file the author is looking at
  const blankedMeta = script.slice(start, end + 1).replace(/[^\n]/g, " ")
  const body = (script.slice(0, start) + blankedMeta + script.slice(end + 1)).replace(META_RE, (m) => m.replace(/[^\n]/g, " "))
  const lint = lintScript(body)
  if (lint.errors.length) throw new Error(lint.errors.join("\n"))
  return { meta, body, warnings: lint.warnings }
}

// --- static lint ----------------------------------------------------------------
//
// agent() returns a Promise. A script that stores it without `await` and then
// reads the variable gets `{}` from JSON.stringify, "[object Promise]" in a
// template string and `true` from .filter(Boolean) — the run "succeeds" with
// garbage in the downstream prompts. Models write this often enough that it is
// worth catching before the first agent starts. Errors block the run; warnings
// go to the run log.

export interface LintResult {
  errors: string[]
  warnings: string[]
}

const FIX_HINT = "or use parallel([() => agent(...), ...]) / pipeline(...) for fan-out"

export function lintScript(body: string): LintResult {
  const errors: string[] = []
  const warnings: string[] = []
  const code = blankStringsAndComments(body)
  const lineOf = (offset: number) => code.slice(0, offset).split("\n").length

  // 1) `const x = agent(...)` with no await on the right-hand side
  const assign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*agent\s*\(/g
  for (let m = assign.exec(code); m; m = assign.exec(code)) {
    const name = m[1]
    const line = lineOf(m.index)
    const word = new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`)
    // anything that consumes the promise as a promise counts as intentional
    const consumed =
      new RegExp(`\\bawait\\s+${escapeRe(name)}(?![\\w$])`).test(code) ||
      new RegExp(`\\breturn\\s+${escapeRe(name)}(?![\\w$])`).test(code) ||
      new RegExp(`(?<![\\w$.])${escapeRe(name)}\\s*\\.\\s*(then|catch|finally)\\s*\\(`).test(code) ||
      callArgs(code, /\b(?:Promise\s*\.\s*(?:all|allSettled|race|any)|parallel)\s*\(/g).some((a) => word.test(a))
    if (consumed) continue
    // used as a value: stringified, concatenated or placed in a template → definitely broken
    const stringified =
      callArgs(code, /\bJSON\s*\.\s*stringify\s*\(/g).some((a) => word.test(a)) ||
      new RegExp(`(\\+\\s*${escapeRe(name)}(?![\\w$])|(?<![\\w$.])${escapeRe(name)}\\s*\\+)`).test(code) ||
      templateExprs(body).some((e) => word.test(e))
    const what = `line ${line}: \`${name}\` holds an un-awaited agent() promise`
    if (stringified) errors.push(`${what} and is put into a prompt or string — the agent would receive "{}" / "[object Promise]" instead of the result. Write \`const ${name} = await agent(...)\`, ${FIX_HINT}.`)
    else warnings.push(`${what} and is never awaited — its result is lost and \`if (${name})\` / \`.filter(Boolean)\` are always true. Write \`const ${name} = await agent(...)\`, ${FIX_HINT}.`)
  }

  // 2) bare `agent(...)` statement: result thrown away, run may end before it finishes
  const bare = /(^|[;{}])\s*agent\s*\(/g
  for (let m = bare.exec(code); m; m = bare.exec(code)) {
    const at = m.index + m[0].indexOf("agent")
    errors.push(`line ${lineOf(at)}: agent() is called without \`await\` and its result is discarded — the script would not wait for it. Write \`await agent(...)\`, ${FIX_HINT}.`)
  }
  // a line that starts with agent( after a line ending in an identifier or `)` (ASI)
  const asi = /([\w$]+|[)\]])[ \t]*\n\s*agent\s*\(/g
  for (let m = asi.exec(code); m; m = asi.exec(code)) {
    if (/^(await|return|yield|typeof|void|in|of|case|else|do|throw)$/.test(m[1])) continue
    const at = m.index + m[0].lastIndexOf("agent")
    errors.push(`line ${lineOf(at)}: agent() is called without \`await\` and its result is discarded — the script would not wait for it. Write \`await agent(...)\`, ${FIX_HINT}.`)
  }

  return { errors, warnings }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** the argument text of every call matched by `open` (regex must end at the opening paren) */
function callArgs(code: string, open: RegExp): string[] {
  const out: string[] = []
  for (let m = open.exec(code); m; m = open.exec(code)) {
    const start = m.index + m[0].length
    let depth = 1
    let i = start
    for (; i < code.length && depth > 0; i++) {
      const c = code[i]
      if (c === "(" || c === "[" || c === "{") depth++
      else if (c === ")" || c === "]" || c === "}") depth--
    }
    out.push(code.slice(start, i - 1))
  }
  return out
}

/** the code inside every `${...}` of every template literal (strings are otherwise blanked) */
function templateExprs(src: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i)
      i = nl === -1 ? src.length : nl
    } else if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2)
      i = close === -1 ? src.length : close + 2
    } else if (c === '"' || c === "'") {
      i = skipQuoted(src, i)
    } else if (c === "`") {
      i++
      while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\") i += 2
        else if (src[i] === "$" && src[i + 1] === "{") {
          const start = i + 2
          let depth = 1
          i = start
          while (i < src.length && depth > 0) {
            if (src[i] === "{") depth++
            else if (src[i] === "}") depth--
            i++
          }
          out.push(src.slice(start, i - 1))
        } else i++
      }
      i++
    } else i++
  }
  return out
}

function skipQuoted(src: string, i: number): number {
  const q = src[i]
  i++
  while (i < src.length && src[i] !== q && src[i] !== "\n") {
    if (src[i] === "\\") i++
    i++
  }
  return i + 1
}

/** same length as the input (line numbers survive); string contents and comments become spaces */
function blankStringsAndComments(src: string): string {
  const out = src.split("")
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== "\n") out[k] = " "
  }
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i)
      const end = nl === -1 ? src.length : nl
      blank(i, end)
      i = end
    } else if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2)
      const end = close === -1 ? src.length : close + 2
      blank(i, end)
      i = end
    } else if (c === '"' || c === "'") {
      const end = skipQuoted(src, i)
      blank(i + 1, end - 1)
      i = end
    } else if (c === "`") {
      // blank the literal text but keep `${...}` expressions as code
      i++
      let textStart = i
      while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\") i += 2
        else if (src[i] === "$" && src[i + 1] === "{") {
          blank(textStart, i)
          i += 2
          let depth = 1
          while (i < src.length && depth > 0) {
            if (src[i] === "{") depth++
            else if (src[i] === "}") depth--
            i++
          }
          textStart = i
        } else i++
      }
      blank(textStart, i)
      i++
    } else i++
  }
  return out.join("")
}

// --- meta literal parser ------------------------------------------------------
//
// A recursive-descent parser for the pure-literal subset meta is allowed to use:
// objects, arrays, quoted strings, numbers, true/false/null (trailing commas and
// comments permitted). Anything else — a call, an identifier reference, a template
// string, an operator — is a parse error with an exact position, instead of a
// regex that lets `description: f()` through and blows up later at eval time.

const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y

export function parseMetaLiteral(src: string, start: number): { value: unknown; end: number } {
  let i = start

  const fail = (msg: string, at = i): never => {
    const line = src.slice(0, at).split("\n").length
    const col = at - (src.lastIndexOf("\n", at - 1) + 1) + 1
    const near = src.slice(at, at + 24).split("\n")[0]
    throw new Error(`meta must be a pure object literal — ${msg} at line ${line}:${col}${near ? ` near \`${near}\`` : ""}`)
  }

  const skip = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i++
      if (src[i] === "/" && src[i + 1] === "/") {
        const nl = src.indexOf("\n", i)
        i = nl === -1 ? src.length : nl + 1
      } else if (src[i] === "/" && src[i + 1] === "*") {
        const close = src.indexOf("*/", i + 2)
        if (close === -1) fail("unterminated comment")
        i = close + 2
      } else return
    }
  }

  const parseString = (): string => {
    const quote = src[i]
    if (quote === "`") fail("template strings are not allowed (meta must be static)")
    i++
    let out = ""
    while (i < src.length) {
      const c = src[i]
      if (c === "\\") {
        const e = src[i + 1]
        const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" }
        if (e === "u") {
          const hex = src.slice(i + 2, i + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid \\u escape")
          out += String.fromCharCode(parseInt(hex, 16))
          i += 6
        } else if (e === "x") {
          const hex = src.slice(i + 2, i + 4)
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail("invalid \\x escape")
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else if (e === "\n") {
          i += 2
        } else {
          out += simple[e] ?? e
          i += 2
        }
        continue
      }
      if (c === quote) {
        i++
        return out
      }
      if (c === "\n") fail("unterminated string")
      out += c
      i++
    }
    return fail("unterminated string")
  }

  const parseValue = (): unknown => {
    skip()
    const c = src[i]
    if (c === undefined) return fail("unexpected end of meta literal")
    if (c === '"' || c === "'" || c === "`") return parseString()
    if (c === "{") return parseObject()
    if (c === "[") return parseArray()
    if (c === "-" || c === "+" || (c >= "0" && c <= "9")) {
      const num = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y
      num.lastIndex = i
      const m2 = num.exec(src)
      if (!m2 || m2.index !== i) return fail("invalid number")
      i += m2[0].length
      return Number(m2[0])
    }
    IDENT_RE.lastIndex = i
    const word = IDENT_RE.exec(src)
    if (word && word.index === i) {
      const w = word[0]
      if (w === "true" || w === "false" || w === "null" || w === "undefined") {
        i += w.length
        skip()
        if (src[i] === "(") return fail(`\`${w}\` is not callable here; meta values must be literals`, i)
        return w === "true" ? true : w === "false" ? false : null
      }
      return fail(`\`${w}\` is not a literal — meta values must be strings, numbers, booleans, null, arrays or objects`)
    }
    return fail("unexpected token")
  }

  const parseArray = (): unknown[] => {
    i++ // [
    const out: unknown[] = []
    for (;;) {
      skip()
      if (src[i] === "]") {
        i++
        return out
      }
      if (i >= src.length) return fail("unterminated array")
      out.push(parseValue())
      skip()
      if (src[i] === ",") {
        i++
        continue
      }
      if (src[i] === "]") {
        i++
        return out
      }
      return fail("expected `,` or `]`")
    }
  }

  const parseObject = (): Record<string, unknown> => {
    i++ // {
    const out: Record<string, unknown> = {}
    for (;;) {
      skip()
      if (src[i] === "}") {
        i++
        return out
      }
      if (i >= src.length) return fail("unterminated object")
      if (src[i] === "." || src[i] === "[") return fail("computed or spread keys are not allowed in meta")
      let key: string
      if (src[i] === '"' || src[i] === "'" || src[i] === "`") key = parseString()
      else {
        IDENT_RE.lastIndex = i
        const k = IDENT_RE.exec(src)
        if (!k || k.index !== i) return fail("expected a property name")
        key = k[0]
        i += key.length
      }
      skip()
      if (src[i] === "(") return fail(`\`${key}(...)\` is a method — meta must contain no functions`, i)
      if (src[i] !== ":") return fail(`expected \`:\` after property \`${key}\``)
      i++
      out[key] = parseValue()
      skip()
      if (src[i] === ",") {
        i++
        continue
      }
      if (src[i] === "}") {
        i++
        return out
      }
      return fail("expected `,` or `}`")
    }
  }

  skip()
  if (src[i] !== "{") fail("meta must be an object literal")
  const value = parseObject()
  return { value, end: i - 1 }
}

// --- sandbox ----------------------------------------------------------------

export interface Primitives {
  agent: (prompt: string, opts?: AgentOpts) => Promise<any>
  parallel: (thunks: Array<() => Promise<any>>) => Promise<any[]>
  pipeline: <T, R>(items: T[], ...stages: Array<(prev: any, item: T, index: number) => Promise<R> | R>) => Promise<any[]>
  phase: (title: string) => void
  log: (message: string) => void
  args: any
  budget: Budget
}

export interface AgentOpts {
  label?: string
  phase?: string
  schema?: object
  model?: string
  /** opencode agent to run as (e.g. "general", "explore" or a configured agent); omit for the default */
  agentType?: string
  /** not supported: accepted so a script does not crash, reported in the run log */
  effort?: string
  /** not supported: accepted so a script does not crash, reported in the run log */
  isolation?: string
}

export interface Budget {
  total: number | null
  spent(): number
  remaining(): number
}

function throwing(name: string): any {
  const f: any = () => {
    throw new Error(`Access to global "${name}" is not available in workflow scripts; use log() for output`)
  }
  return new Proxy(f, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive || prop === "then") return undefined
      throw new Error(`Access to "${name}.${String(prop)}" is not available in workflow scripts`)
    },
    apply: () => {
      throw new Error(`Access to global "${name}" is not available in workflow scripts`)
    },
  })
}

/** Deterministic Date: no-arg new Date() and Date.now() throw. */
function makeSafeDate(): any {
  class SafeDate {
    getTime = () => 0
    valueOf = () => 0
    toString = () => ""
    toISOString = () => ""
    constructor(...args: any[]) {
      if (args.length === 0)
        throw new Error("new Date() without arguments is not available in workflow scripts (breaks resume); pass a timestamp via args")
      // delegate to the real Date via a hidden reference
      const D = makeSafeDate as any;
      const real = new D.__impl(...args)
      for (const k of Object.keys(real)) (this as any)[k] = (real as any)[k]
      this.getTime = real.getTime.bind(real)
      this.valueOf = real.valueOf.bind(real)
      this.toString = real.toString.bind(real)
      this.toISOString = real.toISOString.bind(real)
    }
    static now() {
      throw new Error("Date.now() is not available in workflow scripts (breaks resume); pass a timestamp via args")
    }
    static parse(...a: any[]) {
      const D = makeSafeDate as any
      return D.__impl.parse(...a)
    }
    static UTC(...a: any[]) {
      const D = makeSafeDate as any
      return D.__impl.UTC(...a)
    }
  }
  ;(makeSafeDate as any).__impl = Date
  return SafeDate
}

/** Math minus random. */
function makeSafeMath(): any {
  const real = Object.create(Math)
  return new Proxy(real, {
    get(t, prop) {
      if (prop === "random")
        return () => {
          throw new Error("Math.random() is not available in workflow scripts (breaks resume); vary prompts/labels by index")
        }
      const v = (t as any)[prop]
      return typeof v === "function" ? v.bind(t) : v
    },
  })
}

const SHADOWED = [
  "require",
  "process",
  "Bun",
  "fetch",
  "WebSocket",
  "EventSource",
  "crypto",
  "globalThis",
  "self",
  "window",
  "global",
  "Buffer",
  "child_process",
  "fs",
  "os",
  "module",
  "exports",
  "__dirname",
  "__filename",
] as const

/**
 * Build the sandboxed script function. The body runs in an async IIFE with the
 * primitives in scope; dangerous globals are shadowed by the proxy throwers.
 */
export function buildScriptFunction(prims: Primitives, body: string): () => Promise<any> {
  const safeDate = makeSafeDate()
  const safeMath = makeSafeMath()
  const shadows = SHADOWED.map((n) => throwing(n))
  const fn = new Function(
    "agent",
    "parallel",
    "pipeline",
    "phase",
    "log",
    "args",
    "budget",
    "Date",
    "Math",
    "console",
    ...SHADOWED,
    `"use strict"; return (async () => {\n${body}\n})()`,
  )
  const consoleShadow = new Proxy({} as Record<string | symbol, any>, {
    get() {
      return (..._a: any[]) => {
        throw new Error("console is not available in workflow scripts; use log()")
      }
    },
  })
  return () =>
    fn(prims.agent, prims.parallel, prims.pipeline, prims.phase, prims.log, prims.args, prims.budget, safeDate, safeMath, consoleShadow, ...shadows)
}
