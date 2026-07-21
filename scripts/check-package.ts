import { access, readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const root = join(import.meta.dir, "..")
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  name?: string
  private?: boolean
  bin?: Record<string, string>
  exports?: Record<string, string | Record<string, string>>
  omp?: { extensions?: string[] }
}

const errors: string[] = []
const requiredFiles = [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "docs/configuration.md",
  "docs/releasing.md",
  "docs/troubleshooting.md",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/opencode/server.js",
  "dist/opencode/server.d.ts",
  "dist/opencode/tui.js",
  "dist/opencode/tui.d.ts",
  "dist/omp/extension.js",
  "dist/omp/extension.d.ts",
  "dist/cli.js",
  "dist/channel.js",
  "dist/hook.js",
  "dist/statusline.js",
]

if (manifest.name !== "@reliqlabs/openclaude") {
  errors.push(`unexpected package name: ${manifest.name ?? "missing"}`)
}
if (manifest.private === true) errors.push("package.json is private")

const ompExport = manifest.exports?.["./omp"]
const ompImport = ompExport && typeof ompExport === "object" ? ompExport.import : undefined
const ompTypes = ompExport && typeof ompExport === "object" ? ompExport.types : undefined
if (ompImport !== "./dist/omp/extension.js") {
  errors.push(`unexpected ./omp import export: ${ompImport ?? "missing"}`)
}
if (ompTypes !== "./dist/omp/extension.d.ts") {
  errors.push(`unexpected ./omp types export: ${ompTypes ?? "missing"}`)
}
if (manifest.omp?.extensions?.length !== 1 || manifest.omp.extensions[0] !== ompImport) {
  errors.push("omp.extensions must contain exactly the public ./omp import target")
}

for (const path of requiredFiles) {
  try {
    await access(join(root, path))
  } catch {
    errors.push(`missing build or publication file: ${path}`)
  }
}

if (ompImport) {
  try {
    const extension = (await import(pathToFileURL(join(root, ompImport)).href)) as {
      default?: unknown
    }
    if (typeof extension.default !== "function") {
      errors.push("./omp does not default-export an omp extension function")
    }
  } catch (error) {
    errors.push(`could not import ./omp: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const packed = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: root,
  stdout: "pipe",
  stderr: "pipe",
})
if (packed.exitCode !== 0) {
  errors.push(`npm pack failed: ${packed.stderr.toString().trim()}`)
} else {
  try {
    const report = JSON.parse(packed.stdout.toString()) as Array<{
      unpackedSize: number
      files: Array<{ path: string; mode: number }>
    }>
    const entry = report[0]
    if (!entry) {
      errors.push("npm pack returned no package report")
    } else {
      const files = new Map(entry.files.map((file) => [file.path, file]))
      for (const path of requiredFiles) {
        if (!files.has(path)) errors.push(`file missing from npm package: ${path}`)
      }
      for (const [name, target] of Object.entries(manifest.bin ?? {})) {
        const path = target.replace(/^\.\//, "")
        const file = files.get(path)
        if (!file) errors.push(`binary ${name} is not packed: ${path}`)
        else if ((file.mode & 0o111) === 0) errors.push(`binary ${name} is not executable: ${path}`)
      }
      if (entry.unpackedSize > 5_000_000) {
        errors.push(`package is unexpectedly large: ${entry.unpackedSize} bytes unpacked`)
      }
      const forbidden = entry.files.filter((file) =>
        /^(?:src|tests|scripts|\.github|\.opencode)\//.test(file.path),
      )
      if (forbidden.length) {
        errors.push(
          `development files are packed: ${forbidden.map((file) => file.path).join(", ")}`,
        )
      }
    }
  } catch (error) {
    errors.push(
      `could not parse npm pack report: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

for (const path of new Set(["package.json", ...requiredFiles])) {
  try {
    const text = await readFile(join(root, path), "utf8")
    if (/\/Users\/[^/]+\//.test(text) || /[A-Za-z]:\\Users\\[^\\]+\\/.test(text)) {
      errors.push(`developer-specific absolute path found in ${path}`)
    }
  } catch {
    // Missing files are reported above.
  }
}

if (errors.length) {
  for (const error of errors) console.error(`package: ${error}`)
  process.exit(1)
}

console.log("package: publication surface is complete and clean")
