import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareExternalWorktree } from "../src/manager.js"

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(stderr)
  return stdout.trim()
}

async function initRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "openclaude-repo-"))
  cleanup.push(root)
  await git(root, "init", "-q", "-b", "main")
  await writeFile(join(root, "README.md"), "source\n")
  await git(root, "add", "README.md")
  await git(
    root,
    "-c",
    "user.name=OpenClaude Test",
    "-c",
    "user.email=openclaude@example.invalid",
    "commit",
    "-q",
    "-m",
    "initial",
  )
  return root
}

describe("external worktrees", () => {
  test("creates a deterministic linked worktree and preserves the source checkout", async () => {
    const root = await initRepo()
    const home = await mkdtemp(join(tmpdir(), "openclaude-state-"))
    cleanup.push(home)

    const path = await prepareExternalWorktree({
      id: "worktree-test",
      cwd: root,
      worktreeMode: "external",
      home,
    })
    expect(await readFile(join(path, "README.md"), "utf8")).toBe("source\n")
    expect(await git(path, "branch", "--show-current")).toBe("openclaude-worktree-test")
    expect(await git(root, "branch", "--show-current")).toBe("main")
    expect(await prepareExternalWorktree({ id: "worktree-test", cwd: root, home })).toBe(path)

    const unusualPath = await prepareExternalWorktree({
      id: "worktree..name",
      cwd: root,
      worktreeMode: "external",
      home,
    })
    expect(await git(unusualPath, "branch", "--show-current")).toMatch(
      /^openclaude-worktree-name-[a-f0-9]{8}$/,
    )
  })

  test("does not chmod explicit parents and rejects worktrees from another repository", async () => {
    const root = await initRepo()
    const other = await initRepo()
    const container = await mkdtemp(join(tmpdir(), "openclaude-explicit-"))
    cleanup.push(container)
    const parent = join(container, "Development")
    await mkdir(parent)
    await chmod(parent, 0o755)
    const explicit = join(parent, "feature")
    await prepareExternalWorktree({
      id: "explicit-test",
      cwd: root,
      worktreeMode: "external",
      externalWorktreePath: explicit,
    })
    expect((await stat(parent)).mode & 0o777).toBe(0o755)

    const foreign = join(container, "foreign")
    await git(other, "worktree", "add", "-q", "-b", "foreign", foreign)
    await expect(
      prepareExternalWorktree({
        id: "foreign-test",
        cwd: root,
        worktreeMode: "external",
        externalWorktreePath: foreign,
      }),
    ).rejects.toThrow("different Git repository")
  })
})
