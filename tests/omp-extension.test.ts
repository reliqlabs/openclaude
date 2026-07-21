import { describe, expect, test } from "bun:test"
import { configFromEnv, hasOmpPickerFlag } from "../src/omp/extension.js"

describe("omp extension config", () => {
  test("defaults are safe and picker is off", () => {
    const config = configFromEnv({})
    expect(config.picker).toBe(false)
    expect(config.autoStart).toBe(true)
    expect(config.worktreeMode).toBe("current")
    expect(config.waitSeconds).toBe(120)
    expect(config.acceptDevelopmentChannelRisk).toBe(false)
    expect(config.permissionMode).toBeUndefined()
  })

  test("parses the omp environment", () => {
    const config = configFromEnv({
      OPENCLAUDE_WORKER: "reviewer",
      OPENCLAUDE_MODEL: "sonnet",
      OPENCLAUDE_PERMISSION_MODE: "manual",
      OPENCLAUDE_WORKTREE_MODE: "external",
      OPENCLAUDE_WAIT_SECONDS: "300",
      OPENCLAUDE_AUTO_START: "false",
      OPENCLAUDE_PICKER: "1",
      OPENCLAUDE_PICKER_WAIT_SECONDS: "600",
    })
    expect(config).toMatchObject({
      worker: "reviewer",
      model: "sonnet",
      permissionMode: "manual",
      worktreeMode: "external",
      waitSeconds: 300,
      autoStart: false,
      picker: true,
      pickerWaitSeconds: 600,
    })
  })

  test("picker enables independently of the worker-tool permission mode", () => {
    // The worker tools keep their own (non-bypass) permission mode while picker
    // mode is on; picker workers hard-set bypass internally.
    const config = configFromEnv({ OPENCLAUDE_PICKER: "1", OPENCLAUDE_PERMISSION_MODE: "manual" })
    expect(config.picker).toBe(true)
    expect(config.permissionMode).toBe("manual")
  })

  test("matches omp boolean flags without scanning positional text after --", () => {
    expect(hasOmpPickerFlag(["omp", "--openclaude-picker"])).toBe(true)
    // omp treats every registered boolean --flag=<value> spelling as true.
    expect(hasOmpPickerFlag(["omp", "--openclaude-picker=false"])).toBe(true)
    expect(hasOmpPickerFlag(["omp", "--openclaude-picker=anything"])).toBe(true)
    expect(hasOmpPickerFlag(["omp", "--openclaude-picker="])).toBe(true)
    expect(hasOmpPickerFlag(["omp", "--openclaude-picker-extra"])).toBe(false)
    expect(hasOmpPickerFlag(["omp", "--", "--openclaude-picker"])).toBe(false)
    expect(hasOmpPickerFlag(["omp", "--", "--openclaude-picker=false"])).toBe(false)
  })

  test("rejects invalid values", () => {
    expect(() => configFromEnv({ OPENCLAUDE_PERMISSION_MODE: "nonsense" })).toThrow(
      "OPENCLAUDE_PERMISSION_MODE",
    )
    expect(() => configFromEnv({ OPENCLAUDE_WAIT_SECONDS: "-1" })).toThrow(
      "OPENCLAUDE_WAIT_SECONDS",
    )
    expect(() => configFromEnv({ OPENCLAUDE_PICKER: "maybe" })).toThrow("OPENCLAUDE_PICKER")
    expect(() => configFromEnv({ OPENCLAUDE_WORKTREE_MODE: "sideways" })).toThrow(
      "OPENCLAUDE_WORKTREE_MODE",
    )
  })
})
