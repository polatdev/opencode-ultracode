// Minimal JSON-Schema validator for agent structured output.
// Supports the subset workflow scripts use: type (object/array/string/number/boolean),
// properties, required, items, enum, additionalProperties.

export class SchemaError extends Error {}

export function validateSchema(value: unknown, schema: unknown, path = "$"): void {
  if (!schema || typeof schema !== "object") return
  const s = schema as any
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type]
    if (!types.some((t: string) => matchesType(value, t)))
      throw new SchemaError(`${path}: expected type ${types.join("|")}, got ${typeName(value)}`)
  }
  if (s.enum && !s.enum.includes(value))
    throw new SchemaError(`${path}: value not in enum [${s.enum.join(", ")}]`)
  if (s.type === "object" || (typeof value === "object" && value !== null && !Array.isArray(value) && s.properties)) {
    const obj = value as Record<string, unknown>
    for (const req of s.required ?? []) {
      if (!(req in obj)) throw new SchemaError(`${path}: missing required property "${req}"`)
    }
    for (const [key, sub] of Object.entries<any>(s.properties ?? {})) {
      if (key in obj) validateSchema(obj[key], sub, `${path}.${key}`)
    }
    if (s.additionalProperties === false && s.properties) {
      // Allowed = every declared property (optional ones included), plus anything
      // listed in required. Building this set from `required` alone would reject
      // valid optional properties.
      const allowed = new Set<string>([...Object.keys(s.properties), ...(s.required ?? [])])
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) throw new SchemaError(`${path}.${k}: additional property not allowed`)
      }
    }
  }
  if (s.type === "array" || Array.isArray(value)) {
    if (Array.isArray(value) && s.items) {
      value.forEach((v, i) => validateSchema(v, s.items, `${path}[${i}]`))
    }
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value)
    case "array":
      return Array.isArray(value)
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number"
    case "integer":
      return Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    default:
      return true
  }
}
function typeName(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

export type ExtractResult =
  | { ok: true; value: unknown; /** set when the text only parsed after a repair; says what was fixed */ repaired?: string }
  | { ok: false; /** what went wrong, with the JSON.parse message and a snippet of what was received — goes back to the model */ error: string }

/**
 * Extract the JSON value from a model's text response.
 *
 * Order: the whole text → the last fenced block → each top-level `{…}` / `[…]`
 * span (found by a string-aware bracket scan, so a nested object never wins over
 * the outer one and prose around the JSON does not matter). A span that does
 * not parse gets one repair attempt for the two slips models make most: raw
 * line breaks inside strings and trailing commas.
 *
 * On failure the error names the cause instead of "no JSON found": the parse
 * error, or "cut off" when a top-level bracket never closes (output limit),
 * plus the head and tail of what was received.
 */
export function extractJson(text: string): ExtractResult {
  const t = String(text ?? "").trim()
  if (!t) return { ok: false, error: "the response was empty" }

  const whole = tryParse(t)
  if (whole.ok) return { ok: true, value: whole.value }

  // fenced block (last one wins: the final answer usually comes last)
  const fences = [...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)]
  for (let i = fences.length - 1; i >= 0; i--) {
    const hit = parseOrRepair(fences[i][1].trim())
    if (hit.ok) return hit
  }

  // top-level bracket spans, in order of appearance
  const spans = bracketSpans(t).filter((s) => s.depth === 0)
  let firstError: string | undefined
  for (const sp of spans.slice(0, 32)) {
    if (sp.end === undefined) continue
    const hit = parseOrRepair(t.slice(sp.start, sp.end + 1))
    if (hit.ok) return hit
    firstError ??= hit.error
  }

  const cut = spans.find((s) => s.end === undefined)
  let why: string
  if (cut) {
    why = `the response seems cut off: the \`${t[cut.start]}\` opened at offset ${cut.start} is never closed (output-length limit?)`
  } else if (firstError) {
    why = `JSON.parse: ${firstError}`
  } else {
    why = "no JSON object or array in the response"
  }
  return { ok: false, error: `${why}; received ${t.length} chars: ${snippet(t)}` }
}

function tryParse(s: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(s) }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) }
  }
}

function parseOrRepair(s: string): ExtractResult {
  const direct = tryParse(s)
  if (direct.ok) return direct
  const fixed = repairJson(s)
  if (fixed.notes.length) {
    const again = tryParse(fixed.text)
    if (again.ok) return { ok: true, value: again.value, repaired: fixed.notes.join(", ") }
  }
  return direct
}

/**
 * Every `{`/`[` with its matching close, string-aware (brackets inside string
 * literals are ignored). `end` is undefined when the bracket never closes.
 */
function bracketSpans(s: string): Array<{ start: number; end?: number; depth: number }> {
  const spans: Array<{ start: number; end?: number; depth: number }> = []
  const stack: number[] = []
  let inStr = false
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === "{" || c === "[") {
      stack.push(spans.length)
      spans.push({ start: i, depth: stack.length - 1 })
    } else if (c === "}" || c === "]") {
      const idx = stack.pop()
      if (idx !== undefined) spans[idx].end = i
    }
  }
  return spans
}

/**
 * Conservative repair of the slips models make most, nothing else: raw control
 * characters inside string literals are escaped, a trailing comma before `}` or
 * `]` is dropped. The text is otherwise untouched.
 */
function repairJson(s: string): { text: string; notes: string[] } {
  let out = ""
  let inStr = false
  let esc = false
  let breaks = 0
  let commas = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inStr = false
      else if (c === "\n" || c === "\r" || c === "\t" || c < " ") {
        breaks++
        out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
        continue
      }
      out += c
      continue
    }
    if (c === '"') inStr = true
    else if (c === ",") {
      let j = i + 1
      while (j < s.length && /\s/.test(s[j])) j++
      if (s[j] === "}" || s[j] === "]") {
        commas++
        continue
      }
    }
    out += c
  }
  const notes: string[] = []
  if (breaks) notes.push(`escaped ${breaks} raw control character${breaks === 1 ? "" : "s"} inside strings`)
  if (commas) notes.push(`removed ${commas} trailing comma${commas === 1 ? "" : "s"}`)
  return { text: out, notes }
}

/** head and tail of the received text, one line, for the error that goes back to the model */
function snippet(t: string): string {
  const s = t.replace(/\s+/g, " ")
  if (s.length <= 240) return `"${s}"`
  return `"${s.slice(0, 120)}" … "${s.slice(-120)}"`
}
