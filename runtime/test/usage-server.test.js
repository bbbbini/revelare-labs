"use strict";

// Server-level usage-limit behavior (P0-F R12–R16): fake provider and CVEH
// processes, a unique temporary private folder and an OS-assigned port per
// test. No real provider is ever started.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { loadConfig } = require("../config");
const { initPrivate } = require("../init-private");
const { createRuntimeServer } = require("../server");
const { createResearchTaskStore } = require("../tasks");

const AUTOMATION_SESSION = "agent:researcher-1:main";
const MANUAL_SESSION = "agent:researcher-1:manual";
const RAW_FRAGMENTS = ["Upgrade to Pro", "example.invalid", "fake.user"];
const LIMIT_WITH_TIME = "You've hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade) or try again at 1:11 PM.";
const LIMIT_NO_TIME = "You've hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade).";

const freshStatus = () =>
  `# CVEH project status\n\nGenerated from \`data/project-status.json\` at \`${new Date(Date.now() - 3_600_000).toISOString()}\`.\n\n| GHSA-aaaa-bbbb-cccc |\n`;

const cvehWorkdir = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cveh-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "scripts", "cveh"), "# fake\n");
  fs.writeFileSync(path.join(root, "data", "project-status.json"), "{}");
  return root;
};

// Provider calls follow `behaviors` in order (the last one repeats). CVEH
// commands get a fresh status and a next step.
const scriptedSpawn = (behaviors) => {
  const calls = { provider: [], cveh: [] };
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      if (child.exitCode === null) {
        child.exitCode = 143;
        setImmediate(() => child.emit("close", 143));
      }
    };
    const finish = (code) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit("close", code);
    };
    if (args[2] === "scripts/cveh") {
      calls.cveh.push(args[3]);
      setImmediate(() => {
        child.stdout.write(args[3] === "status" ? freshStatus() : "Continue active hunt: owner/repo\n");
        setImmediate(() => finish(0));
      });
      return child;
    }
    const index = calls.provider.length;
    calls.provider.push({ command, args });
    const behavior = behaviors[Math.min(index, behaviors.length - 1)];
    child.stdin.resume();
    child.stdin.on("finish", () => behavior({ child, args, finish }));
    return child;
  };
  return { spawnImpl, calls };
};

const codexLimit = (message, { gate } = {}) => async ({ child, finish }) => {
  if (gate) await gate;
  child.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message } })}\n`);
  child.stderr.write("account fake.user@example.invalid\n");
  setImmediate(() => finish(1));
};

const codexAnswer = (text) => ({ child, args, finish }) => {
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], text);
  child.stdout.write(`${JSON.stringify({ type: "turn.completed" })}\n`);
  setImmediate(() => finish(0));
};

const codexFails = (stderr) => ({ child, finish }) => {
  child.stderr.write(stderr);
  setImmediate(() => finish(1));
};

const codexHangs = () => () => {};

const startServer = async (t, { spawnImpl, limits, usageState } = {}) => {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-usage-server-"));
  t.after(() => fs.rmSync(privateRoot, { recursive: true, force: true }));
  const env = { LABS_PRIVATE_DIR: privateRoot };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({
    ...(limits ? { limits } : {}),
    researchers: {
      "researcher-1": {
        provider: "codex",
        workdir: cvehWorkdir(t),
        project: { id: "cveh", name: "CVEH", mode: "read-only" },
        automation: { enabled: false, direction: "cveh-cli" },
      },
    },
  }));
  if (usageState) {
    fs.writeFileSync(path.join(paths.runtimeDir, "usage-state.json"), JSON.stringify(usageState), { mode: 0o600 });
  }
  const config = loadConfig(env);
  const logs = [];
  const log = { info: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)) };
  const server = createRuntimeServer(config, { spawnImpl, env: { PATH: "/usr/bin" }, log });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const request = (pathname, { method = "GET", body } = {}) =>
    fetch(`http://127.0.0.1:${config.port}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${config.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const chat = (content = "hello") => request("/v1/chat/completions", {
    method: "POST",
    body: { session_id: MANUAL_SESSION, messages: [{ role: "user", content }] },
  });
  const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
  const usageFile = path.join(config.paths.runtimeDir, "usage-state.json");
  return { config, request, chat, store, logs, privateRoot, usageFile };
};

const waitFor = async (check, timeoutMs = 3_000) => {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const assertRetryAfter = (response, resumeAt) => {
  const header = response.headers.get("retry-after");
  assert.match(header ?? "", /^\d+$/, "Retry-After is whole seconds");
  const expected = Math.ceil((resumeAt - Date.now()) / 1000);
  assert.ok(Math.abs(Number(header) - expected) <= 2, `Retry-After ${header} ≈ ${expected}`);
};

const readAllFiles = (root) => {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...readAllFiles(full));
    else out.push(fs.readFileSync(full, "utf8"));
  }
  return out;
};

const deferred = () => {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
};

test("R12–R13 a queued job is stopped by the usage gate before it is marked as invoked", async (t) => {
  const hold = deferred();
  const { spawnImpl, calls } = scriptedSpawn([codexLimit(LIMIT_WITH_TIME, { gate: hold.promise }), codexAnswer("never")]);
  const server = await startServer(t, { spawnImpl });

  const manual = server.chat("first");
  await waitFor(() => calls.provider.length === 1);
  const runNow = await server.request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
  assert.equal(runNow.status, 202);
  await waitFor(() => server.store.list(AUTOMATION_SESSION).some((task) => task.source === "automation"));
  hold.release();

  const limited = await manual;
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.error.code, "usage_limited");
  const usageState = JSON.parse(fs.readFileSync(server.usageFile, "utf8")).providers.codex;
  assertRetryAfter(limited, usageState.resumeAt);

  // R12: the queued automation job never reached the provider.
  const automationTask = await waitFor(() =>
    server.store.list(AUTOMATION_SESSION).find((task) => task.source === "automation" && task.status !== "running"));
  assert.equal(automationTask.status, "error");
  assert.equal(automationTask.error.code, "usage_limited");
  assert.equal(automationTask.direction.providerInvoked, false);
  assert.equal(automationTask.direction.providerInvokedAt, null);
  assert.equal(calls.provider.length, 1, "only the first job spawned the provider");

  const snapshot = (await (await server.request("/v1/research/automation")).json()).automation;
  assert.equal(snapshot.consecutiveFailures, 0);
  assert.equal(snapshot.runCountToday, 0, "the run was refunded");
  assert.equal(snapshot.lastError.code, "usage_limited");
  assert.equal(snapshot.usageWait.provider, "codex");

  // R13: while waiting, a manual chat gets 429 without any spawn.
  const again = await server.chat("second");
  assert.equal(again.status, 429);
  assertRetryAfter(again, usageState.resumeAt);
  assert.equal(calls.provider.length, 1);
  const manualTasks = server.store.list(MANUAL_SESSION);
  assert.equal(manualTasks.length, 2);
  assert.ok(manualTasks.every((task) => task.status === "error" && task.error.code === "usage_limited"));

  // R15: no raw provider text anywhere in private state or logs.
  const everything = [...readAllFiles(server.privateRoot), ...server.logs, JSON.stringify(body)].join("\n");
  for (const fragment of RAW_FRAGMENTS) assert.equal(everything.includes(fragment), false, fragment);
  assert.ok(server.logs.some((line) => /code=usage_limited patternId=codex\.usage_limit\.try_again_at/.test(line)));
});

test("R14 after the resume time the provider runs again and success clears the wait", async (t) => {
  const now = Date.now();
  const { spawnImpl, calls } = scriptedSpawn([codexAnswer("fresh answer")]);
  const server = await startServer(t, {
    spawnImpl,
    usageState: {
      version: 1,
      providers: {
        codex: {
          code: "usage_limited",
          patternId: "codex.usage_limit.try_again_at",
          detectedAt: now - 3_600_000,
          retryAtKnown: true,
          retryAt: now - 600_000,
          resumeAt: now - 480_000,
          unconfirmedLimit: null,
          escalated: false,
        },
      },
    },
  });
  const response = await server.chat();
  assert.equal(response.status, 200);
  assert.equal(calls.provider.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(server.usageFile, "utf8")).providers, {});
});

test("R16 other failures keep their status; escalated limits fall back to 502 exit_nonzero", async (t) => {
  {
    const { spawnImpl } = scriptedSpawn([codexFails("error: unknown model\n")]);
    const server = await startServer(t, { spawnImpl });
    const response = await server.chat();
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, "exit_nonzero");
    assert.equal(response.headers.get("retry-after"), null);
    assert.equal(fs.existsSync(server.usageFile), false, "unrecognized failures store nothing");
  }
  {
    const { spawnImpl } = scriptedSpawn([codexHangs()]);
    const server = await startServer(t, { spawnImpl, limits: { cliTimeoutMs: 50 } });
    const response = await server.chat();
    assert.equal(response.status, 504);
    assert.equal(response.headers.get("retry-after"), null);
  }
  {
    const hold = deferred();
    const { spawnImpl } = scriptedSpawn([async (ctx) => { await hold.promise; codexAnswer("ok")(ctx); }]);
    const server = await startServer(t, { spawnImpl, limits: { maxQueueLength: 1 } });
    const first = server.chat("a");
    const second = server.chat("b");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await server.chat("c");
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error.code, "queue_full");
    assert.equal(third.headers.get("retry-after"), null);
    hold.release();
    await Promise.all([first, second]);
  }
  {
    const now = Date.now();
    const { spawnImpl, calls } = scriptedSpawn([codexLimit(LIMIT_NO_TIME)]);
    const server = await startServer(t, {
      spawnImpl,
      usageState: {
        version: 1,
        providers: {
          codex: {
            code: "usage_limited",
            patternId: "codex.usage_limit.try_again_at",
            detectedAt: now - 60_000,
            retryAtKnown: false,
            retryAt: null,
            resumeAt: now - 1_000,
            unconfirmedLimit: { since: now - 3_600_000, detections: 6 },
            escalated: false,
          },
        },
      },
    });
    const response = await server.chat();
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, "exit_nonzero");
    assert.equal(response.headers.get("retry-after"), null);
    assert.equal(calls.provider.length, 1);
    const task = server.store.list(MANUAL_SESSION)[0];
    assert.equal(task.error.code, "exit_nonzero");
    const state = JSON.parse(fs.readFileSync(server.usageFile, "utf8")).providers.codex;
    assert.equal(state.escalated, true);
    const followUp = await server.chat();
    assert.equal(followUp.status, 502, "escalated limits never block");
    assert.equal(calls.provider.length, 2);
  }
});
