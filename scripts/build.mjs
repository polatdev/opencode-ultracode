// Compiles the TUI plugin (src/tui + src/shared) to plain JS in dist/.
//
// opencode runs a TUI plugin's JSX through opentui's Solid transform only when the
// file lives outside node_modules. An npm-installed plugin is inside node_modules,
// so shipping .tsx there falls back to Bun's React-style JSX: every expression is
// evaluated once, eagerly, and <Show> no longer guards its children. Publishing
// output that is already Solid-compiled (universal renderer, @opentui/solid) makes
// the installed plugin behave exactly like the source checkout.

import { transformAsync } from "@babel/core"
import ts from "@babel/preset-typescript"
import solid from "babel-preset-solid"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const src = join(root, "src")
const out = join(root, "dist")
const dirs = ["tui", "shared"]

await rm(out, { recursive: true, force: true })

let count = 0
for (const dir of dirs) {
  for (const name of await readdir(join(src, dir))) {
    if (!/\.tsx?$/.test(name)) continue
    const file = join(src, dir, name)
    const presets = []
    if (name.endsWith(".tsx")) presets.push([solid, { moduleName: "@opentui/solid", generate: "universal" }])
    // rewriteImportExtensions: "./store.ts" -> "./store.js" so dist/ is self-contained
    presets.push([ts, { rewriteImportExtensions: true }])
    const result = await transformAsync(await readFile(file, "utf8"), {
      filename: file,
      configFile: false,
      babelrc: false,
      presets,
    })
    if (!result?.code) throw new Error(`babel produced no output for ${relative(root, file)}`)
    const dest = join(out, relative(src, file)).replace(/\.tsx?$/, ".js")
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, result.code)
    count++
  }
}

console.log(`built ${count} files into ${relative(root, out)}/`)
