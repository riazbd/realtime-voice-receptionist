import { describe, expect, it, vi } from "vitest";
import { GroqOssLlm } from "../../src/server/providers/llm/groq-oss";
import type { LlmEvent, LlmStreamRequest } from "../../src/server/providers/llm/types";

function sse(parts: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function collect(events: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function request(overrides: Partial<LlmStreamRequest> = {}): LlmStreamRequest {
  return {
    messages: [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "I need a cleaning" },
    ],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("GroqOssLlm", () => {
  it("streams text deltas and a done event", async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" there"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    ) as unknown as typeof fetch;

    const llm = new GroqOssLlm({ apiKey: "gsk_test", fetchImpl: fetchMock });
    const events = await collect(llm.stream(request()));

    expect(events).toEqual([
      { type: "text", text: "Hello" },
      { type: "text", text: " there" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("sends tools, low reasoning effort and a token cap", async () => {
    let body: Record<string, any> = {};
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return sse(["data: [DONE]\n\n"]);
    }) as unknown as typeof fetch;
    const tools = [
      { type: "function" as const, function: { name: "f", description: "d", parameters: { type: "object" } } },
    ];
    const llm = new GroqOssLlm({
      apiKey: "gsk_test",
      model: "openai/gpt-oss-120b",
      fetchImpl: fetchMock,
      maxTokens: 180,
    });
    await collect(llm.stream(request({ tools })));

    expect(body.stream).toBe(true);
    expect(body.max_completion_tokens).toBe(180);
    expect(body.reasoning_effort).toBe("low");
    expect(body.tools).toEqual(tools);
    expect(body.messages[1]).toEqual({ role: "user", content: "I need a cleaning" });
  });

  it("assembles fragmented tool-call arguments", async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"check_availability","arguments":"{\\"from\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"2026-12-04\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    ) as unknown as typeof fetch;

    const llm = new GroqOssLlm({ apiKey: "gsk_test", fetchImpl: fetchMock });
    const events = await collect(llm.stream(request()));
    expect(events).toEqual([
      {
        type: "tool_call",
        id: "call_1",
        name: "check_availability",
        args: { from: "2026-12-04" },
        rawArguments: '{"from":"2026-12-04"}',
        parseError: undefined,
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });

  it("retries once on 429 using retry-after", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("slow", { status: 429, headers: { "retry-after": "1" } });
      return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
    }) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});
    const llm = new GroqOssLlm({ apiKey: "gsk_test", fetchImpl: fetchMock, sleep });

    const events = await collect(llm.stream(request()));
    expect(events[0]).toEqual({ type: "text", text: "ok" });
    expect(sleep).toHaveBeenCalledWith(1000, expect.anything());
    expect(calls).toBe(2);
  });

  it("keeps Gemini's thought signature and sends it back on the next round", async () => {
    const bodies: Array<Record<string, any>> = [];
    const signature = { google: { thought_signature: "sig-abc" } };
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", extra_content: signature, function: { name: "check_availability", arguments: "{}" } }] } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    }) as unknown as typeof fetch;
    const llm = new GroqOssLlm({ providerName: "gemini", apiKey: "k", fetchImpl: fetchMock });

    const events = await collect(llm.stream(request()));
    const call = events.find((e) => e.type === "tool_call");
    expect(call).toMatchObject({ type: "tool_call", extraContent: signature });

    // The agent echoes the call back (as conversation-agent does) and Gemini must see the signature.
    await collect(
      llm.stream(
        request({
          messages: [
            { role: "user", content: "Friday?" },
            { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "check_availability", arguments: "{}" }, extra_content: signature }] },
            { role: "assistant", content: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "check_availability", arguments: "{}" } }] },
          ],
        }),
      ),
    );
    const sent = bodies[1]!.messages;
    expect(sent[1].tool_calls[0].extra_content).toEqual(signature);
    // A call another model made (after a failover) gets Google's documented placeholder.
    expect(sent[2].tool_calls[0].extra_content).toEqual({ google: { thought_signature: "skip_thought_signature_validator" } });
  });

  it("never sends Gemini's extra_content to other providers", async () => {
    let body: Record<string, any> = {};
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return sse(["data: [DONE]\n\n"]);
    }) as unknown as typeof fetch;
    const llm = new GroqOssLlm({ providerName: "groq", apiKey: "k", fetchImpl: fetchMock });
    await collect(
      llm.stream(
        request({
          messages: [
            { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "x", arguments: "{}" }, extra_content: { google: {} } }] },
          ],
        }),
      ),
    );
    expect(body.messages[0].tool_calls[0]).not.toHaveProperty("extra_content");
  });

  it("fails at once on a 429 when retries are off (a fallback LLM will answer instead)", async () => {
    const fetchMock = vi.fn(async () => new Response("slow down", { status: 429, headers: { "retry-after": "2" } })) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});
    const llm = new GroqOssLlm({ providerName: "groq", apiKey: "k", fetchImpl: fetchMock, sleep, rateLimitRetries: 0 });
    await expect(collect(llm.stream(request()))).rejects.toMatchObject({ code: "rate_limited" });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
