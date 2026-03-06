import { Readable } from "node:stream";
import express, { type NextFunction, type Request, type Response } from "express";
import { maybeRequireBearer, requireBearer } from "./lib/auth";
import {
  fetchWithTimeout,
  UpstreamRequestError,
  UpstreamTimeoutError
} from "./lib/http";
import {
  opaqueRef,
  parseBooleanHeader,
  parsePinHeader,
  parsePositiveInteger
} from "./lib/utils";
import { ContextPackingEngine } from "./packing/engine";
import { SessionStore } from "./session/store";
import type {
  AppConfig,
  ChatCompletionRequest,
  GlobalStats,
  PackingOptions,
  Pin,
  Recap
} from "./types";

type CreateAppOptions = {
  config: AppConfig;
  sessionStore?: SessionStore;
  fetchImpl?: typeof fetch;
};

function buildForwardHeaders(req: Request, config: AppConfig): Headers {
  const headers = new Headers({
    "content-type": "application/json"
  });

  const authorization = req.header("authorization");
  if (config.forward_auth && authorization) {
    headers.set("authorization", authorization);
  } else if (config.upstream_auth_token) {
    headers.set("authorization", `Bearer ${config.upstream_auth_token}`);
  }

  const agentId = req.header("x-agent-id");
  if (agentId) {
    headers.set("x-agent-id", agentId);
  }

  return headers;
}

function isPinType(value: unknown): value is "message_index" | "file" | "file_glob" | "last_n_turns" | "content_hash" {
  return (
    value === "message_index" ||
    value === "file" ||
    value === "file_glob" ||
    value === "last_n_turns" ||
    value === "content_hash"
  );
}

function serializePin(pin: Pin) {
  const common = {
    id: pin.id,
    type: pin.type,
    created_at: pin.createdAt
  };

  if (pin.type === "message_index" || pin.type === "last_n_turns") {
    return {
      ...common,
      value: Number(pin.pattern)
    };
  }

  return {
    ...common,
    pattern_ref: opaqueRef(pin.pattern),
    redacted: true
  };
}

function serializeRecap(recap: Recap) {
  return {
    id: recap.id,
    turns_start: recap.turnsStart,
    turns_end: recap.turnsEnd,
    source_ref: recap.sourceHash.slice(0, 12),
    original_tokens: recap.originalTokens,
    compressed_tokens: recap.compressedTokens,
    created_at: recap.createdAt
  };
}

function serializeSession(session: ReturnType<SessionStore["getOrCreate"]>) {
  return {
    session_id: session.sessionId,
    created_at: session.createdAt,
    last_activity_at: session.lastActivityAt,
    current_turn: session.currentTurn,
    last_tokens_in: session.lastTokensIn,
    last_tokens_out: session.lastTokensOut,
    warning: session.lastWarning,
    recaps: session.recaps.map(serializeRecap),
    pins: session.pins.map(serializePin),
    token_history: session.tokenHistory,
    compressed_files: [...session.compressedFiles.entries()].map(([file, data]) => ({
      file_ref: opaqueRef(file),
      ...data
    })),
    referenced_files: [...session.referencedFiles.entries()].map(([file, data]) => ({
      file_ref: opaqueRef(file),
      ...data
    }))
  };
}

function copyUpstreamHeaders(upstreamResponse: globalThis.Response, res: Response): void {
  const allowList = ["content-type", "cache-control", "x-request-id", "x-accel-buffering"];
  for (const header of allowList) {
    const value = upstreamResponse.headers.get(header);
    if (value) {
      res.setHeader(header, value);
    }
  }
}

async function sendUpstreamResponse(
  upstreamResponse: globalThis.Response,
  res: Response,
  preferStreaming: boolean
): Promise<void> {
  copyUpstreamHeaders(upstreamResponse, res);

  const contentType = upstreamResponse.headers.get("content-type") ?? "";
  const shouldStream = preferStreaming || contentType.includes("text/event-stream");
  res.status(upstreamResponse.status);

  if (!shouldStream || !upstreamResponse.body) {
    const bodyText = await upstreamResponse.text();
    res.send(bodyText);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const stream = Readable.fromWeb(upstreamResponse.body as never);
    stream.on("error", reject);
    res.on("finish", resolve);
    res.on("close", resolve);
    stream.pipe(res);
  });
}

function isJsonSyntaxError(error: unknown): error is SyntaxError & { status: number } {
  return error instanceof SyntaxError && typeof (error as { status?: unknown }).status === "number";
}

export function createApp(options: CreateAppOptions) {
  const app = express();
  const fetchImpl = options.fetchImpl ?? fetch;
  const sessionStore = options.sessionStore ?? new SessionStore(options.config.packer.session_ttl_minutes);
  const engine = new ContextPackingEngine(options.config, fetchImpl);
  const adminAuth = requireBearer(options.config.admin_key);
  const proxyAuth = maybeRequireBearer(options.config.api_key, options.config.require_proxy_auth);
  const stats: GlobalStats = {
    requests: 0,
    compressions: 0,
    warnings: 0,
    tokens_in: 0,
    tokens_out: 0,
    tokens_saved: 0
  };

  app.use(express.json({ limit: "10mb" }));

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/api/sessions", adminAuth, (_req, res) => {
    const sessions = sessionStore.list().map((session) => ({
      session_id: session.sessionId,
      created_at: session.createdAt,
      last_activity_at: session.lastActivityAt,
      current_turn: session.currentTurn,
      recaps: session.recaps.length,
      pins: session.pins.length,
      last_tokens_in: session.lastTokensIn,
      last_tokens_out: session.lastTokensOut,
      warning: session.lastWarning
    }));
    res.json(sessions);
  });

  app.get("/api/sessions/:id", adminAuth, (req, res) => {
    const session = sessionStore.get(req.params.id);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }

    return res.json(serializeSession(session));
  });

  app.delete("/api/sessions/:id", adminAuth, (req, res) => {
    const deleted = sessionStore.delete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Session not found" });
    }

    return res.json({ cleared: true, session_id: req.params.id });
  });

  app.get("/api/pins", adminAuth, (req, res) => {
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "default";
    res.json({
      session_id: sessionId,
      pins: sessionStore.listPins(sessionId).map(serializePin)
    });
  });

  app.post("/api/pins", adminAuth, (req, res) => {
    const sessionId =
      typeof req.body?.session_id === "string" && req.body.session_id.trim()
        ? req.body.session_id.trim()
        : "default";
    const pin = req.body?.pin;

    if (!pin || typeof pin !== "object" || !isPinType(pin.type) || typeof pin.pattern !== "string" || !pin.pattern.trim()) {
      return res.status(400).json({ error: "pin.type and pin.pattern are required" });
    }

    const created = sessionStore.addPin(sessionId, pin.type, pin.pattern.trim());
    return res.status(201).json({
      session_id: sessionId,
      pin: serializePin(created)
    });
  });

  app.delete("/api/pins/:pin_id", adminAuth, (req, res) => {
    const existing = sessionStore.findPin(req.params.pin_id);
    if (!existing) {
      return res.status(404).json({ error: "Pin not found" });
    }

    sessionStore.removePin(req.params.pin_id);
    return res.json({
      session_id: existing.sessionId,
      pin: serializePin(existing.pin)
    });
  });

  app.post("/api/compress", adminAuth, async (req, res, next) => {
    try {
      const sessionId =
        typeof req.body?.session_id === "string" && req.body.session_id.trim()
          ? req.body.session_id.trim()
          : "default";
      const session = sessionStore.getOrCreate(sessionId);
      const bodyMessages = Array.isArray(req.body?.messages) ? req.body.messages : session.lastRequestMessages;
      if (!bodyMessages) {
        return res.status(400).json({ error: "messages are required when the session has no cached request" });
      }

      const requestBody: ChatCompletionRequest = {
        ...req.body,
        messages: bodyMessages
      };

      const result = await engine.pack(
        requestBody,
        session,
        {
          authorization: null,
          agentId: null,
          sessionId
        },
        {
          budgetOverride: parsePositiveInteger(String(req.body?.token_budget ?? "")),
          bypass: false,
          forceCompression: true
        }
      );

      return res.json({
        session_id: sessionId,
        messages: result.messages,
        tokens_in: result.tokensIn,
        tokens_out: result.tokensOut,
        compressed: result.compressed,
        warning: result.warning,
        recaps: result.recapCount
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/stats", adminAuth, (_req, res) => {
    res.json({
      ...stats,
      active_sessions: sessionStore.list().length
    });
  });

  app.post("/v1/chat/completions", proxyAuth, async (req, res, next) => {
    try {
      const requestBody = req.body as ChatCompletionRequest;
      if (!Array.isArray(requestBody?.messages)) {
        return res.status(400).json({ error: "messages array is required" });
      }

      const sessionId = req.header("x-session-id")?.trim() || "default";
      const session = sessionStore.getOrCreate(sessionId);
      const pinHeader = req.header("x-context-pin");
      if (pinHeader) {
        for (const pin of parsePinHeader(pinHeader)) {
          sessionStore.addPin(sessionId, pin.type, pin.pattern);
        }
      }

      const packingOptions: PackingOptions = {
        budgetOverride: parsePositiveInteger(req.header("x-context-budget") ?? undefined),
        bypass: parseBooleanHeader(req.header("x-context-bypass") ?? undefined),
        forceCompression: parseBooleanHeader(req.header("x-context-compress") ?? undefined)
      };

      const packed = await engine.pack(
        requestBody,
        session,
        {
          authorization: req.header("authorization") ?? null,
          agentId: req.header("x-agent-id") ?? null,
          sessionId
        },
        packingOptions
      );

      const upstreamResponse = await fetchWithTimeout(
        fetchImpl,
        options.config.upstream_url,
        {
          method: "POST",
          headers: buildForwardHeaders(req, options.config),
          body: JSON.stringify({
            ...requestBody,
            messages: packed.messages
          })
        },
        options.config.upstream_timeout_ms
      );

      stats.requests += 1;
      stats.tokens_in += packed.tokensIn;
      stats.tokens_out += packed.tokensOut;
      stats.tokens_saved += Math.max(0, packed.tokensIn - packed.tokensOut);
      if (packed.compressed) {
        stats.compressions += 1;
      }
      if (packed.warning) {
        stats.warnings += 1;
      }

      res.setHeader("x-context-packer-tokens-in", String(packed.tokensIn));
      res.setHeader("x-context-packer-tokens-out", String(packed.tokensOut));
      res.setHeader("x-context-packer-compressed", String(packed.compressed));
      res.setHeader("x-context-packer-recaps", String(packed.recapCount));
      if (packed.warning) {
        res.setHeader("x-context-packer-warning", packed.warning);
      }

      await sendUpstreamResponse(upstreamResponse, res, requestBody.stream === true);
      return;
    } catch (error) {
      return next(error);
    }
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isJsonSyntaxError(error)) {
      return res.status(400).json({ error: "Invalid JSON body" });
    }

    if (error instanceof UpstreamTimeoutError) {
      return res.status(504).json({ error: "Upstream request timed out" });
    }

    if (error instanceof UpstreamRequestError) {
      return res.status(502).json({ error: "Upstream request failed" });
    }

    return res.status(500).json({ error: "Internal Server Error" });
  });

  return app;
}
