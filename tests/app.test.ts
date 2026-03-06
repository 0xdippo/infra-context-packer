import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { DEFAULT_PACKER_CONFIG } from "../src/config";
import type { AppConfig, ChatCompletionRequest, ContextPackerConfig } from "../src/types";

const ADMIN_KEY = "admin-test-key";
const API_KEY = "agent-test-key";

function makePackerConfig(overrides: Partial<ContextPackerConfig> = {}): ContextPackerConfig {
  return {
    ...DEFAULT_PACKER_CONFIG,
    ...overrides,
    priorities: {
      ...DEFAULT_PACKER_CONFIG.priorities,
      ...overrides.priorities
    },
    classification: {
      ...DEFAULT_PACKER_CONFIG.classification,
      ...overrides.classification
    },
    strategies: {
      ...DEFAULT_PACKER_CONFIG.strategies,
      ...overrides.strategies,
      conversation: {
        ...DEFAULT_PACKER_CONFIG.strategies.conversation,
        ...overrides.strategies?.conversation
      },
      file: {
        ...DEFAULT_PACKER_CONFIG.strategies.file,
        ...overrides.strategies?.file
      },
      tool_output: {
        ...DEFAULT_PACKER_CONFIG.strategies.tool_output,
        ...overrides.strategies?.tool_output
      },
      error_log: {
        ...DEFAULT_PACKER_CONFIG.strategies.error_log,
        ...overrides.strategies?.error_log
      },
      memory: {
        ...DEFAULT_PACKER_CONFIG.strategies.memory,
        ...overrides.strategies?.memory
      },
      system: {
        ...DEFAULT_PACKER_CONFIG.strategies.system,
        ...overrides.strategies?.system
      }
    },
    token_counting: {
      ...DEFAULT_PACKER_CONFIG.token_counting,
      ...overrides.token_counting
    }
  };
}

function makeConfig(packer: ContextPackerConfig, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8070,
    upstream_url: "http://upstream.test/v1/chat/completions",
    upstream_timeout_ms: 30_000,
    admin_key: ADMIN_KEY,
    api_key: API_KEY,
    require_proxy_auth: true,
    forward_auth: true,
    upstream_auth_token: null,
    config_path: "config.json",
    packer,
    ...overrides
  };
}

function makeFetchMock(summaryText = "Recap summary"): {
  fetchImpl: typeof fetch;
  calls: Array<{ kind: "summary" | "upstream"; body: Record<string, unknown>; headers: Headers }>;
} {
  const calls: Array<{ kind: "summary" | "upstream"; body: Record<string, unknown>; headers: Headers }> = [];

  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const firstContent =
      typeof messages[0] === "object" && messages[0] !== null
        ? String((messages[0] as { content?: unknown }).content ?? "")
        : "";
    const kind = firstContent.includes("Summarize the following conversation")
      ? "summary"
      : "upstream";

    calls.push({
      kind,
      body,
      headers: new Headers(init?.headers)
    });

    if (kind === "summary") {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: summaryText
              }
            }
          ]
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    }

    return new Response(
      JSON.stringify({
        id: "chatcmpl_1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "ok"
            },
            finish_reason: "stop"
          }
        ]
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" }
      }
    );
  });

  return {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    calls
  };
}

function longText(seed: string, repeat = 20): string {
  return `${seed} `.repeat(repeat).trim();
}

function makeConversationBody(): ChatCompletionRequest {
  return {
    model: "gpt-4.1-mini",
    messages: [
      {
        role: "user",
        content: longText("Investigate refreshToken retry failures and preserve auth decisions.", 22)
      },
      {
        role: "assistant",
        content: longText("Found the bug in refreshToken and planned exponential backoff plus tests.", 20)
      },
      {
        role: "user",
        content: longText("Apply retry behavior with 1 2 4 second backoff and note user preferences.", 20)
      },
      {
        role: "assistant",
        content: longText("Implemented retry behavior and still need the regression tests.", 18)
      }
    ]
  };
}

function makeStreamingFetchMock(): typeof fetch {
  const fetchImpl = vi.fn(async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chunk-1"}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    });

    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache"
      }
    });
  });

  return fetchImpl as unknown as typeof fetch;
}

describe("context packer", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("passes through under-budget requests unchanged", async () => {
    const packer = makePackerConfig({ token_budget: 4096 });
    const mock = makeFetchMock();
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const response = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "pass-through")
      .send({
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: "hello" }]
      });

    expect(response.status).toBe(200);
    expect(response.headers["x-context-packer-compressed"]).toBe("false");
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0].kind).toBe("upstream");
    expect(mock.calls[0].body.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(mock.calls[0].headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
  });

  it("compresses old conversation turns and reuses cached recaps within a session", async () => {
    const packer = makePackerConfig({
      token_budget: 160,
      classification: {
        recent_conversation_turns: 1,
        recent_tool_turns: 1,
        active_file_lookback_turns: 3
      },
      strategies: {
        ...DEFAULT_PACKER_CONFIG.strategies,
        conversation: {
          ...DEFAULT_PACKER_CONFIG.strategies.conversation,
          min_turns_before_compress: 2
        }
      }
    });
    const mock = makeFetchMock("Compressed recap");
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const body = makeConversationBody();

    const first = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "recap-session")
      .send(body);

    const second = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "recap-session")
      .send(body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers["x-context-packer-compressed"]).toBe("true");
    expect(second.headers["x-context-packer-compressed"]).toBe("true");

    const summaryCalls = mock.calls.filter((call) => call.kind === "summary");
    const upstreamCalls = mock.calls.filter((call) => call.kind === "upstream");

    expect(summaryCalls).toHaveLength(1);
    expect(upstreamCalls).toHaveLength(2);
    expect(
      JSON.stringify(upstreamCalls[0].body.messages).includes("[📦 Context Packer — Conversation recap")
    ).toBe(true);
    expect(
      JSON.stringify(upstreamCalls[1].body.messages).includes("[📦 Context Packer — Conversation recap")
    ).toBe(true);

    const session = await request(app)
      .get("/api/sessions/recap-session")
      .set("Authorization", `Bearer ${ADMIN_KEY}`);

    expect(session.status).toBe(200);
    expect(session.body.recaps).toHaveLength(1);
    expect(session.body.recaps[0].content).toBeUndefined();
    expect(session.text.includes("Compressed recap")).toBe(false);
  });

  it("respects manual mode unless compression is explicitly requested", async () => {
    const packer = makePackerConfig({
      mode: "manual",
      token_budget: 160,
      classification: {
        recent_conversation_turns: 1,
        recent_tool_turns: 1,
        active_file_lookback_turns: 3
      },
      strategies: {
        ...DEFAULT_PACKER_CONFIG.strategies,
        conversation: {
          ...DEFAULT_PACKER_CONFIG.strategies.conversation,
          min_turns_before_compress: 2
        }
      }
    });
    const mock = makeFetchMock("Manual recap");
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const body = makeConversationBody();

    const withoutHeader = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "manual-session")
      .send(body);

    const withHeader = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "manual-session-force")
      .set("x-context-compress", "true")
      .send(body);

    expect(withoutHeader.status).toBe(200);
    expect(withHeader.status).toBe(200);
    expect(withoutHeader.headers["x-context-packer-compressed"]).toBe("false");
    expect(withHeader.headers["x-context-packer-compressed"]).toBe("true");

    const upstreamCalls = mock.calls.filter((call) => call.kind === "upstream");
    expect(JSON.stringify(upstreamCalls[0].body.messages).includes("[📦 Context Packer")).toBe(false);
    expect(JSON.stringify(upstreamCalls[1].body.messages).includes("[📦 Context Packer")).toBe(true);
  });

  it("persists file pins and prevents pinned file compression", async () => {
    const packer = makePackerConfig({
      token_budget: 80,
      token_counting: {
        ...DEFAULT_PACKER_CONFIG.token_counting,
        overhead_buffer_tokens: 0
      }
    });
    const mock = makeFetchMock();
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const fileMessage = [
      "File: src/auth/refresh.ts",
      "export function refreshToken(client: OAuthClient) {",
      "  const retries = [1000, 2000, 4000];",
      "  return client.refresh(retries);",
      "}",
      "",
      ...Array.from({ length: 12 }, (_, index) => [
        `export function helper${index}(token: string, timeoutMs: number) {`,
        "  const normalized = token.trim();",
        "  if (!normalized) {",
        '    throw new Error("missing token");',
        "  }",
        "  return `${normalized}:${timeoutMs}`;",
        "}",
        ""
      ]).flat(),
      "export function revokeToken(token: string) {",
      "  return token.trim();",
      "}",
      "",
      "export type TokenConfig = {",
      "  retries: number[];",
      "  timeoutMs: number;",
      "};"
    ].join("\n");

    const body = {
      model: "gpt-4.1-mini",
      messages: [{ role: "user", content: fileMessage }]
    };

    const unpinned = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "file-unpinned")
      .send(body);

    const pinned = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "file-pinned")
      .set("x-context-pin", "file:src/auth/refresh.ts")
      .send(body);

    expect(unpinned.status).toBe(200);
    expect(pinned.status).toBe(200);

    const upstreamCalls = mock.calls.filter((call) => call.kind === "upstream");
    expect(JSON.stringify(upstreamCalls[0].body.messages).includes("File compressed")).toBe(true);
    expect(JSON.stringify(upstreamCalls[1].body.messages).includes("File compressed")).toBe(false);
    expect(JSON.stringify(upstreamCalls[1].body.messages).includes("export function refreshToken")).toBe(true);
    expect(pinned.headers["x-context-packer-warning"]).toBe("budget_exceeded");

    const pins = await request(app)
      .get("/api/pins")
      .query({ session_id: "file-pinned" })
      .set("Authorization", `Bearer ${ADMIN_KEY}`);

    expect(pins.status).toBe(200);
    expect(pins.body.pins).toHaveLength(1);
    expect(pins.body.pins[0].type).toBe("file");
    expect(pins.body.pins[0].pattern).toBeUndefined();
    expect(pins.body.pins[0].pattern_ref).toBeDefined();
    expect(pins.text.includes("src/auth/refresh.ts")).toBe(false);

    const session = await request(app)
      .get("/api/sessions/file-pinned")
      .set("Authorization", `Bearer ${ADMIN_KEY}`);

    expect(session.status).toBe(200);
    expect(session.text.includes("src/auth/refresh.ts")).toBe(false);
    expect(session.body.referenced_files[0].file).toBeUndefined();
    expect(session.body.referenced_files[0].file_ref).toBeDefined();
  });

  it("deduplicates repeated error logs and keeps the latest occurrence full", async () => {
    const packer = makePackerConfig({
      token_budget: 80,
      classification: {
        recent_conversation_turns: 1,
        recent_tool_turns: 1,
        active_file_lookback_turns: 3
      },
      token_counting: {
        ...DEFAULT_PACKER_CONFIG.token_counting,
        overhead_buffer_tokens: 0
      }
    });
    const mock = makeFetchMock();
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const errorText = [
      "TypeError: boom",
      "    at refreshToken (src/auth/refresh.ts:10:2)",
      "    at AuthManager.refresh (src/auth/manager.ts:42:7)",
      "    at processQueue (src/runtime/queue.ts:18:4)",
      "    at async handleRequest (src/server/request.ts:99:11)",
      "    at async main (src/index.ts:21:3)"
    ].join("\n");

    const response = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-session-id", "error-session")
      .send({
        model: "gpt-4.1-mini",
        messages: [
          { role: "assistant", content: errorText },
          { role: "assistant", content: errorText },
          { role: "assistant", content: errorText },
          { role: "assistant", content: errorText },
          { role: "user", content: longText("Continue debugging the auth flow.", 8) }
        ]
      });

    expect(response.status).toBe(200);
    expect(response.headers["x-context-packer-compressed"]).toBe("true");

    const upstreamCall = mock.calls.find((call) => call.kind === "upstream");
    expect(upstreamCall).toBeDefined();
    const payload = JSON.stringify(upstreamCall?.body.messages);
    expect(payload.includes("[Error: TypeError: boom")).toBe(true);
    expect(payload.match(/TypeError: boom/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("supports streaming upstream responses", async () => {
    const app = createApp({
      config: makeConfig(makePackerConfig({ token_budget: 4096 })),
      fetchImpl: makeStreamingFetchMock()
    });

    const response = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .send({
        model: "gpt-4.1-mini",
        stream: true,
        messages: [{ role: "user", content: "hello" }]
      });

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["x-context-packer-compressed"]).toBe("false");
    expect(response.text).toContain('data: {"id":"chunk-1"}');
    expect(response.text).toContain("data: [DONE]");
  });

  it("honors explicit low request budgets without an artificial floor", async () => {
    const packer = makePackerConfig({
      token_budget: 4096,
      classification: {
        recent_conversation_turns: 1,
        recent_tool_turns: 1,
        active_file_lookback_turns: 3
      },
      strategies: {
        ...DEFAULT_PACKER_CONFIG.strategies,
        conversation: {
          ...DEFAULT_PACKER_CONFIG.strategies.conversation,
          min_turns_before_compress: 2
        }
      },
      token_counting: {
        ...DEFAULT_PACKER_CONFIG.token_counting,
        overhead_buffer_tokens: 0
      }
    });
    const mock = makeFetchMock("Low budget recap");
    const app = createApp({
      config: makeConfig(packer),
      fetchImpl: mock.fetchImpl
    });

    const response = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .set("x-context-budget", "50")
      .send(makeConversationBody());

    expect(response.status).toBe(200);
    expect(response.headers["x-context-packer-compressed"]).toBe("true");
  });

  it("sanitizes upstream failures", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("connect ECONNREFUSED 10.0.0.7");
    });
    const app = createApp({
      config: makeConfig(makePackerConfig()),
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    const response = await request(app)
      .post("/v1/chat/completions")
      .set("Authorization", `Bearer ${API_KEY}`)
      .send({
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: "hello" }]
      });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe("Upstream request failed");
    expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
  });
});
