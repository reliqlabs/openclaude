import { describe, expect, test } from "bun:test"
import { optionsFrom } from "../src/opencode/server.js"

describe("OpenClaude plugin options", () => {
  test("uses safe named-worker defaults", () => {
    expect(optionsFrom()).toEqual({
      autoStart: true,
      worktreeMode: "current",
      waitSeconds: 120,
      acceptDevelopmentChannelRisk: false,
      picker: false,
      pickerWaitSeconds: 1_800,
    })
  })

  test("accepts an explicit picker configuration", () => {
    expect(
      optionsFrom({
        picker: true,
        pickerWaitSeconds: 600,
        permissionMode: "bypass",
        acceptDevelopmentChannelRisk: true,
        worktreeMode: "current",
      }),
    ).toMatchObject({
      picker: true,
      pickerWaitSeconds: 600,
      permissionMode: "bypass",
      acceptDevelopmentChannelRisk: true,
      worktreeMode: "current",
    })
  })

  test("rejects typos and unsafe silent fallbacks", () => {
    expect(() => optionsFrom({ worktreeMode: "externl" })).toThrow("worktreeMode")
    expect(() => optionsFrom({ pickerWaitSeconds: 0 })).toThrow("pickerWaitSeconds")
    expect(() => optionsFrom({ waitSeconds: Number.POSITIVE_INFINITY })).toThrow("waitSeconds")
    expect(() => optionsFrom({ permissionmode: "bypass" })).toThrow("permissionmode")
  })
})
