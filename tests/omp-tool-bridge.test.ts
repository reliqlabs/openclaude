import { describe, expect, test } from "bun:test"
import { ompToolContract, ompToolPrompt } from "../src/omp/tool-bridge.js"
import { PickerError } from "../src/picker/core.js"

function context(tools: unknown[] = []) {
  return { messages: [{ role: "user" as const, content: "Use a tool if needed" }], tools }
}

function expectPickerError(operation: () => unknown, code: string, status: number): void {
  try {
    operation()
    throw new Error("expected PickerError")
  } catch (error) {
    expect(error).toBeInstanceOf(PickerError)
    expect((error as PickerError).code).toBe(code)
    expect((error as PickerError).status).toBe(status)
  }
}

describe("OMP host-tool bridge", () => {
  test("normalizes schemas and binds the catalog and choice into a stable contract", () => {
    const tools = [
      {
        name: "read",
        description: " Read one file ",
        parameters: {
          required: ["path"],
          properties: { path: { type: "string" } },
          type: "object",
        },
      },
      { name: "custom" },
    ]
    const first = ompToolContract(context(tools), { type: "tool", name: "read" })
    const retry = ompToolContract(context(structuredClone(tools)), {
      type: "tool",
      name: "read",
    })

    expect(first).toEqual(retry)
    expect(first.tools).toEqual([
      {
        name: "read",
        description: "Read one file",
        input_schema: {
          required: ["path"],
          properties: { path: { type: "string" } },
          type: "object",
        },
      },
      {
        name: "custom",
        input_schema: { type: "object", properties: {}, additionalProperties: true },
      },
    ])
    expect(ompToolContract(context(tools), "auto").key).not.toBe(first.key)
  })

  test("renders a request-bound capture contract without presenting tools as Claude-native", () => {
    const contract = ompToolContract(
      context([{ name: "read", parameters: { type: "object" } }]),
      "required",
    )
    const prompt = ompToolPrompt("Inspect the manifest", "picker-request-1", contract)

    expect(prompt).toContain("OMP is the sole tool executor and approval authority")
    expect(prompt).toContain('The active request_id is "picker-request-1"')
    expect(prompt).toContain("must request exactly one offered tool")
    expect(prompt).toContain('"name":"read"')
  })

  test("rejects ambiguous catalogs and unsatisfiable tool choices before dispatch", () => {
    expectPickerError(
      () => ompToolContract(context([{ name: "read" }, { name: "read" }]), "auto"),
      "invalid_tool",
      400,
    )
    expectPickerError(
      () => ompToolContract(context([{ name: "read" }]), { type: "tool", name: "write" }),
      "invalid_tool_choice",
      400,
    )
    expectPickerError(
      () => ompToolContract(context(), "required"),
      "unsatisfiable_tool_choice",
      409,
    )
  })

  test("drops the catalog entirely when the host forbids tools", () => {
    const contract = ompToolContract(
      context([{ name: "ignored", parameters: Symbol("not needed") }]),
      "none",
    )
    expect(contract.tools).toEqual([])
    expect(contract.choice).toBe("none")
    expect(ompToolPrompt("Summarize", "no-tool-request", contract)).toContain(
      "Offered OMP tools (descriptions and JSON Schemas): []",
    )
  })

  test("fails closed when OMP replaces native tools with an owned text dialect", () => {
    const inbandPrompt = [
      "# Tools",
      "",
      "You may call one or more functions to assist with the user query.",
      "Tool calls are emitted as text using the exact syntax below, not as native provider tool messages.",
      "",
      "<tools>",
      '{"type":"function","function":{"name":"read"}}',
      "</tools>",
      "",
      "## Format guide",
      "Emit a textual tool call.",
    ].join("\n")
    const ownedDialectContext = {
      messages: [{ role: "user" as const, content: "Read a file" }],
      systemPrompt: [inbandPrompt],
    }

    for (const choice of ["auto", "none"] as const) {
      expectPickerError(
        () => ompToolContract(ownedDialectContext, choice),
        "unsupported_tool_dialect",
        409,
      )
    }
  })

  test("rejects non-JSON schemas, control characters, and UTF-8 oversized descriptions", () => {
    expectPickerError(
      () => ompToolContract(context([{ name: "bad", parameters: Symbol("schema") }]), "auto"),
      "invalid_tool_schema",
      400,
    )
    expectPickerError(
      () => ompToolContract(context([{ name: "bad\nname" }]), "auto"),
      "invalid_tool",
      400,
    )
    expectPickerError(
      () => ompToolContract(context([{ name: "large", description: "😀".repeat(5_001) }]), "auto"),
      "tool_catalog_too_large",
      413,
    )
  })
})
