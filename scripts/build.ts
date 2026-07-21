import { chmod, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const outdir = join(root, "dist")

await rm(outdir, { recursive: true, force: true })
await mkdir(outdir, { recursive: true })

const result = await Bun.build({
  entrypoints: [
    join(root, "src/index.ts"),
    join(root, "src/cli.ts"),
    join(root, "src/channel.ts"),
    join(root, "src/hook.ts"),
    join(root, "src/statusline.ts"),
    join(root, "src/opencode/server.ts"),
    join(root, "src/opencode/tui.tsx"),
    join(root, "src/omp/extension.ts"),
  ],
  outdir,
  root: join(root, "src"),
  target: "bun",
  format: "esm",
  splitting: true,
  sourcemap: "external",
  minify: false,
  // Keep runtime dependencies as normal npm modules. The one exception is the
  // OpenTUI Solid renderer: bundling its runtime path avoids shipping its
  // build-only Babel toolchain (and an otherwise unavoidable consumer audit
  // advisory). THIRD_PARTY_NOTICES.md carries the bundled license terms.
  external: [
    "@modelcontextprotocol/sdk",
    "@modelcontextprotocol/sdk/*",
    "@opencode-ai/plugin",
    "@opencode-ai/plugin/*",
    "@opentui/core",
    "@opentui/core/*",
    "@opentui/keymap",
    "@opentui/keymap/*",
    "solid-js",
    "solid-js/*",
    "zod",
    "zod/*",
  ],
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

for (const name of ["cli.js", "channel.js", "hook.js", "statusline.js"]) {
  await chmod(join(outdir, name), 0o755)
}
