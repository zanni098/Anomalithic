import { EventBus, type Message, type Provider, type RuntimeEvent, runAgent } from "@anomalithic/runtime"
import { describe, expect, test, vi } from "vitest"
import { type McpCaller, adaptMcpTools, flattenContent } from "../src/adapter.js"

describe("flattenContent", () => {
  test("joins text parts and labels non-text", () => {
    expect(
      flattenContent([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]),
    ).toBe("a\n[image]\nb")
    expect(flattenContent([])).toBe("(no content)")
  })
})

describe("adaptMcpTools", () => {
  test("prefixes names and forwards calls, flattening the result", async () => {
    const caller: McpCaller = {
      callTool: vi.fn(async (name, args) => ({
        content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
      })),
    }
    const tools = adaptMcpTools(
      [{ name: "read", description: "Read a thing", inputSchema: { type: "object" } }],
      caller,
      "fs",
    )
    expect(tools[0]!.name).toBe("fs__read")
    expect(tools[0]!.description).toBe("Read a thing")
    const result = await tools[0]!.execute({ path: "x" }, { sessionId: "t" })
    expect(result.output).toBe('read:{"path":"x"}')
    expect(caller.callTool).toHaveBeenCalledWith("read", { path: "x" })
  })

  test("rejects MCP error responses with their text", async () => {
    const caller: McpCaller = {
      callTool: async () => ({ content: [{ type: "text", text: "boom" }], isError: true }),
    }
    const [tool] = adaptMcpTools([{ name: "fail" }], caller)
    await expect(tool!.execute({}, { sessionId: "t" })).rejects.toThrow("boom")
  })

  test.each([
    {
      label: "error text",
      isError: true,
      content: [{ type: "text", text: "boom" }],
      expected: "Tool fs__read failed: boom",
    },
    {
      label: "literal placeholder error",
      isError: true,
      content: [{ type: "text", text: "(no content)" }],
      expected: "Tool fs__read failed: (no content)",
    },
    {
      label: "empty error",
      isError: true,
      content: [],
      expected: "Tool fs__read failed: MCP tool returned an error without content",
    },
    {
      label: "blank error",
      isError: true,
      content: [{ type: "text", text: "  " }],
      expected: "Tool fs__read failed: MCP tool returned an error without content",
    },
    { label: "explicit success", isError: false, content: [{ type: "text", text: "ok" }], expected: "ok" },
    { label: "default success", isError: undefined, content: [{ type: "text", text: "ok" }], expected: "ok" },
    { label: "empty success", isError: false, content: [], expected: "(no content)" },
  ])("reports $label in the runtime trace and next provider turn", async (response) => {
    const caller: McpCaller = {
      callTool: vi.fn(async () => ({ content: response.content, isError: response.isError })),
    }
    const bus = new EventBus()
    const results: RuntimeEvent[] = []
    bus.on("tool.result", (event) => results.push(event))
    const observed: Message[] = []
    const provider: Provider = {
      id: "scripted",
      name: "Scripted",
      async *stream(request) {
        const toolResult = request.messages.find((message) => message.role === "tool")
        if (!toolResult) {
          yield { type: "tool_call", id: "c1", name: "fs__read", arguments: { path: "x" } }
          yield { type: "done", finishReason: "tool_calls" }
          return
        }
        observed.push(toolResult)
        yield { type: "text_delta", text: "recovered" }
        yield { type: "done", finishReason: "stop" }
      },
    }
    const result = await runAgent({
      provider,
      model: "test",
      messages: [{ role: "user", content: "read" }],
      tools: adaptMcpTools([{ name: "read" }], caller, "fs"),
      bus,
    })
    expect(caller.callTool).toHaveBeenCalledTimes(1)
    expect(caller.callTool).toHaveBeenCalledWith("read", { path: "x" })
    expect(results).toEqual([
      {
        type: "tool.result",
        id: "c1",
        name: "fs__read",
        isError: Boolean(response.isError),
        output: response.expected,
      },
    ])
    expect(observed).toEqual([
      { role: "tool", name: "fs__read", toolCallId: "c1", content: response.expected },
    ])
    expect(result.text).toBe("recovered")
    expect(result.turns).toBe(2)
  })
})
