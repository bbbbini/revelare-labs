"use strict";

// REVELARE Labs Runtime: a private HTTP runtime for Hermes3D's custom runtime
// adapter. Binds to 127.0.0.1 only and requires a bearer token on every route.
//   GET  /health, GET /state, GET /registry, POST /v1/chat/completions
//   GET  /v1/sessions/history?session_id=..., POST /v1/sessions/reset
//   GET  /v1/research/tasks?session_id=...
//   GET/POST /v1/research/automation
// Chat transcripts are kept per session in the private folder (transcripts.js)
// so a browser reload can restore the conversation.

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { assertOutsideRepo, loadConfig } = require("./config");
const { buildPrompt } = require("./prompt");
const { cleanupStaleProviderRuns, getProvider } = require("./providers");
const { redactResult } = require("./redact");
const { createJobQueue } = require("./queue");
const { createTranscriptStore } = require("./transcripts");
const { createResearchTaskStore } = require("./tasks");
const { createResearchAutomation } = require("./automation");
const { createUsageStore, retryAfterSeconds } = require("./usage");
const {
  buildCvehAutomationRequest,
  buildCvehStoredRequest,
  runCvehPreflight,
} = require("./cveh");

const RUNTIME_NAME = "REVELARE Labs Runtime";
const RUNTIME_VERSION = "0.1.0";

const sendJson = (res, status, body, extraHeaders = {}) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...extraHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
};

const sendError = (res, status, code, message, extraHeaders) =>
  sendJson(res, status, { error: { code, message } }, extraHeaders);

const tokensMatch = (expected, provided) => {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(provided ?? ""), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const readBearer = (req) => {
  const header = String(req.headers.authorization ?? "");
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
};

// Rejects requests whose Host is not this loopback listener (DNS rebinding).
const isAllowedHost = (req, port) => {
  const host = String(req.headers.host ?? "").toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
};

const readJsonBody = (req, maxBytes) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Request body too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });

const CLI_ERROR_STATUS = {
  timeout: 504,
  output_too_large: 502,
  exit_nonzero: 502,
  spawn_failed: 502,
  aborted: 499,
  empty_response: 502,
  runtime_shutdown: 503,
  usage_limited: 429,
};

const codedError = (code, message) => Object.assign(new Error(message), { code });

// run-now override: absent, or exactly { allowSameNext: true,
// expectedNextSha256: <64 lowercase hex> }. Anything else is bad_override.
const parseRunNowOverride = (value) => {
  if (value === undefined) return { ok: true, override: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "allowSameNext" || keys[1] !== "expectedNextSha256") return { ok: false };
  if (value.allowSameNext !== true) return { ok: false };
  if (typeof value.expectedNextSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.expectedNextSha256)) {
    return { ok: false };
  }
  return { ok: true, override: { allowSameNext: true, expectedNextSha256: value.expectedNextSha256 } };
};

const ABORT_MESSAGES = {
  aborted: "Request was cancelled.",
  runtime_shutdown: "The runtime is shutting down.",
  automation_deadline_exceeded: "Automatic research exceeded its deadline.",
};

// An outer abort (client disconnect, runtime shutdown, automation deadline)
// surfaces from the provider as a generic "aborted" error. Reclassify it with
// the outer signal's coded reason; every other error keeps its own code (for
// example the provider's own cliTimeoutMs "timeout").
const classifyAbort = (error, signal) =>
  signal?.aborted &&
  typeof signal.reason?.code === "string" &&
  (error?.code === "aborted" || error === signal.reason)
    ? signal.reason
    : error;

// Rejects with the signal's reason as soon as it aborts. `cleanup` removes the
// listener once the race has settled.
const abortRace = (signal) => {
  let onAbort = null;
  const promise = new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => {});
  return {
    promise,
    cleanup: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
};

const createRuntimeServer = (
  config,
  { log = console, spawnImpl, env = process.env, repoRoot, automationDeadlineMs } = {},
) => {
  const researcher = config.researchers[0];
  const provider = getProvider(researcher.provider);
  const activeModelId = researcher.model || provider.modelId;
  // Per-provider subscription usage waits (private, single writer via P0-E).
  const usage = createUsageStore({ paths: config.paths, repoRoot, log });
  const queue = createJobQueue(config.limits);
  const transcripts = createTranscriptStore({
    paths: config.paths,
    researcherId: researcher.id,
    repoRoot,
  });
  const tasks = createResearchTaskStore({
    paths: config.paths,
    researcherId: researcher.id,
    repoRoot,
  });
  // Private per-run temp base for provider output files (never the project
  // workdir). Runs left behind by a forced exit are removed at startup.
  const providerTempDir = path.join(config.paths.runtimeDir, "provider-tmp");
  assertOutsideRepo(providerTempDir, repoRoot);
  try {
    const removed = cleanupStaleProviderRuns(providerTempDir);
    if (removed > 0) log.warn(`[labs-runtime] removed stale provider temp runs count=${removed}`);
  } catch (error) {
    log.warn(`[labs-runtime] provider temp cleanup failed code=${error?.code ?? "unknown"}`);
  }
  try {
    const recovered = tasks.recoverInterrupted();
    if (recovered > 0) {
      log.warn(`[labs-runtime] recovered interrupted tasks count=${recovered}`);
    }
  } catch (error) {
    log.warn(`[labs-runtime] interrupted task recovery failed code=${error?.code ?? "unknown"}`);
  }
  let activeJobs = 0;
  let automation = null;
  // Aborted once when the server closes; combined into every job's signal so
  // shutdown reaches queued and running providers.
  const runtimeShutdown = new AbortController();
  const activeRuns = new Set();
  const trackRun = (promise) => {
    activeRuns.add(promise);
    promise.then(
      () => activeRuns.delete(promise),
      () => activeRuns.delete(promise),
    );
    return promise;
  };
  const settleActiveRuns = (maxWaitMs) => {
    if (activeRuns.size === 0) return Promise.resolve();
    let timer = null;
    return Promise.race([
      Promise.allSettled([...activeRuns]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  };

  const researcherStatus = () =>
    activeJobs > 0 || automation?.snapshot().status === "running" ? "working" : "idle";

  const handleState = (res) => {
    const stats = queue.stats();
    sendJson(res, 200, {
      profileName: "revelare-labs",
      runtime: {
        name: RUNTIME_NAME,
        version: RUNTIME_VERSION,
        vendor: "REVELARE",
        status: researcherStatus(),
        active_model: activeModelId,
      },
      identity: {
        name: researcher.name,
        role: [researcher.project?.name, researcher.role].filter(Boolean).join(" · "),
        lane: researcher.id,
        model_id: activeModelId,
        project: researcher.project,
      },
      researchers: [
        {
          id: researcher.id,
          name: researcher.name,
          role: researcher.role,
          provider: provider.id,
          model: activeModelId,
          project: researcher.project,
          status: researcherStatus(),
        },
      ],
      queue: { running: stats.running, waiting: stats.waiting, max_waiting: stats.maxQueueLength },
      automation: automation?.snapshot() ?? null,
    });
  };

  const handleRegistry = (res) => {
    sendJson(res, 200, {
      models: { [activeModelId]: { provider: provider.id, label: provider.label } },
    });
  };

  // Appends the stored user text and the reply to the session transcript.
  // A failed save is reported in the response and logged (code only), never
  // silently dropped; the reply itself is still returned.
  const saveTurn = (sessionId, storedUserText, text, startedAt) => {
    if (!sessionId) return false;
    try {
      transcripts.append(sessionId, [
        ...(typeof storedUserText === "string"
          ? [{ role: "user", content: storedUserText, timestamp: startedAt }]
          : []),
        { role: "assistant", content: text, timestamp: Date.now() },
      ]);
      return true;
    } catch (error) {
      log.warn(`[labs-runtime] transcript save failed code=${error?.code ?? "unknown"}`);
      return false;
    }
  };

  const handleHistory = (res, searchParams) => {
    try {
      const { messages, truncated } = transcripts.read(searchParams.get("session_id") ?? "");
      sendJson(res, 200, { session_id: searchParams.get("session_id"), messages, truncated });
    } catch (error) {
      if (error.code === "bad_session") {
        sendError(res, 400, "bad_session", error.message);
        return;
      }
      log.warn(`[labs-runtime] transcript read failed code=${error?.code ?? "unknown"}`);
      sendError(res, 500, "history_unavailable", "Transcript could not be read.");
    }
  };

  const handleResearchTasks = (res, searchParams) => {
    const sessionId = searchParams.get("session_id") ?? "";
    try {
      sendJson(res, 200, {
        session_id: sessionId,
        tasks: tasks.list(sessionId),
        automation: automation?.snapshot() ?? null,
      });
    } catch (error) {
      if (error.code === "bad_session") {
        sendError(res, 400, "bad_session", error.message);
        return;
      }
      log.warn(`[labs-runtime] task history read failed code=${error?.code ?? "unknown"}`);
      sendError(res, 500, "task_history_unavailable", "Research task history could not be read.");
    }
  };

  const handleAutomation = async (req, res) => {
    if (req.method === "GET") {
      sendJson(res, 200, { automation: automation.snapshot() });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req, config.limits.maxRequestBytes);
    } catch (error) {
      sendError(res, error.status ?? 400, "bad_request", error.message);
      return;
    }
    if (body?.action === "run-now") {
      const parsed = parseRunNowOverride(body.override);
      if (!parsed.ok) {
        sendError(res, 400, "bad_override", "override must be { allowSameNext: true, expectedNextSha256: <64 lowercase hex> }.");
        return;
      }
      const current = automation.snapshot();
      if (current.blocked) {
        sendError(res, 409, "automation_blocked", "Automatic research is blocked; a person must re-enable it first.");
        return;
      }
      if (current.status === "running") {
        sendError(res, 409, "automation_busy", "Automatic research is already running.");
        return;
      }
      void automation.execute(parsed.override ? { override: parsed.override } : {}).catch((error) => {
        log.warn(`[labs-runtime] automation run-now failed code=${error?.code ?? "unknown"}`);
      });
      sendJson(res, 202, { accepted: true, automation: automation.snapshot() });
      return;
    }
    if (typeof body?.enabled !== "boolean") {
      sendError(res, 400, "bad_request", "enabled must be a boolean or action must be run-now.");
      return;
    }
    sendJson(res, 200, { automation: automation.setEnabled(body.enabled) });
  };

  const handleReset = async (req, res) => {
    let body;
    try {
      body = await readJsonBody(req, config.limits.maxRequestBytes);
    } catch (error) {
      sendError(res, error.status ?? 400, "bad_request", error.message);
      return;
    }
    try {
      sendJson(res, 200, { ok: true, ...transcripts.reset(String(body?.session_id ?? "")) });
    } catch (error) {
      if (error.code === "bad_session") {
        sendError(res, 400, "bad_session", error.message);
        return;
      }
      log.warn(`[labs-runtime] transcript reset failed code=${error?.code ?? "unknown"}`);
      sendError(res, 500, "reset_failed", "Transcript could not be reset.");
    }
  };

  // Shared research job used by the HTTP chat route and by automatic research.
  // `prompt` goes only to the provider. `storedUserText` is what task history
  // and the transcript keep (for automatic CVEH runs, a safe summary). When a
  // `direction` record is present, providerInvoked is written atomically
  // before the provider is called and the run fails closed if it cannot be.
  const runResearchJob = async ({
    prompt,
    storedUserText,
    sessionId,
    source,
    taskTitle,
    signal,
    direction = null,
    // Memory-only redaction inputs for automatic runs (CVEH next text and
    // coordination IDs). Never stored; dropped when this call returns.
    redactionContext = null,
    // Automation only: ctx.chargeProviderRun, called right before the provider
    // is spawned. false → aborted, throw → that failure; both spawn nothing.
    // The manual HTTP path never passes it (R9).
    onProviderStart = null,
  }) => {
    const startedAt = Date.now();
    let task = null;
    if (sessionId && typeof storedUserText === "string") {
      try {
        task = tasks.create({
          sessionId,
          request: storedUserText,
          provider: provider.id,
          model: activeModelId,
          project: researcher.project,
          source,
          title: taskTitle,
          direction,
        });
      } catch (error) {
        log.warn(`[labs-runtime] task history create failed code=${error?.code ?? "unknown"}`);
      }
    }
    try {
      if (direction && !task) {
        throw codedError("task_history_unavailable", "Research task history could not be written.");
      }
      const queued = queue.enqueue(async () => {
        // A job abandoned by its caller (deadline, shutdown, disconnect) may
        // still be dequeued later: it must never reach the provider.
        if (signal.aborted) throw signal.reason ?? codedError("aborted", ABORT_MESSAGES.aborted);
        // Final usage gate, synchronously before the invocation record: a
        // waiting provider throws usage_limited here, so providerInvoked stays
        // false and nothing is spawned.
        usage.assertReady(provider.id);
        if (direction) {
          let marked = null;
          try {
            marked = tasks.markProviderStarted(task.id);
          } catch (error) {
            log.warn(`[labs-runtime] task provider mark failed code=${error?.code ?? "unknown"}`);
          }
          if (!marked) {
            throw codedError("task_history_unavailable", "Research task history could not be written.");
          }
          task = marked;
        }
        if (onProviderStart && !onProviderStart()) {
          throw codedError("aborted", ABORT_MESSAGES.aborted);
        }
        activeJobs += 1;
        let lastProgressKey = "";
        let lastProgressAt = 0;
        const reportProgress = ({ stage, label } = {}) => {
          if (!task || !stage || !label) return;
          const key = `${stage}:${label}`;
          const timestamp = Date.now();
          if (key === lastProgressKey && timestamp - lastProgressAt < 1_000) return;
          lastProgressKey = key;
          lastProgressAt = timestamp;
          try {
            task = tasks.progress(task.id, { stage, label });
          } catch (error) {
            log.warn(`[labs-runtime] task progress update failed code=${error?.code ?? "unknown"}`);
          }
        };
        try {
          reportProgress({
            stage: "workspace",
            label: researcher.project
              ? `${researcher.project.name} 작업공간을 확인하고 있습니다.`
              : "연구 작업공간을 확인하고 있습니다.",
          });
          let text;
          try {
            text = await provider.complete({
              prompt,
              cwd: researcher.workdir,
              limits: config.limits,
              signal,
              spawnImpl,
              env,
              researcher,
              onProgress: reportProgress,
              tempDir: providerTempDir,
            });
          } catch (providerError) {
            throw usage.settleFailure(provider.id, providerError);
          }
          usage.recordSuccess(provider.id);
          return text;
        } finally {
          activeJobs -= 1;
        }
      });
      // The caller stops waiting as soon as the signal aborts; the abandoned
      // queue entry's rejection is always consumed here.
      queued.catch(() => {});
      const race = abortRace(signal);
      let text;
      try {
        text = await Promise.race([queued, race.promise]);
      } finally {
        race.cleanup();
      }
      if (!text) {
        throw Object.assign(new Error("The provider returned an empty response."), {
          code: "empty_response",
        });
      }
      if (task) {
        try {
          task = tasks.progress(task.id, {
            stage: "finalizing",
            label: "확인한 근거와 다음 작업을 정리하고 있습니다.",
          });
        } catch (error) {
          log.warn(`[labs-runtime] task progress update failed code=${error?.code ?? "unknown"}`);
        }
      }
      log.info(`[labs-runtime] chat ok provider=${provider.id} ms=${Date.now() - startedAt} chars=${text.length}`);
      // Automatic results are masked once here, before any storage; manual
      // replies are stored and returned unchanged (R9).
      let storedText = text;
      let redactionCounts = null;
      if (source === "automation") {
        const redacted = redactResult(text, redactionContext ?? {});
        storedText = redacted.text;
        redactionCounts = redacted.counts;
      }
      const historySaved = saveTurn(sessionId, storedUserText, storedText, startedAt);
      let taskHistorySaved = false;
      if (task) {
        try {
          task = source === "automation"
            ? tasks.complete(task.id, storedText, { redactionContext, redactionCounts })
            : tasks.complete(task.id, storedText);
          taskHistorySaved = true;
        } catch (error) {
          log.warn(`[labs-runtime] task history complete failed code=${error?.code ?? "unknown"}`);
        }
      }
      return { text: storedText, task, historySaved, taskHistorySaved };
    } catch (rawError) {
      const error = classifyAbort(rawError, signal);
      if (task) {
        try {
          task = tasks.fail(task.id, {
            code: error?.code ?? "internal",
            message: error?.code ? error.message : "Runtime error.",
          });
        } catch (taskError) {
          log.warn(`[labs-runtime] task history fail update failed code=${taskError?.code ?? "unknown"}`);
        }
      }
      throw error;
    }
  };

  const handleChat = async (req, res) => {
    let body;
    try {
      body = await readJsonBody(req, config.limits.maxRequestBytes);
    } catch (error) {
      sendError(res, error.status ?? 400, "bad_request", error.message);
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendError(res, 400, "bad_request", "Request body must be a JSON object.");
      return;
    }
    if (body.stream === true) {
      sendError(res, 400, "unsupported", "Streaming is not supported.");
      return;
    }
    let prompt;
    try {
      prompt = buildPrompt({
        messages: body.messages,
        researcher,
        maxChars: config.limits.maxPromptChars,
      });
    } catch (error) {
      sendError(res, 400, "bad_request", error.message);
      return;
    }

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort(codedError("aborted", ABORT_MESSAGES.aborted));
    });
    const signal = AbortSignal.any([runtimeShutdown.signal, controller.signal]);
    const startedAt = Date.now();
    const sessionId = typeof body.session_id === "string" ? body.session_id : "";
    const lastUser = [...(Array.isArray(body.messages) ? body.messages : [])]
      .reverse()
      .find((message) => message && message.role === "user" && typeof message.content === "string");
    const source = body.source === "automation" ? "automation" : "manual";
    const taskTitle = typeof body.task_title === "string"
      ? body.task_title.trim().slice(0, 100)
      : "";
    try {
      const { text, task, historySaved, taskHistorySaved } = await trackRun(runResearchJob({
        prompt,
        storedUserText: lastUser ? lastUser.content : undefined,
        sessionId,
        source,
        taskTitle,
        signal,
      }));
      sendJson(res, 200, {
        history_saved: historySaved,
        task_history_saved: taskHistorySaved,
        task: taskHistorySaved ? task : null,
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: activeModelId,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      });
    } catch (error) {
      if (error.code === "queue_full") {
        sendError(res, 429, "queue_full", error.message);
        return;
      }
      const status = CLI_ERROR_STATUS[error.code] ?? 500;
      // Only the error code and message are logged; prompts, outputs and CLI
      // stderr can contain private material and are never logged or returned.
      log.warn(`[labs-runtime] chat failed provider=${provider.id} code=${error.code ?? "unknown"} ms=${Date.now() - startedAt}`);
      if (!res.headersSent && !res.destroyed) {
        const retryHeaders = error.code === "usage_limited" && Number.isFinite(error.usage?.resumeAt)
          ? { "Retry-After": String(retryAfterSeconds(error.usage.resumeAt)) }
          : undefined;
        sendError(res, status, error.code ?? "internal", error.code ? error.message : "Runtime error.", retryHeaders);
      }
    }
  };

  const server = http.createServer((req, res) => {
    if (!isAllowedHost(req, config.port)) {
      sendError(res, 421, "bad_host", "Unexpected Host header.");
      return;
    }
    if (!tokensMatch(config.token, readBearer(req))) {
      sendError(res, 401, "unauthorized", "Missing or invalid bearer token.");
      return;
    }
    const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, status: "ok" });
    } else if (req.method === "GET" && pathname === "/state") {
      handleState(res);
    } else if (req.method === "GET" && pathname === "/registry") {
      handleRegistry(res);
    } else if (req.method === "GET" && pathname === "/v1/sessions/history") {
      handleHistory(res, searchParams);
    } else if (req.method === "GET" && pathname === "/v1/research/tasks") {
      handleResearchTasks(res, searchParams);
    } else if ((req.method === "GET" || req.method === "POST") && pathname === "/v1/research/automation") {
      handleAutomation(req, res).catch((error) => {
        log.warn(`[labs-runtime] automation handler error code=${error?.code ?? "unknown"}`);
        if (!res.headersSent && !res.destroyed) sendError(res, 500, "internal", "Runtime error.");
      });
    } else if (req.method === "POST" && pathname === "/v1/sessions/reset") {
      handleReset(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) sendError(res, 500, "internal", "Runtime error.");
      });
    } else if (req.method === "POST" && pathname === "/v1/chat/completions") {
      handleChat(req, res).catch((error) => {
        log.warn(`[labs-runtime] chat handler error code=${error?.code ?? "unknown"}`);
        if (!res.headersSent && !res.destroyed) sendError(res, 500, "internal", "Runtime error.");
      });
    } else {
      sendError(res, 404, "not_found", "Not found.");
    }
  });
  server.requestTimeout = config.limits.cliTimeoutMs * (config.limits.maxQueueLength + 2);
  const automaticRequest = researcher.automation.mission || [
    `[자동 연구] ${researcher.project?.name ?? "현재 프로젝트"}의 최신 상태와 저장된 프로젝트 기록을 읽기 전용으로 확인하세요.`,
    "아직 끝나지 않은 작업 중 가치가 가장 높은 안전한 다음 작업 하나를 직접 선택하고, 허용된 범위에서 실제 조사를 진행하세요.",
    "확인한 근거, 이번에 수행한 내용, 결론, 남은 불확실성, 다음 안전한 작업을 구분해 기록하세요.",
    "파일 수정, 외부 시스템 시험, 벤더 연락, 결과 제출은 하지 마세요.",
  ].join(" ");
  const deadlineMs = Number.isFinite(automationDeadlineMs) && automationDeadlineMs > 0
    ? automationDeadlineMs
    : config.limits.cliTimeoutMs * (config.limits.maxQueueLength + 1) + 60_000;
  const automationSessionId = `agent:${researcher.id}:main`;
  const automationTitle = `${researcher.project?.name ?? "프로젝트"} 다음 안전 작업 연구`;

  // One automatic run, called in-process (no HTTP self-request, so no
  // transport timeout). With direction "cveh-cli" the CVEH preflight must
  // succeed first; any preflight failure is recorded and the provider is
  // never invoked.
  // Stale CVEH status: no provider, no generic failure task. At most one audit
  // record per status hash (single atomic write), then a blocked outcome.
  const blockOnStale = (preflight, direction) => {
    let scan;
    try {
      scan = tasks.scanAutomation({ sessionId: automationSessionId });
    } catch {
      log.warn("[labs-runtime] automation blocked code=task_history_unreadable");
      return { outcome: "blocked", code: "task_history_unreadable", statusUpdatedAt: null };
    }
    const statusSha = preflight.summary?.statusFileSha256;
    if (!statusSha || !scan.staleAuditStatusShas.has(statusSha)) {
      try {
        tasks.recordBlocked({
          sessionId: automationSessionId,
          request: buildCvehStoredRequest(preflight.summary, { failedCode: "cveh_status_stale" }),
          provider: provider.id,
          model: activeModelId,
          project: researcher.project,
          source: "automation",
          title: automationTitle,
          direction,
          code: "cveh_status_stale",
          message: preflight.message,
          label: "CVEH 상태 기록이 오래되어 자동 연구를 멈췄습니다.",
        });
      } catch (error) {
        log.warn(`[labs-runtime] task history stale record failed code=${error?.code ?? "unknown"}`);
      }
    }
    log.warn("[labs-runtime] automation blocked code=cveh_status_stale");
    const updatedAt = Date.parse(preflight.summary?.statusUpdatedAt ?? "");
    return { outcome: "blocked", code: "cveh_status_stale", statusUpdatedAt: Number.isFinite(updatedAt) ? updatedAt : null };
  };

  const blockOnPreflight = (preflight, direction) => {
    let scan;
    try {
      scan = tasks.scanAutomation({ sessionId: automationSessionId });
    } catch {
      log.warn("[labs-runtime] automation blocked code=task_history_unreadable");
      return { outcome: "blocked", code: "task_history_unreadable", statusUpdatedAt: null };
    }
    const fingerprint = preflight.summary?.blockedFingerprintSha256;
    if (!fingerprint || !scan.blockedAuditKeys.has(`${preflight.code}:${fingerprint}`)) {
      try {
        tasks.recordBlocked({
          sessionId: automationSessionId,
          request: buildCvehStoredRequest(preflight.summary, { failedCode: preflight.code }),
          provider: provider.id,
          model: activeModelId,
          project: researcher.project,
          source: "automation",
          title: automationTitle,
          direction,
          code: preflight.code,
          message: preflight.message,
          label: "CVEH 기준선 확인에서 문제가 있어 자동 연구를 멈췄습니다.",
        });
      } catch (error) {
        log.warn(`[labs-runtime] task history blocked record failed code=${error?.code ?? "unknown"}`);
      }
    }
    log.warn(`[labs-runtime] automation blocked code=${preflight.code}`);
    const updatedAt = Date.parse(preflight.summary?.statusUpdatedAt ?? "");
    return { outcome: "blocked", code: preflight.code, statusUpdatedAt: Number.isFinite(updatedAt) ? updatedAt : null };
  };

  const runAutomationOnce = async (signal, ctx = {}) => {
    const settings = researcher.automation;
    const onProviderStart = typeof ctx.chargeProviderRun === "function" ? ctx.chargeProviderRun : null;
    if (settings.direction !== "cveh-cli") {
      const prompt = buildPrompt({
        messages: [{ role: "user", content: automaticRequest }],
        researcher,
        maxChars: config.limits.maxPromptChars,
      });
      const result = await runResearchJob({
        prompt,
        storedUserText: automaticRequest,
        sessionId: automationSessionId,
        source: "automation",
        taskTitle: automationTitle,
        signal,
        redactionContext: {},
        onProviderStart,
      });
      return { taskId: result.task?.id ?? null };
    }
    const preflight = await runCvehPreflight({
      workdir: researcher.workdir,
      sandbox: researcher.sandbox,
      python: settings.cvehPython,
      timeoutMs: settings.cvehTimeoutMs,
      maxStatusAgeHours: settings.maxStatusAgeHours,
      signal,
      spawnImpl,
      env,
      freshnessMode: settings.freshnessMode,
      researcherId: researcher.id,
      paths: config.paths,
      repoRoot,
    });
    if (preflight.observationWrite && preflight.observationWrite !== "ok") {
      log.warn(`[labs-runtime] cveh observation not recorded code=${preflight.observationWrite}`);
    }
    const direction = {
      ...preflight.summary,
      seats: [{ role: "finn", provider: provider.id, model: activeModelId }],
    };
    if (!preflight.ok && preflight.code === "cveh_status_stale" && !signal.aborted) {
      return blockOnStale(preflight, direction);
    }
    // Approved-baseline integrity failures block at once (audit ≤1 per
    // code:fingerprint); transient execution failures keep the D4 path below.
    if (!preflight.ok && preflight.blockingClass === "blocked" && !signal.aborted) {
      return blockOnPreflight(preflight, direction);
    }
    if (!preflight.ok) {
      const code = signal.aborted && typeof signal.reason?.code === "string"
        ? signal.reason.code
        : preflight.code;
      const message = ABORT_MESSAGES[code] ?? preflight.message;
      try {
        const failedTask = tasks.create({
          sessionId: automationSessionId,
          request: buildCvehStoredRequest(preflight.summary, { failedCode: code }),
          provider: provider.id,
          model: activeModelId,
          project: researcher.project,
          source: "automation",
          title: automationTitle,
          direction,
        });
        tasks.fail(failedTask.id, {
          code,
          message,
          label: "CVEH 다음 단계를 확인하지 못해 실행하지 않았습니다.",
        });
      } catch (error) {
        log.warn(`[labs-runtime] task history preflight record failed code=${error?.code ?? "unknown"}`);
      }
      log.warn(`[labs-runtime] automation preflight failed code=${code}`);
      throw codedError(code, message);
    }
    // Dedupe against the authority scan of every stored task (no listing cap,
    // no cache). A damaged history blocks; an unchanged next skips unless a
    // person's exact one-shot override matches it.
    let scan;
    try {
      scan = tasks.scanAutomation({ sessionId: automationSessionId });
    } catch {
      log.warn("[labs-runtime] automation blocked code=task_history_unreadable");
      return { outcome: "blocked", code: "task_history_unreadable", statusUpdatedAt: null };
    }
    const currentNext = preflight.summary.nextSha256;
    const lastNext = scan.lastProviderCompleted?.nextSha256 ?? null;
    let dedupeOverride = false;
    if (lastNext && currentNext === lastNext) {
      const override = ctx.override;
      if (override?.allowSameNext === true && override.expectedNextSha256 === currentNext) {
        dedupeOverride = true;
        log.info("[labs-runtime] automation override applied code=cveh_next_unchanged");
      } else {
        if (override) log.info("[labs-runtime] automation override ignored reason=expected_mismatch");
        log.info("[labs-runtime] automation skipped code=cveh_next_unchanged");
        return { outcome: "skipped", code: "cveh_next_unchanged" };
      }
    }
    const prompt = buildPrompt({
      messages: [{
        role: "user",
        content: buildCvehAutomationRequest({
          mission: settings.mission,
          projectName: researcher.project?.name,
          preflight,
        }),
      }],
      researcher,
      maxChars: config.limits.maxPromptChars,
    });
    // Approved mode: the provider task carries the baseline_changed audit
    // fingerprint from creation, and the baseline is re-verified right before
    // the charge (mark → verify → charge → spawn). A change fails that task,
    // which is then the only audit record for it.
    const verifyBaseline = preflight.ephemeral.verifyBaseline;
    const changedFingerprint = preflight.ephemeral.baselineChangedFingerprint;
    const providerDirection = {
      ...direction,
      ...(dedupeOverride ? { dedupeOverride: true } : {}),
      ...(changedFingerprint ? { blockedFingerprintSha256: changedFingerprint } : {}),
    };
    const startProvider = verifyBaseline
      ? () => {
          if (!verifyBaseline()) {
            throw codedError("cveh_baseline_changed", "The approved CVEH baseline changed before the provider started.");
          }
          return onProviderStart ? onProviderStart() : true;
        }
      : onProviderStart;
    let result;
    try {
      result = await runResearchJob({
        prompt,
        storedUserText: buildCvehStoredRequest(preflight.summary),
        sessionId: automationSessionId,
        source: "automation",
        taskTitle: automationTitle,
        signal,
        direction: providerDirection,
        onProviderStart: startProvider,
        redactionContext: {
          nextText: preflight.ephemeral.nextText,
          coordinationIds: preflight.ephemeral.coordinationIds,
        },
      });
    } catch (error) {
      if (verifyBaseline && error?.code === "cveh_baseline_changed") {
        log.warn("[labs-runtime] automation blocked code=cveh_baseline_changed");
        return { outcome: "blocked", code: "cveh_baseline_changed", statusUpdatedAt: null };
      }
      throw error;
    }
    return { taskId: result.task?.id ?? null };
  };

  automation = createResearchAutomation({
    config: researcher.automation,
    paths: config.paths,
    researcherId: researcher.id,
    repoRoot,
    log,
    usageGate: usage,
    providerId: provider.id,
    run: async (ctx) => {
      if (runtimeShutdown.signal.aborted) {
        throw codedError("runtime_shutdown", ABORT_MESSAGES.runtime_shutdown);
      }
      // Explicit deadline (AbortSignal.timeout cannot carry a coded reason).
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(codedError("automation_deadline_exceeded", ABORT_MESSAGES.automation_deadline_exceeded));
      }, deadlineMs);
      timer.unref?.();
      const signal = AbortSignal.any([runtimeShutdown.signal, deadline.signal]);
      try {
        return await trackRun(runAutomationOnce(signal, ctx));
      } finally {
        clearTimeout(timer);
      }
    },
  });
  // Closing the server also cancels in-process work: queued and running jobs
  // fail as runtime_shutdown, and the close callback waits briefly (3s) for
  // their failure records before it is called.
  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    if (!runtimeShutdown.signal.aborted) {
      runtimeShutdown.abort(codedError("runtime_shutdown", ABORT_MESSAGES.runtime_shutdown));
    }
    automation?.stop();
    return originalClose((error) => {
      if (typeof callback !== "function") return;
      settleActiveRuns(3_000).then(() => callback(error));
    });
  };
  server.once("listening", () => automation.start());
  server.once("close", () => automation.stop());
  return server;
};

const main = async () => {
  const config = loadConfig();
  const researcher = config.researchers[0];
  if (!fs.existsSync(researcher.workdir)) {
    throw new Error("Researcher working directory is missing. Run `npm run labs-runtime:init` first.");
  }
  // Required lazily: the manager module requires this file at load time.
  const {
    createLockFor,
    isPortListening,
    portInUseError,
    probeLabsRuntime,
  } = require("../server/labs-runtime-manager");
  const { acquireRuntimeOwnership } = require("./lock");
  const alreadyRunning = () =>
    console.info(`[labs-runtime] Labs Runtime is already running on http://${config.host}:${config.port}`);
  if (await probeLabsRuntime(config)) {
    alreadyRunning();
    return;
  }
  // The standalone runtime shares the managed lock: only the owner of the
  // private state directory may create the runtime (and recover its tasks).
  const lock = createLockFor(config, { kind: "standalone" });
  const ownership = await acquireRuntimeOwnership({
    lock,
    probe: () => probeLabsRuntime(config),
    isPortOpen: () => isPortListening(config),
  });
  if (ownership.mode === "existing") {
    alreadyRunning();
    return;
  }
  let server;
  try {
    server = createRuntimeServer(config);
  } catch (error) {
    lock.release();
    throw error;
  }
  server.on("error", (error) => {
    const failure = portInUseError(error);
    console.error(`[labs-runtime] ${failure.message} code=${failure.code ?? "unknown"}`);
    lock.release();
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    console.info(
      `[labs-runtime] listening on http://${config.host}:${config.port} researcher=${researcher.id} provider=${researcher.provider}`,
    );
  });
  const shutdown = () =>
    server.close(() => {
      lock.release();
      process.exit(0);
    });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};

// Exported before main() runs so the lazily required manager module sees a
// complete exports object.
module.exports = { createRuntimeServer };

if (require.main === module) {
  main().catch((error) => {
    console.error(`[labs-runtime] ${error.message}${error.code ? ` code=${error.code}` : ""}`);
    process.exit(1);
  });
}
