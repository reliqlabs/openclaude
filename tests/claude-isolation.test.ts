import { describe, expect, test } from "bun:test"
import {
  claudeSettingSourceArguments,
  isSupportedClaudeVersion,
  normalizeClaudeSettingSources,
} from "../src/manager.js"

describe("Claude customization isolation", () => {
  test("rejects releases where nested project rules bypass source filtering", () => {
    // Claude Code 2.1.211 fixed nested .claude/rules/*.md discovery when the
    // project setting source is excluded. Older releases cannot provide the
    // isolation boundary required by tool-free and advisor workers.
    expect(isSupportedClaudeVersion("2.1.210 (Claude Code)")).toBe(false)
    expect(isSupportedClaudeVersion("2.1.211 (Claude Code)")).toBe(true)
    expect(isSupportedClaudeVersion("2.1.216 (Claude Code)")).toBe(true)
  })

  test("preserves an explicit empty setting-source list on Claude argv", () => {
    // The empty value is significant: omitting the flag would rediscover user,
    // project, and local hooks, plugins, agents, skills, and nested rules.
    expect(normalizeClaudeSettingSources([])).toEqual([])
    expect(claudeSettingSourceArguments([])).toEqual(["--setting-sources", ""])
  })

  test("canonicalizes and validates the only filesystem setting sources", () => {
    expect(normalizeClaudeSettingSources(["local", "user", "local"])).toEqual(["user", "local"])
    expect(claudeSettingSourceArguments(["project", "user"])).toEqual([
      "--setting-sources",
      "user,project",
    ])
    expect(() => normalizeClaudeSettingSources(["managed"])).toThrow(
      "Unknown Claude setting source: managed",
    )
  })
})
