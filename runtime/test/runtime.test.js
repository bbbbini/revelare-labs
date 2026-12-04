"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { assertOutsideRepo, loadConfig } = require("../config");
const { initPrivate } = require("../init-private");
const { buildPrompt } = require("../prompt");
const { buildCliEnv, codexProgressForEvent, runCli } = require("../providers");
const { createJobQueue } = require("../queue");
const { createRuntimeServer } = require("../server");

const tmpPrivateRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "labs-runtime-test-"));

// Fake child process: records the call and replies via `behavior`.
const fakeSpawn = (behavior, calls = []) => (command, args, options) => {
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
  const call = { command, args, options, input: "" };
  calls.push(call);
  child.stdin.on("data", (chunk) => {
    call.input += chunk.toString();
  });
  child.stdin.on("finish", () => behavior(child, call));
  return child;
};

const reply = (text, delayMs = 0) => (child, call) => {
  setTimeout(() => {
    if (child.killed) return;
    if (call.command === "codex") {
      const file = call.args[call.args.indexOf("--output-last-message") + 1];
      fs.writeFileSync(file, text);
      child.stdout.write("codex progress noise\n");
    } else {
      child.stdout.write(text);
    }
    child.exitCode = 0;
    child.emit("close", 0);
  }, delayMs);
};

const startServer = async (env, spawnImpl) => {
  initPrivate(env);
  const config = loadConfig(env);
  config.port = 0;
  const server = createRuntimeServer(config, {
    spawnImpl,
    env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "should-be-stripped" },
    log: { info() {}, warn() {} },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  config.port = port;
  const base = `http://127.0.0.1:${port}`;
  const request = (pathname, { method = "GET", body, token = config.token, headers = {} } = {}) =>
    fetch(`${base}${pathname}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  return { server, config, request };
};

test("init creates private layout with a 0600 token and default claude config", () => {
  const root = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: root };
  const first = initPrivate(env);
  assert.equal(first.createdToken, true);
  const tokenStat = fs.statSync(first.paths.tokenFile);
  assert.equal(tokenStat.mode & 0o777, 0o600);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.ok(fs.existsSync(path.join(root, "researchers", "researcher-1", "workdir")));
  const token = fs.readFileSync(first.paths.tokenFile, "utf8");
  const second = initPrivate(env);
  assert.equal(second.createdToken, false);
  assert.equal(fs.readFileSync(first.paths.tokenFile, "utf8"), token);
  assert.equal(loadConfig(env).researchers[0].provider, "claude");
});

test("init refuses a private directory inside the repository", () => {
  assert.throws(
    () => initPrivate({ LABS_PRIVATE_DIR: path.join(__dirname, "private-inside-repo") }),
    /outside the repository/,
  );
});

test("private directory check compares path segments, not name prefixes", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  assert.throws(() => assertOutsideRepo(path.join(repoRoot, "..private-probe"), repoRoot), /outside the repository/);
  assert.throws(() => assertOutsideRepo(repoRoot, repoRoot), /outside the repository/);
  assert.doesNotThrow(() => assertOutsideRepo(path.join(path.dirname(repoRoot), "private-sibling"), repoRoot));
  assert.throws(
    () => loadConfig({ LABS_PRIVATE_DIR: path.join(repoRoot, "..private-probe") }),
    /outside the repository/,
  );
});

test("private directory check rejects a symlink that points into the repository", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const linkParent = tmpPrivateRoot();
  const link = path.join(linkParent, "linked-private");
  fs.symlinkSync(path.join(repoRoot, "runtime"), link);
  assert.throws(() => assertOutsideRepo(link, repoRoot), /outside the repository/);
  assert.throws(() => assertOutsideRepo(path.join(link, "not-yet-created"), repoRoot), /outside the repository/);
  assert.throws(() => initPrivate({ LABS_PRIVATE_DIR: path.join(link, "new-root") }), /outside the repository/);
  assert.equal(fs.existsSync(path.join(repoRoot, "runtime", "new-root")), false);
});

test("init refuses a private subdirectory symlinked into the repo before writing anything", () => {
  const fixtureRepo = tmpPrivateRoot();
  fs.mkdirSync(path.join(fixtureRepo, "leak"));
  const privateRoot = path.join(tmpPrivateRoot(), "private");
  fs.mkdirSync(privateRoot);
  fs.symlinkSync(path.join(fixtureRepo, "leak"), path.join(privateRoot, "runtime"));
  const env = { LABS_PRIVATE_DIR: privateRoot };
  assert.throws(() => initPrivate(env, { repoRoot: fixtureRepo }), /outside the repository/);
  assert.deepEqual(fs.readdirSync(path.join(fixtureRepo, "leak")), []);
  assert.deepEqual(fs.readdirSync(privateRoot), ["runtime"]);
  assert.throws(() => loadConfig(env, { repoRoot: fixtureRepo }), /outside the repository/);
});

test("init refuses a token file symlinked into the repo", () => {
  const fixtureRepo = tmpPrivateRoot();
  const privateRoot = path.join(tmpPrivateRoot(), "private");
  fs.mkdirSync(path.join(privateRoot, "runtime"), { recursive: true });
  fs.symlinkSync(path.join(fixtureRepo, "token"), path.join(privateRoot, "runtime", "token"));
  fs.writeFileSync(path.join(fixtureRepo, "token"), "x".repeat(64));
  assert.throws(() => initPrivate({ LABS_PRIVATE_DIR: privateRoot }, { repoRoot: fixtureRepo }), /outside the repository/);
  assert.throws(() => loadConfig({ LABS_PRIVATE_DIR: privateRoot }, { repoRoot: fixtureRepo }), /outside the repository/);
});

test("provider is selectable by config file and env, and validated", () => {
  const root = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: root };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({ researchers: { "researcher-1": { provider: "codex" } } }));
  assert.equal(loadConfig(env).researchers[0].provider, "codex");
  assert.equal(loadConfig({ ...env, LABS_PROVIDER: "claude" }).researchers[0].provider, "claude");
  assert.throws(() => loadConfig({ ...env, LABS_PROVIDER: "openai-api" }), /Unknown provider/);
});

test("a researcher can use an external read-only project without storing it in the public repo", () => {
  const root = tmpPrivateRoot();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-project-test-"));
  const env = { LABS_PRIVATE_DIR: root };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: {
      "researcher-1": {
        provider: "codex",
        name: "핀",
        role: "취약점·실습 연구원",
        workdir: projectRoot,
        project: { id: "fixture", name: "Fixture", mode: "read-only" },
        model: "security-model",
        reasoningEffort: "xhigh",
      },
    },
  }));
  const researcher = loadConfig(env).researchers[0];
  assert.equal(researcher.workdir, projectRoot);
  assert.deepEqual(researcher.project, { id: "fixture", name: "Fixture", mode: "read-only" });
  assert.equal(researcher.model, "security-model");
  assert.equal(researcher.sandbox, "read-only");
  assert.throws(
    () => loadConfig({ ...env, LABS_PROVIDER: "codex" }, { repoRoot: projectRoot }),
    /outside the repository/,
  );
});

test("automatic research configuration is bounded and disabled by default", () => {
  const root = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: root };
  const { paths } = initPrivate(env);
  assert.deepEqual(loadConfig(env).researchers[0].automation, {
    enabled: false,
    intervalMinutes: 60,
    maxRunsPerDay: 24,
    maxConsecutiveFailures: 3,
    runOnStart: false,
    mission: null,
    direction: "mission",
    cvehTimeoutMs: 10_000,
    maxStatusAgeHours: 72,
    cvehPython: null,
    freshnessMode: "declared-72h",
  });
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: {
      "researcher-1": {
        provider: "codex",
        automation: {
          enabled: true,
          intervalMinutes: 10,
          maxRunsPerDay: 12,
          maxConsecutiveFailures: 2,
          runOnStart: true,
          mission: "안전한 다음 작업을 수행하세요.",
        },
      },
    },
  }));
  assert.deepEqual(loadConfig(env).researchers[0].automation, {
    enabled: true,
    intervalMinutes: 10,
    maxRunsPerDay: 12,
    maxConsecutiveFailures: 2,
    runOnStart: true,
    mission: "안전한 다음 작업을 수행하세요.",
    direction: "mission",
    cvehTimeoutMs: 10_000,
    maxStatusAgeHours: 72,
    cvehPython: null,
    freshnessMode: "declared-72h",
  });
});

test("server binds only routes behind the token and serves state/registry", async () => {
  const { server, request } = await startServer({ LABS_PRIVATE_DIR: tmpPrivateRoot() }, fakeSpawn(reply("hi")));
  try {
    assert.equal((await request("/health", { token: "" })).status, 401);
    assert.equal((await request("/health", { token: "x".repeat(64) })).status, 401);
    const health = await request("/health");
    assert.deepEqual(await health.json(), { ok: true, status: "ok" });
    const state = await (await request("/state")).json();
    assert.equal(state.identity.lane, "researcher-1");
    assert.equal(state.identity.name, "핀");
    assert.equal(state.identity.role, "취약점·실습 연구원");
    assert.equal(state.runtime.status, "idle");
    const registry = await (await request("/registry")).json();
    assert.deepEqual(Object.keys(registry.models), ["claude-cli"]);
    assert.equal((await request("/nope")).status, 404);
  } finally {
    server.close();
  }
});

test("server rejects unexpected Host headers", async () => {
  const { server, config } = await startServer({ LABS_PRIVATE_DIR: tmpPrivateRoot() }, fakeSpawn(reply("hi")));
  try {
    const http = require("node:http");
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: config.port, path: "/health", headers: { Host: "evil.example:80", Authorization: `Bearer ${config.token}` } },
        (res) => resolve(res.statusCode),
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 421);
  } finally {
    server.close();
  }
});

test("chat runs claude -p with the prompt on stdin, no API keys, private cwd", async () => {
  const calls = [];
  const { server, config, request } = await startServer(
    { LABS_PRIVATE_DIR: tmpPrivateRoot() },
    fakeSpawn(reply("  안녕하세요  "), calls),
  );
  try {
    const res = await request("/v1/chat/completions", {
      method: "POST",
      body: { messages: [{ role: "user", content: "안녕?" }] },
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.choices[0].message.content, "안녕하세요");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "claude");
    assert.ok(calls[0].args.includes("-p"));
    assert.ok(calls[0].input.includes("안녕?"));
    assert.equal(calls[0].options.cwd, config.researchers[0].workdir);
    assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, undefined);
  } finally {
    server.close();
  }
});

test("chat via codex reads only the final message file", async () => {
  const root = tmpPrivateRoot();
  const calls = [];
  const { server, config, request } = await startServer(
    { LABS_PRIVATE_DIR: root, LABS_PROVIDER: "codex" },
    fakeSpawn(reply("codex answer"), calls),
  );
  try {
    const res = await request("/v1/chat/completions", {
      method: "POST",
      body: { messages: [{ role: "user", content: "hello" }] },
    });
    const payload = await res.json();
    assert.equal(payload.choices[0].message.content, "codex answer");
    assert.equal(payload.model, "codex-cli");
    assert.equal(calls[0].command, "codex");
    assert.deepEqual(calls[0].args.slice(0, 4), ["exec", "--skip-git-repo-check", "--sandbox", "read-only"]);
    assert.ok(calls[0].args.includes("--json"));
    assert.deepEqual(fs.readdirSync(config.researchers[0].workdir), []);
  } finally {
    server.close();
  }
});

test("codex progress streams can exceed the answer limit without being retained", async () => {
  const root = tmpPrivateRoot();
  const calls = [];
  const noisyCodex = (child, call) => {
    const file = call.args[call.args.indexOf("--output-last-message") + 1];
    fs.writeFileSync(file, "final answer");
    for (let index = 0; index < 6; index += 1) {
      child.stdout.write(`${JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", aggregated_output: "x".repeat(70_000) },
      })}\n`);
    }
    child.exitCode = 0;
    child.emit("close", 0);
  };
  const { server, request } = await startServer(
    { LABS_PRIVATE_DIR: root, LABS_PROVIDER: "codex" },
    fakeSpawn(noisyCodex, calls),
  );
  try {
    const response = await request("/v1/chat/completions", {
      method: "POST",
      body: { messages: [{ role: "user", content: "inspect" }] },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, "final answer");
    assert.equal(calls.length, 1);
  } finally {
    server.close();
  }
});

test("state reports working while a chat is running, then idle", async () => {
  const { server, request } = await startServer(
    { LABS_PRIVATE_DIR: tmpPrivateRoot() },
    fakeSpawn(reply("done", 300)),
  );
  try {
    const pending = request("/v1/chat/completions", {
      method: "POST",
      body: { messages: [{ role: "user", content: "work" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const during = await (await request("/state")).json();
    assert.equal(during.runtime.status, "working");
    assert.equal(during.researchers[0].status, "working");
    assert.equal((await pending).status, 200);
    const after = await (await request("/state")).json();
    assert.equal(after.runtime.status, "idle");
  } finally {
    server.close();
  }
});

test("chat rejects bad input and streaming", async () => {
  const { server, config, request } = await startServer({ LABS_PRIVATE_DIR: tmpPrivateRoot() }, fakeSpawn(reply("x")));
  try {
    const noUser = await request("/v1/chat/completions", { method: "POST", body: { messages: [] } });
    assert.equal(noUser.status, 400);
    const stream = await request("/v1/chat/completions", {
      method: "POST",
      body: { stream: true, messages: [{ role: "user", content: "x" }] },
    });
    assert.equal(stream.status, 400);
    for (const raw of ["null", "[]", "5", '"text"']) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
        body: raw,
      });
      assert.equal(res.status, 400, `body ${raw}`);
    }
    const health = await request("/health");
    assert.equal(health.status, 200);
  } finally {
    server.close();
  }
});

test("queue does not start the next CLI run until the timed-out one has exited", async () => {
  const root = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: root };
  const { paths } = initPrivate(env);
  fs.writeFileSync(
    paths.configFile,
    JSON.stringify({ researchers: { "researcher-1": { provider: "claude" } }, limits: { cliTimeoutMs: 100 } }),
  );
  let alive = 0;
  let maxAlive = 0;
  const events = [];
  // First child ignores SIGTERM for 300ms before exiting; the second replies.
  let spawned = 0;
  const spawnImpl = fakeSpawn((child, call) => {
    spawned += 1;
    alive += 1;
    maxAlive = Math.max(maxAlive, alive);
    const index = spawned;
    events.push(`start${index}`);
    child.kill = () => {
      setTimeout(() => {
        alive -= 1;
        events.push(`exit${index}`);
        child.exitCode = 143;
        child.emit("close", 143);
      }, 300);
    };
    if (index === 2) {
      reply("second")(child, call);
      child.on("close", () => {
        alive -= 1;
        events.push(`exit${index}`);
      });
    }
  });
  const { server, request } = await startServer(env, spawnImpl);
  try {
    const body = { messages: [{ role: "user", content: "x" }] };
    const [first, second] = await Promise.all([
      request("/v1/chat/completions", { method: "POST", body }),
      request("/v1/chat/completions", { method: "POST", body }),
    ]);
    assert.equal(first.status, 504);
    assert.equal(second.status, 200);
    assert.equal(maxAlive, 1);
    assert.deepEqual(events.slice(0, 3), ["start1", "exit1", "start2"]);
  } finally {
    server.close();
  }
});

test("runCli enforces timeout and output limit", async () => {
  const hang = fakeSpawn(() => {});
  await assert.rejects(
    runCli({ command: "claude", args: [], input: "x", cwd: os.tmpdir(), env: {}, timeoutMs: 50, maxOutputBytes: 10, spawnImpl: hang }),
    (error) => error.code === "timeout",
  );
  const flood = fakeSpawn((child) => child.stdout.write("y".repeat(100)));
  await assert.rejects(
    runCli({ command: "claude", args: [], input: "x", cwd: os.tmpdir(), env: {}, timeoutMs: 1000, maxOutputBytes: 10, spawnImpl: flood }),
    (error) => error.code === "output_too_large",
  );
});

// A child that keeps running for `exitDelayMs` after it is signalled.
const slowExitSpawn = (onStart, exitDelayMs, state) =>
  fakeSpawn((child) => {
    state.alive += 1;
    child.kill = () => {
      if (child.signalled) return;
      child.signalled = true;
      setTimeout(() => {
        state.alive -= 1;
        child.exitCode = 143;
        child.emit("close", 143);
      }, exitDelayMs);
    };
    onStart(child);
  });

for (const scenario of ["timeout", "aborted", "output_too_large"]) {
  test(`runCli settles ${scenario} only after the child has exited`, async () => {
    const state = { alive: 0 };
    const controller = new AbortController();
    const spawnImpl = slowExitSpawn(
      (child) => {
        if (scenario === "output_too_large") child.stdout.write("z".repeat(50));
        if (scenario === "aborted") setTimeout(() => controller.abort(), 10);
      },
      150,
      state,
    );
    const started = Date.now();
    await assert.rejects(
      runCli({
        command: "claude",
        args: [],
        input: "x",
        cwd: os.tmpdir(),
        env: {},
        timeoutMs: scenario === "timeout" ? 20 : 5_000,
        maxOutputBytes: 10,
        signal: controller.signal,
        spawnImpl,
      }),
      (error) => error.code === scenario,
    );
    assert.equal(state.alive, 0, "child must be gone when the promise settles");
    assert.ok(Date.now() - started >= 140);
  });
}

test("runCli rejects an already-cancelled request without spawning", async () => {
  const controller = new AbortController();
  controller.abort();
  const calls = [];
  const spawnImpl = fakeSpawn(reply("never"), calls);
  await assert.rejects(
    runCli({ command: "claude", args: [], input: "x", cwd: os.tmpdir(), env: {}, timeoutMs: 1_000, maxOutputBytes: 10, signal: controller.signal, spawnImpl }),
    (error) => error.code === "aborted",
  );
  assert.equal(calls.length, 0);
});

test("a cancelled queued request frees the queue for the next one", async () => {
  const calls = [];
  const { server, config, request } = await startServer(
    { LABS_PRIVATE_DIR: tmpPrivateRoot() },
    fakeSpawn(reply("ok", 200), calls),
  );
  try {
    const body = JSON.stringify({ messages: [{ role: "user", content: "x" }] });
    const headers = { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" };
    const url = `http://127.0.0.1:${config.port}/v1/chat/completions`;
    const first = fetch(url, { method: "POST", headers, body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cancelled = new AbortController();
    const second = fetch(url, { method: "POST", headers, body, signal: cancelled.signal }).catch(() => "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 50));
    cancelled.abort();
    assert.equal((await first).status, 200);
    assert.equal(await second, "cancelled");
    const third = await request("/v1/chat/completions", { method: "POST", body: { messages: [{ role: "user", content: "y" }] } });
    assert.equal(third.status, 200);
    assert.equal(calls.length, 2, "the cancelled request never started a CLI");
    assert.equal((await (await request("/state")).json()).queue.running, 0);
  } finally {
    server.close();
  }
});

test("state stays working until a timed-out child has exited", async () => {
  const root = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: root };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({ limits: { cliTimeoutMs: 30 } }));
  const state = { alive: 0 };
  const { server, request } = await startServer(env, slowExitSpawn(() => {}, 400, state));
  try {
    const pending = request("/v1/chat/completions", { method: "POST", body: { messages: [{ role: "user", content: "x" }] } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(state.alive, 1);
    assert.equal((await (await request("/state")).json()).runtime.status, "working");
    assert.equal((await pending).status, 504);
    assert.equal(state.alive, 0);
    assert.equal((await (await request("/state")).json()).runtime.status, "idle");
  } finally {
    server.close();
  }
});

test("queue runs one job at a time and rejects when full", async () => {
  const queue = createJobQueue({ maxConcurrency: 1, maxQueueLength: 1 });
  let concurrent = 0;
  let maxSeen = 0;
  const job = () =>
    queue.enqueue(async () => {
      concurrent += 1;
      maxSeen = Math.max(maxSeen, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 30));
      concurrent -= 1;
    });
  const first = job();
  const second = job();
  await assert.rejects(job(), (error) => error.code === "queue_full");
  await Promise.all([first, second]);
  assert.equal(maxSeen, 1);
});

test("buildCliEnv strips API keys and keeps the rest", () => {
  const env = buildCliEnv({ PATH: "/bin", OPENAI_API_KEY: "a", ANTHROPIC_API_KEY: "b", HOME: "/h" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});

test("codex progress events become safe researcher activity labels", () => {
  assert.deepEqual(
    codexProgressForEvent({ type: "item.started", item: { type: "command_execution", command: "private command" } }),
    { stage: "checking", label: "CVEH 자료와 검증 명령을 확인하고 있습니다." },
  );
  assert.deepEqual(
    codexProgressForEvent({ type: "item.completed", item: { type: "reasoning", text: "private reasoning" } }),
    { stage: "analyzing", label: "근거와 가설을 검토하고 있습니다." },
  );
  assert.equal(codexProgressForEvent({ type: "unknown", secret: "not exposed" }), null);
});

test("buildPrompt keeps the latest user message within the budget", () => {
  const researcher = { id: "researcher-1", name: "Researcher 1" };
  const messages = [
    { role: "user", content: "old ".repeat(500) },
    { role: "assistant", content: "reply" },
    { role: "user", content: "latest question" },
  ];
  const prompt = buildPrompt({ messages, researcher, maxChars: 600 });
  assert.ok(prompt.includes("latest question"));
  assert.ok(prompt.length <= 600);
  assert.ok(!prompt.includes("old old old old old old"));
  assert.throws(() => buildPrompt({ messages: [{ role: "assistant", content: "x" }], researcher, maxChars: 600 }));
});

test("buildPrompt identifies the assigned project and preserves its read-only boundary", () => {
  const prompt = buildPrompt({
    messages: [{ role: "user", content: "현재 상태를 확인해 줘" }],
    researcher: {
      id: "researcher-1",
      name: "핀",
      role: "취약점·실습 연구원",
      project: { id: "cveh", name: "CVEH", mode: "read-only" },
    },
    maxChars: 2_000,
  });
  assert.match(prompt, /assigned project is CVEH/);
  assert.match(prompt, /read-only/);
  assert.match(prompt, /AGENTS\.md/);
});

// ── CVEH direction preflight and in-process automation (R1–R11) ──────────────

const { createResearchTaskStore } = require("../tasks");

const AUTOMATION_SESSION = "agent:researcher-1:main";
const SECRET_NEXT =
  "Continue active hunt: owner/repo — FINN_SECRET_MARKER bind GHSA-abcd-1234-wxyz identities, then two clean reproductions";

const cvehWorkdir = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cveh-runtime-"));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "scripts", "cveh"), "# fake\n");
  fs.writeFileSync(path.join(root, "data", "project-status.json"), "{}");
  return root;
};

const freshStatus = (updatedAt = new Date(Date.now() - 3_600_000).toISOString()) =>
  `# CVEH project status\n\nGenerated from \`data/project-status.json\` at \`${updatedAt}\`.\n\n| GHSA-aaaa-bbbb-cccc |\n`;

// Routes CVEH commands to a scripted fake and everything else (the provider)
// to the existing fakeSpawn. Provider children are kept for kill assertions.
const routedSpawn = ({ status = { stdout: freshStatus() }, next = { stdout: `${SECRET_NEXT}\n` }, provider }) => {
  const calls = { cveh: [], provider: [], children: [] };
  const providerSpawn = fakeSpawn(provider, calls.provider);
  const spawnImpl = (command, args, options) => {
    if (args[2] === "scripts/cveh") {
      const behavior = args[3] === "status" ? status : next;
      calls.cveh.push(args[3]);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => setImmediate(() => child.emit("close", 143));
      setImmediate(() => {
        if (behavior.stdout) child.stdout.write(behavior.stdout);
        setImmediate(() => child.emit("close", behavior.code ?? 0));
      });
      return child;
    }
    const child = providerSpawn(command, args, options);
    calls.children.push(child);
    return child;
  };
  return { spawnImpl, calls };
};

const startCvehServer = async ({ researcher = {}, limits, spawnImpl, automationDeadlineMs, log = { info() {}, warn() {} }, privateRoot, createServer = createRuntimeServer }) => {
  const env = { LABS_PRIVATE_DIR: privateRoot ?? tmpPrivateRoot() };
  const { paths } = initPrivate(env);
  const workdir = researcher.workdir ?? cvehWorkdir();
  fs.writeFileSync(paths.configFile, JSON.stringify({
    ...(limits ? { limits } : {}),
    researchers: {
      "researcher-1": {
        provider: "codex",
        workdir,
        project: { id: "cveh", name: "CVEH", mode: "read-only" },
        ...researcher,
        automation: { enabled: false, direction: "cveh-cli", ...(researcher.automation ?? {}) },
      },
    },
  }));
  const config = loadConfig(env);
  const server = createServer(config, {
    spawnImpl,
    env: { PATH: "/usr/bin" },
    log,
    automationDeadlineMs,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = server.address().port;
  const base = `http://127.0.0.1:${config.port}`;
  const request = (pathname, { method = "GET", body } = {}) =>
    fetch(`${base}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${config.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
  const runNow = async () => {
    const response = await request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
    assert.equal(response.status, 202);
  };
  return { server, config, request, store, runNow, workdir };
};

const waitFor = async (check, timeoutMs = 3_000) => {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const settledAutomationTask = (store) =>
  store.list(AUTOMATION_SESSION).find((task) => task.source === "automation" && task.status !== "running");

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()));

test("R1 cveh-cli automation fails closed without invoking the provider when status fails", async () => {
  const { spawnImpl, calls } = routedSpawn({ status: { code: 1 }, provider: reply("never") });
  const { server, store, runNow } = await startCvehServer({ spawnImpl });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "error");
    assert.equal(task.error.code, "cveh_status_failed");
    assert.equal(task.direction.providerInvoked, false);
    assert.equal(task.version, 5);
    assert.deepEqual(calls.cveh, ["status"]);
    assert.equal(calls.provider.length, 0);
    assert.match(task.request, /provider 미호출/);
  } finally {
    await closeServer(server);
  }
});

test("R2 cveh-cli automation refuses a workspace-write sandbox even when the project is read-only", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("never") });
  const { server, store, runNow } = await startCvehServer({ spawnImpl, researcher: { sandbox: "workspace-write" } });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.error.code, "cveh_sandbox_not_read_only");
    assert.equal(task.direction.providerInvoked, false);
    assert.deepEqual(calls.cveh, []);
    assert.equal(calls.provider.length, 0);
  } finally {
    await closeServer(server);
  }
});

test("R3 default mission automation keeps its request and skips the CVEH preflight", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("작업명: 확인\n핵심 결론: 없음\n다음 작업: 대기") });
  const { server, store, runNow } = await startCvehServer({ spawnImpl, researcher: { automation: { direction: "mission" } } });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    assert.equal(task.direction, null);
    assert.match(task.request, /^\[자동 연구\] CVEH의 최신 상태/);
    assert.deepEqual(calls.cveh, []);
    assert.equal(calls.provider.length, 1);
  } finally {
    await closeServer(server);
  }
});

test("R4 automatic research runs in-process without an HTTP self-request", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("작업명: 정적 준비\n핵심 결론: 준비\n다음 작업: 승인 요청") });
  const { server, store, runNow } = await startCvehServer({ spawnImpl });
  const originalFetch = globalThis.fetch;
  let selfRequests = 0;
  globalThis.fetch = (url, options) => {
    if (String(url).includes("/v1/chat/completions")) {
      selfRequests += 1;
      return Promise.reject(new Error("HTTP self-request is not allowed"));
    }
    return originalFetch(url, options);
  };
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    assert.equal(task.direction.providerInvoked, true);
    assert.equal(selfRequests, 0);
    assert.equal(calls.provider.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await closeServer(server);
  }
});

test("R5 a deadline while queued ends the caller at once and the late queue entry never reaches the provider", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const { spawnImpl, calls } = routedSpawn({ provider: reply("manual done", 600) });
  const { server, store, request, runNow } = await startCvehServer({ spawnImpl, automationDeadlineMs: 150 });
  try {
    const manual = request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: "agent:researcher-1:manual", messages: [{ role: "user", content: "slow" }] },
    });
    await waitFor(() => calls.provider.length === 1);
    const startedAt = Date.now();
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.ok(Date.now() - startedAt < 500, "caller ended before the queue drained");
    assert.equal(task.error.code, "automation_deadline_exceeded");
    assert.equal(task.direction.providerInvoked, false);
    assert.equal((await manual).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls.provider.length, 1, "the abandoned entry did not spawn a provider");
    assert.equal(store.read(task.id).direction.providerInvoked, false);
    assert.equal(store.read(task.id).error.code, "automation_deadline_exceeded");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await closeServer(server);
  }
});

test("R6 a deadline while the provider runs stops it and is recorded after providerInvoked", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("too late", 2_000) });
  const { server, store, runNow } = await startCvehServer({ spawnImpl, automationDeadlineMs: 200 });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.error.code, "automation_deadline_exceeded");
    assert.equal(task.direction.providerInvoked, true);
    assert.equal(typeof task.direction.providerInvokedAt, "number");
    assert.equal(calls.children[0].killed, true);
  } finally {
    await closeServer(server);
  }
});

test("R7 closing the server cancels running and queued work as runtime_shutdown", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("never", 5_000) });
  const { server, store, request, runNow } = await startCvehServer({ spawnImpl });
  const manual = request("/v1/chat/completions", {
    method: "POST",
    body: { session_id: "agent:researcher-1:manual", messages: [{ role: "user", content: "slow" }] },
  });
  await waitFor(() => calls.provider.length === 1);
  await runNow();
  await waitFor(() => store.list(AUTOMATION_SESSION).some((task) => task.source === "automation"));
  const closedAt = Date.now();
  await closeServer(server);
  assert.ok(Date.now() - closedAt < 3_500, "close callback is bounded");
  assert.equal((await manual).status, 503);
  assert.equal(calls.children[0].killed, true);
  assert.equal(calls.provider.length, 1);
  const automationTask = await waitFor(() => settledAutomationTask(store));
  assert.equal(automationTask.error.code, "runtime_shutdown");
  assert.equal(automationTask.direction.providerInvoked, false);
  const manualTask = store.list("agent:researcher-1:manual")[0];
  assert.equal(manualTask.error.code, "runtime_shutdown");
});

test("R8 the provider's own timeout stays timeout under the automation deadline", async () => {
  const { spawnImpl } = routedSpawn({ provider: () => {} });
  const { server, store, runNow } = await startCvehServer({ spawnImpl, limits: { cliTimeoutMs: 100 } });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.error.code, "timeout");
    assert.equal(task.direction.providerInvoked, true);
  } finally {
    await closeServer(server);
  }
});

test("R8b a disconnected manual request is recorded as aborted", async () => {
  const { spawnImpl } = routedSpawn({ provider: reply("late", 1_000) });
  const { server, store, config } = await startCvehServer({ spawnImpl });
  try {
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "agent:researcher-1:cancel", messages: [{ role: "user", content: "x" }] }),
      signal: controller.signal,
    }).catch(() => "cancelled");
    await waitFor(() => store.list("agent:researcher-1:cancel").length === 1);
    controller.abort();
    assert.equal(await pending, "cancelled");
    const task = await waitFor(() => store.list("agent:researcher-1:cancel").find((entry) => entry.status !== "running"));
    assert.equal(task.error.code, "aborted");
    assert.equal(task.direction, null);
  } finally {
    await closeServer(server);
  }
});

test("R9 manual HTTP validation, response shape and stored request are unchanged", async () => {
  const { spawnImpl } = routedSpawn({ provider: reply("manual answer") });
  const { server, store, request } = await startCvehServer({ spawnImpl });
  try {
    assert.equal((await request("/v1/chat/completions", { method: "POST", body: "[1]" })).status, 400);
    const unsupported = await request("/v1/chat/completions", { method: "POST", body: { stream: true, messages: [] } });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).error.code, "unsupported");
    assert.equal((await request("/v1/chat/completions", { method: "POST", body: { messages: [{ role: "assistant", content: "x" }] } })).status, 400);
    // Oversized bodies are rejected before the job runs (413, or the socket is
    // destroyed mid-upload, which the client sees as a failed fetch).
    const tooLarge = await request("/v1/chat/completions", {
      method: "POST",
      body: { messages: [{ role: "user", content: "x".repeat(300 * 1024) }] },
    }).catch(() => null);
    assert.ok(tooLarge === null || tooLarge.status === 413);
    const sessionId = "agent:researcher-1:manual";
    const response = await request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: sessionId, messages: [{ role: "user", content: "manual question" }] },
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(Object.keys(payload).sort(), [
      "choices",
      "created",
      "history_saved",
      "id",
      "model",
      "object",
      "task",
      "task_history_saved",
    ]);
    assert.equal(payload.history_saved, true);
    assert.equal(payload.task_history_saved, true);
    assert.equal(payload.choices[0].message.content, "manual answer");
    assert.equal(payload.task.request, "manual question");
    assert.equal(payload.task.direction, null);
    const history = await (await request(`/v1/sessions/history?session_id=${encodeURIComponent(sessionId)}`)).json();
    assert.deepEqual(history.messages.map((message) => [message.role, message.content]), [
      ["user", "manual question"],
      ["assistant", "manual answer"],
    ]);
    assert.equal(store.list(sessionId)[0].request, "manual question");
  } finally {
    await closeServer(server);
  }
});

test("R10 automatic CVEH runs send next only to the provider and store a safe summary", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("작업명: 정적 준비\n핵심 결론: 준비\n다음 작업: 사람 승인") });
  const { server, store, config, runNow } = await startCvehServer({ spawnImpl });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    assert.match(calls.provider[0].input, /FINN_SECRET_MARKER/);
    assert.match(calls.provider[0].input, /<<<CVEH_NEXT_UNTRUSTED>>>/);
    assert.ok(!calls.provider[0].input.includes("GHSA-aaaa"), "status output is not sent");
    assert.match(task.request, /^\[자동 연구\] CVEH 방향 · kind=active · repository=owner\/repo · static_prep_only · 사람 승인 필요/);
    assert.equal(task.direction.collaboration, "single_model");
    assert.equal(task.direction.providerInvoked, true);
    const stored = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else stored.push([full, fs.readFileSync(full, "utf8")]);
      }
    };
    walk(config.paths.privateRoot);
    assert.ok(stored.some(([file]) => file.endsWith(".md")), "artifact written");
    for (const [file, content] of stored) {
      assert.ok(!content.includes("FINN_SECRET_MARKER"), `next text stored in ${path.basename(file)}`);
      assert.ok(!/GHSA-/.test(content), `report ID stored in ${path.basename(file)}`);
    }
  } finally {
    await closeServer(server);
  }
});

test("R11 version 4 task files are read without being rewritten and markProviderStarted is guarded", async () => {
  const env = { LABS_PRIVATE_DIR: tmpPrivateRoot() };
  const { paths } = initPrivate(env);
  const store = createResearchTaskStore({ paths, researcherId: "researcher-1" });
  fs.mkdirSync(store.tasksDir, { recursive: true });
  const legacyId = "task-00000000-0000-4000-8000-000000000001";
  const legacyFile = path.join(store.tasksDir, `${legacyId}.json`);
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 4,
    id: legacyId,
    sessionId: AUTOMATION_SESSION,
    researcherId: "researcher-1",
    request: "legacy",
    result: "done",
    status: "completed",
    source: "automation",
    createdAt: 1,
    updatedAt: 1,
  }));
  const before = { hash: fs.readFileSync(legacyFile, "utf8"), mtime: fs.statSync(legacyFile).mtimeMs };
  const manual = store.create({ sessionId: AUTOMATION_SESSION, request: "manual", provider: "codex", model: "m" });
  assert.equal(store.markProviderStarted(manual.id), null, "no direction record");
  const directed = store.create({
    sessionId: AUTOMATION_SESSION,
    request: "auto",
    provider: "codex",
    model: "m",
    source: "automation",
    direction: { nextKind: "active", providerInvoked: true, raw: "FINN_SECRET_MARKER", dynamicMarkers: ["redis", "Bad Marker"] },
  });
  assert.equal(directed.direction.providerInvoked, false, "creation always starts false");
  assert.equal(directed.direction.raw, undefined);
  assert.deepEqual(directed.direction.dynamicMarkers, ["redis"]);
  store.fail(directed.id, { code: "automation_deadline_exceeded", message: "x" });
  assert.equal(store.markProviderStarted(directed.id), null, "not running");
  const listed = store.list(AUTOMATION_SESSION);
  assert.deepEqual(listed.map((task) => task.version).sort(), [4, 5, 5]);
  assert.equal(store.recoverInterrupted(), 1, "only the running v5 task is recovered");
  assert.equal(fs.readFileSync(legacyFile, "utf8"), before.hash);
  assert.equal(fs.statSync(legacyFile).mtimeMs, before.mtime);
});

// ── E1: automatic result redaction and private provider temp files ──────────

const E1_NEXT =
  "Continue active hunt: owner/repo — Monitor verified GHSA-e1aa-e1bb-e1cc privately. For AP-HYP-003, bind immutable offline dependency, cache, Redis and image identities; then complete two clean reproductions.";
const E1_COORDINATION = { finding_id: "CVEH-e1-runtime-finding", vendor_report_id: "VENDOR#E1-RUNTIME-4471" };
const E1_LEAK_REPLY = [
  "작업명: 획득 준비",
  "핵심 결론: GHSA-e1dd-e1ee-e1ff 와 th_01M6B0Y0RH4HAYY239EGB6A2WW 확인",
  "다음 작업: CVEH-e1-runtime-finding 정리",
  "링크 https://github.com/owner/repo/security/advisories/GHSA-e1gg-e1hh-e1jj 와 hackerone.com/reports/998877",
  "제보 VENDOR#E1-RUNTIME-4471 상태",
  "인용: bind immutable offline dependency, cache, Redis and image identities",
  "공개 CVE-2024-12345 와 AP-HYP-003 은 유지",
].join("\n");
const E1_MARKERS = [
  "GHSA-",
  "th_01M6B0Y0RH4HAYY239EGB6A2WW",
  "CVEH-e1-runtime-finding",
  "security/advisories",
  "hackerone.com/reports",
  "VENDOR#E1-RUNTIME-4471",
  "bind immutable offline dependency",
];

const e1Workdir = () => {
  const workdir = cvehWorkdir();
  fs.writeFileSync(path.join(workdir, "data", "project-status.json"), JSON.stringify({ coordination: [E1_COORDINATION] }));
  return workdir;
};

const readTree = (root) => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else files.push([full, fs.readFileSync(full, "utf8")]);
    }
  };
  walk(root);
  return files;
};

const sha256Hex = (value) => require("node:crypto").createHash("sha256").update(value).digest("hex");

// Provider fake that also records where Codex was told to write its result.
const recordingReply = (text, workdirRef, observed) => (child, call) => {
  setTimeout(() => {
    const file = call.args[call.args.indexOf("--output-last-message") + 1];
    observed.file = file;
    observed.dirMode = fs.statSync(path.dirname(file)).mode & 0o777;
    observed.fileMode = fs.statSync(file).mode & 0o777;
    observed.workdirDuringRun = fs.readdirSync(workdirRef.dir);
    fs.writeFileSync(file, text);
    child.exitCode = 0;
    child.emit("close", 0);
  }, 0);
};

test("E1-T1/T3/T8 automatic CVEH results are masked everywhere and coordination IDs are never stored", async () => {
  const lines = [];
  const log = { info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) };
  const workdir = e1Workdir();
  const { spawnImpl, calls } = routedSpawn({ next: { stdout: `${E1_NEXT}\n` }, provider: reply(E1_LEAK_REPLY) });
  const { server, store, config, runNow } = await startCvehServer({ spawnImpl, log, researcher: { workdir } });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    assert.match(calls.provider[0].input, /bind immutable offline dependency/, "the provider still receives next");
    assert.deepEqual(task.redaction, {
      schema: 1,
      applied: true,
      counts: { next_quote: 1, advisory_url: 2, coordination_exact: 2, ghsa: 1, report_ulid: 1, finding_id: 0 },
    });
    assert.match(task.result, /CVE-2024-12345/);
    assert.match(task.result, /AP-HYP-003/);
    for (const field of [task.display.title, task.display.summary, task.display.nextAction]) {
      for (const marker of E1_MARKERS) assert.ok(!String(field).includes(marker), `display leaked ${marker}`);
    }
    assert.deepEqual(Object.keys(task.direction).sort(), [
      "collaboration", "dynamicMarkers", "executionMode", "externalActionBlocked", "humanApprovalRequired",
      "nextKind", "nextRepository", "nextSha256", "nextTruncated", "providerInvoked", "providerInvokedAt",
      "schema", "seats", "source", "statusAgeHours", "statusFileSha256", "statusUpdatedAt",
    ]);
    const forbidden = [
      ...E1_MARKERS,
      sha256Hex(E1_COORDINATION.finding_id),
      sha256Hex(E1_COORDINATION.vendor_report_id),
      sha256Hex(JSON.stringify([E1_COORDINATION.finding_id, E1_COORDINATION.vendor_report_id])),
    ];
    const files = readTree(config.paths.privateRoot);
    assert.ok(files.some(([file]) => file.endsWith(".md")), "artifact written");
    assert.ok(files.some(([file]) => file.includes(`${path.sep}sessions${path.sep}`)), "transcript written");
    for (const [file, content] of files) {
      for (const marker of forbidden) assert.ok(!content.includes(marker), `${marker} stored in ${path.basename(file)}`);
    }
    for (const line of lines) {
      for (const marker of forbidden) assert.ok(!line.includes(marker), `${marker} logged`);
    }
  } finally {
    await closeServer(server);
  }
});

test("E1-T5 manual replies stay unmasked while mission automation results are masked", async () => {
  const leak = "결과 GHSA-e1kk-e1mm-e1nn 확인";
  const { spawnImpl } = routedSpawn({ provider: reply(leak) });
  const { server, store, request, runNow } = await startCvehServer({ spawnImpl, researcher: { automation: { direction: "mission" } } });
  try {
    const sessionId = "agent:researcher-1:manual";
    const response = await request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: sessionId, messages: [{ role: "user", content: "manual" }] },
    });
    const payload = await response.json();
    assert.equal(payload.choices[0].message.content, leak);
    assert.equal(payload.task.result, leak);
    assert.equal(payload.task.redaction, undefined);
    const history = await (await request(`/v1/sessions/history?session_id=${encodeURIComponent(sessionId)}`)).json();
    assert.equal(history.messages.at(-1).content, leak);

    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    assert.equal(task.direction, null);
    assert.ok(!task.result.includes("GHSA-"));
    assert.equal(task.redaction.counts.ghsa, 1);
  } finally {
    await closeServer(server);
  }
});

test("E1-T6 the Codex result file is created in a private 0700 temp dir, never in the project workdir", async () => {
  const workdir = e1Workdir();
  const workdirRef = { dir: workdir };
  const before = fs.readdirSync(workdir).sort();
  const observed = {};
  const { spawnImpl } = routedSpawn({ provider: recordingReply("작업명: 준비\n핵심 결론: 없음\n다음 작업: 대기", workdirRef, observed) });
  const { server, store, config, runNow } = await startCvehServer({ spawnImpl, researcher: { workdir } });
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "completed");
    const tempBase = path.join(config.paths.runtimeDir, "provider-tmp");
    assert.ok(observed.file.startsWith(`${tempBase}${path.sep}codex-run-`), "result file is under the private temp base");
    assert.ok(!observed.file.startsWith(workdir));
    assert.equal(observed.dirMode, 0o700);
    assert.equal(observed.fileMode, 0o600);
    assert.deepEqual(observed.workdirDuringRun.sort(), before, "no file appeared in the workdir during the run");
    assert.deepEqual(fs.readdirSync(workdir).sort(), before);
    assert.deepEqual(fs.readdirSync(tempBase), [], "the run directory is removed after success");
  } finally {
    await closeServer(server);
  }
});

test("E1-T6b the private temp run directory is removed after a provider error and after cancellation", async () => {
  const workdir = e1Workdir();
  const failing = (child) => setTimeout(() => {
    child.exitCode = 1;
    child.emit("close", 1);
  }, 0);
  const { spawnImpl } = routedSpawn({ provider: failing });
  const { server, store, config, runNow } = await startCvehServer({ spawnImpl, researcher: { workdir } });
  const tempBase = path.join(config.paths.runtimeDir, "provider-tmp");
  try {
    await runNow();
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.status, "error");
    assert.deepEqual(fs.readdirSync(tempBase), []);
  } finally {
    await closeServer(server);
  }
  const hang = routedSpawn({ provider: () => {} });
  const second = await startCvehServer({ spawnImpl: hang.spawnImpl, researcher: { workdir }, automationDeadlineMs: 150 });
  try {
    await second.runNow();
    const task = await waitFor(() => settledAutomationTask(second.store));
    assert.equal(task.error.code, "automation_deadline_exceeded");
    await waitFor(() => fs.readdirSync(path.join(second.config.paths.runtimeDir, "provider-tmp")).length === 0);
  } finally {
    await closeServer(second.server);
  }
  assert.ok(!fs.readdirSync(workdir).some((name) => name.startsWith(".codex-last")));
});

test("E1-T7 run directories left by a forced exit are removed at startup and never touch the workdir", async () => {
  const workdir = e1Workdir();
  const env = { LABS_PRIVATE_DIR: tmpPrivateRoot() };
  const { paths } = initPrivate(env);
  const tempBase = path.join(paths.runtimeDir, "provider-tmp");
  const stale = path.join(tempBase, "codex-run-forced");
  fs.mkdirSync(stale, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stale, ".codex-last-forced.txt"), "raw GHSA-e1pp-e1qq-e1rr result", { mode: 0o600 });
  fs.writeFileSync(path.join(tempBase, "unrelated.txt"), "kept");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "e1-outside-"));
  fs.symlinkSync(outside, path.join(tempBase, "codex-run-symlink"));
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: { "researcher-1": { provider: "codex", workdir, project: { id: "cveh", name: "CVEH", mode: "read-only" } } },
  }));
  const config = loadConfig(env);
  const server = createRuntimeServer(config, { spawnImpl: routedSpawn({ provider: reply("x") }).spawnImpl, log: { info() {}, warn() {} } });
  try {
    assert.ok(!fs.existsSync(stale), "stale run directory removed");
    assert.ok(fs.existsSync(path.join(tempBase, "unrelated.txt")), "only prefixed run directories are removed");
    assert.ok(fs.existsSync(outside), "symlinked targets are never followed");
    const leftovers = readTree(paths.privateRoot).filter(([, content]) => content.includes("GHSA-e1pp"));
    assert.deepEqual(leftovers, []);
    assert.ok(!fs.readdirSync(workdir).some((name) => name.startsWith(".codex-last")));
  } finally {
    server.close();
  }
});

// ── E1 fix: the provider temp base itself must be a real private directory ──

const { cleanupStaleProviderRuns } = require("../providers");

const symlinkedTempBase = () => {
  const env = { LABS_PRIVATE_DIR: tmpPrivateRoot() };
  const { paths } = initPrivate(env);
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), "e1-victim-"));
  const victimRun = path.join(victim, "codex-run-victim");
  fs.mkdirSync(victimRun);
  const victimFile = path.join(victimRun, ".codex-last-victim.txt");
  fs.writeFileSync(victimFile, "victim raw GHSA-e1vv-e1ww-e1xx");
  const tempBase = path.join(paths.runtimeDir, "provider-tmp");
  fs.mkdirSync(paths.runtimeDir, { recursive: true });
  fs.symlinkSync(victim, tempBase);
  return { env, paths, victim, victimRun, victimFile, tempBase };
};

test("E1-T7b cleanup refuses a symlinked temp base and never deletes the link target's runs", () => {
  const { victim, victimRun, victimFile, tempBase } = symlinkedTempBase();
  assert.throws(() => cleanupStaleProviderRuns(tempBase), (error) => error.code === "provider_temp_unsafe");
  assert.ok(fs.existsSync(victimRun), "victim run directory kept");
  assert.equal(fs.readFileSync(victimFile, "utf8"), "victim raw GHSA-e1vv-e1ww-e1xx");
  assert.deepEqual(fs.readdirSync(victim), ["codex-run-victim"]);
  assert.ok(fs.lstatSync(tempBase).isSymbolicLink(), "the symlink itself is left untouched");
});

test("E1-T7c the runtime starts with a symlinked temp base, logs only the code and fails provider runs closed", async () => {
  const { env, paths, victim, victimRun, victimFile } = symlinkedTempBase();
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: { "researcher-1": { provider: "codex", workdir: e1Workdir(), project: { id: "cveh", name: "CVEH", mode: "read-only" } } },
  }));
  const lines = [];
  const config = loadConfig(env);
  const { spawnImpl, calls } = routedSpawn({ provider: reply("should not run") });
  const server = createRuntimeServer(config, {
    spawnImpl,
    env: { PATH: "/usr/bin" },
    log: { info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = server.address().port;
  try {
    assert.ok(lines.some((line) => line.includes("provider temp cleanup failed code=provider_temp_unsafe")));
    assert.ok(!lines.some((line) => line.includes(victim)), "paths are not logged");
    const response = await fetch(`http://127.0.0.1:${config.port}/v1/research/automation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run-now" }),
    });
    assert.equal(response.status, 202);
    const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
    const task = await waitFor(() => settledAutomationTask(store));
    assert.equal(task.error.code, "provider_temp_unsafe");
    assert.equal(calls.provider.length, 0, "codex was never spawned");
    assert.deepEqual(fs.readdirSync(victim), ["codex-run-victim"], "nothing created or removed in the target");
    assert.ok(fs.existsSync(victimFile));
    assert.ok(fs.existsSync(victimRun));
  } finally {
    await closeServer(server);
  }
});

test("E1-T7d a non-directory temp base is refused and an existing base is forced to 0700", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "e1-base-"));
  const fileBase = path.join(root, "provider-tmp-file");
  fs.writeFileSync(fileBase, "not a directory");
  assert.throws(() => cleanupStaleProviderRuns(fileBase), (error) => error.code === "provider_temp_unsafe");
  assert.equal(fs.readFileSync(fileBase, "utf8"), "not a directory");

  const dirBase = path.join(root, "provider-tmp");
  fs.mkdirSync(dirBase, { mode: 0o755 });
  fs.chmodSync(dirBase, 0o755);
  fs.mkdirSync(path.join(dirBase, "codex-run-stale"));
  assert.equal(cleanupStaleProviderRuns(dirBase), 1);
  assert.equal(fs.statSync(dirBase).mode & 0o777, 0o700);
  assert.equal(cleanupStaleProviderRuns(path.join(root, "missing-base")), 0);
  assert.equal(fs.statSync(path.join(root, "missing-base")).mode & 0o777, 0o700);
});

// ── G1-A2: authority scan, dedupe skip, blocked, override and charge order ──

const g1Crypto = require("node:crypto");
const g1Sha = (value) => g1Crypto.createHash("sha256").update(value).digest("hex");
const G1_NEXT_SHA = g1Sha(SECRET_NEXT);
const G1_OTHER_NEXT = "Continue active hunt: owner/repo — Review the session handler source";
const G1_EMPTY_STATUS_SHA = g1Sha("{}");

const g1Snapshot = async (request) => (await (await request("/v1/research/automation")).json()).automation;

const g1AwaitRun = async (request, previousCompletedAt) => {
  const started = Date.now();
  for (;;) {
    const snapshot = await g1Snapshot(request);
    if (snapshot.status !== "running" && snapshot.lastCompletedAt !== previousCompletedAt) return snapshot;
    if (Date.now() - started > 5_000) throw new Error("automation did not settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const g1RunNow = async (request, body = { action: "run-now" }) => {
  const before = await g1Snapshot(request);
  const response = await request("/v1/research/automation", { method: "POST", body });
  if (response.status !== 202) return { response, snapshot: before };
  const snapshot = await g1AwaitRun(request, before.lastCompletedAt);
  return { response, snapshot };
};

const g1TaskFile = (tasksDir, fields) => {
  const id = fields.id ?? `task-${g1Crypto.randomUUID()}`;
  const task = {
    version: 5,
    id,
    sessionId: AUTOMATION_SESSION,
    researcherId: "researcher-1",
    request: "fixture",
    result: "",
    status: "completed",
    source: "automation",
    createdAt: 1_000,
    updatedAt: 2_000,
    completedAt: 2_000,
    error: null,
    direction: null,
    ...fields,
  };
  for (const key of Object.keys(task)) if (task[key] === undefined) delete task[key];
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, `${fields.fileId ?? id}.json`), JSON.stringify({ ...task, fileId: undefined }));
  return id;
};

const g1Direction = (overrides = {}) => ({
  schema: 1,
  source: "cveh-cli",
  statusUpdatedAt: null,
  statusAgeHours: 1,
  statusFileSha256: G1_EMPTY_STATUS_SHA,
  nextKind: "active",
  nextRepository: "owner/repo",
  nextSha256: G1_NEXT_SHA,
  nextTruncated: false,
  executionMode: "static_prep_only",
  humanApprovalRequired: true,
  externalActionBlocked: false,
  dynamicMarkers: [],
  collaboration: "single_model",
  seats: [],
  providerInvoked: true,
  providerInvokedAt: 1_500,
  ...overrides,
});

const g1Prepared = async (prepare, options = {}) => {
  const privateRoot = tmpPrivateRoot();
  const { paths } = initPrivate({ LABS_PRIVATE_DIR: privateRoot });
  const tasksDir = path.join(paths.researchersDir, "researcher-1", "tasks");
  prepare?.(tasksDir, paths);
  return { ...(await startCvehServer({ privateRoot, ...options })), tasksDir };
};

const g1TaskCount = (tasksDir) =>
  fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir).filter((name) => name.endsWith(".json")).length : 0;

test("G1 A-T1 an unchanged next is skipped with no task, charge or provider and lastError kept", async () => {
  const status = { stdout: freshStatus() };
  const { spawnImpl, calls } = routedSpawn({ status, provider: reply("작업명: a\n핵심 결론: b\n다음 작업: c") });
  const { server, request, store } = await startCvehServer({ spawnImpl });
  try {
    const first = await g1RunNow(request);
    assert.equal(first.snapshot.runCountToday, 1);
    assert.equal(calls.provider.length, 1);
    status.code = 1; // one ordinary preflight failure sets lastError
    const failed = await g1RunNow(request);
    assert.equal(failed.snapshot.lastError.code, "cveh_status_failed");
    delete status.code;
    const tasksBefore = store.list(AUTOMATION_SESSION).length;
    const skipped = await g1RunNow(request);
    assert.equal(calls.provider.length, 1, "no provider spawn");
    assert.equal(store.list(AUTOMATION_SESSION).length, tasksBefore, "no task");
    assert.equal(skipped.snapshot.runCountToday, 1, "not charged");
    assert.equal(skipped.snapshot.lastError.code, "cveh_status_failed", "lastError kept");
    assert.equal(skipped.snapshot.consecutiveFailures, 1, "failures unchanged");
    assert.equal(skipped.snapshot.lastSkip.code, "cveh_next_unchanged");
    assert.equal(skipped.snapshot.blocked, null);
    assert.ok(skipped.snapshot.lastCompletedAt >= failed.snapshot.lastCompletedAt);
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T2 the authority scan finds a completed run outside the newest 500 tasks", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("x") });
  const { server, request, store, tasksDir } = await g1Prepared((dir) => {
    g1TaskFile(dir, { createdAt: 1_000, completedAt: 2_000, updatedAt: 2_000, direction: g1Direction() });
    for (let index = 0; index < 600; index += 1) {
      g1TaskFile(dir, { source: "manual", createdAt: 10_000 + index, updatedAt: 10_000 + index, completedAt: 10_000 + index });
    }
  }, { spawnImpl });
  try {
    const listed = store.list(AUTOMATION_SESSION);
    assert.equal(listed.length, 500);
    assert.ok(!listed.some((task) => task.direction), "the baseline is beyond tasks.list()");
    const before = g1TaskCount(tasksDir);
    const { snapshot } = await g1RunNow(request);
    assert.equal(snapshot.lastSkip?.code, "cveh_next_unchanged");
    assert.equal(calls.provider.length, 0);
    assert.equal(g1TaskCount(tasksDir), before);
  } finally {
    await closeServer(server);
  }
});

const G1_DAMAGE = {
  "invalid JSON": (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `task-${g1Crypto.randomUUID()}.json`), "{not json");
  },
  "id/file mismatch": (dir) => g1TaskFile(dir, { fileId: `task-${g1Crypto.randomUUID()}` }),
  "researcher mismatch": (dir) => g1TaskFile(dir, { researcherId: "researcher-2" }),
  "invalid session": (dir) => g1TaskFile(dir, { sessionId: "agent:researcher-2:main" }),
  "v5 without source": (dir) => g1TaskFile(dir, { source: undefined }),
  "providerInvoked string": (dir) => g1TaskFile(dir, { direction: g1Direction({ providerInvoked: "true" }) }),
  "63-char nextSha256": (dir) => g1TaskFile(dir, { direction: g1Direction({ nextSha256: G1_NEXT_SHA.slice(1) }) }),
  "completed without completedAt": (dir) => g1TaskFile(dir, { completedAt: null }),
  "symlinked candidate": (dir) => {
    const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "g1-target-")), "t.json");
    const id = `task-${g1Crypto.randomUUID()}`;
    fs.writeFileSync(target, JSON.stringify({ id }));
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(target, path.join(dir, `${id}.json`));
  },
  "oversized candidate": (dir) => {
    const id = `task-${g1Crypto.randomUUID()}`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), "x".repeat(4 * 1024 * 1024 + 1));
  },
};

for (const [label, damage] of Object.entries(G1_DAMAGE)) {
  test(`G1 A-T3 a damaged task history (${label}) blocks with no task or provider`, async () => {
    const { spawnImpl, calls } = routedSpawn({ provider: reply("x") });
    const { server, request, tasksDir } = await g1Prepared((dir) => damage(dir), { spawnImpl });
    try {
      const before = g1TaskCount(tasksDir);
      const { snapshot } = await g1RunNow(request);
      assert.equal(snapshot.blocked?.code, "task_history_unreadable");
      assert.equal(snapshot.enabled, false);
      assert.equal(snapshot.runCountToday, 0);
      assert.equal(calls.provider.length, 0);
      assert.equal(g1TaskCount(tasksDir), before, "no new task");
      const again = await request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
      assert.equal(again.status, 409);
      assert.equal((await again.json()).error.code, "automation_blocked");
    } finally {
      await closeServer(server);
    }
  });
}

test("G1 A-T4 legacy shapes, extra fields and other valid sessions are accepted", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("x") });
  const { server, request, store } = await g1Prepared((dir) => {
    g1TaskFile(dir, { version: 2, source: undefined, direction: undefined });
    g1TaskFile(dir, { version: 3, direction: undefined });
    g1TaskFile(dir, { version: 4, direction: undefined, status: "error", error: { code: "exit_nonzero", message: "x" } });
    g1TaskFile(dir, { direction: g1Direction({ nextSha256: g1Sha("older next") }), futureField: { any: true } });
    g1TaskFile(dir, { sessionId: "agent:researcher-1:other", direction: g1Direction(), completedAt: 9_000, updatedAt: 9_000 });
  }, { spawnImpl });
  try {
    const { snapshot } = await g1RunNow(request);
    assert.equal(snapshot.blocked, null);
    assert.equal(calls.provider.length, 1, "other-session baseline does not dedupe this session");
    assert.ok(store.list(AUTOMATION_SESSION).some((task) => task.status === "completed" && task.direction?.providerInvoked));
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T5 failed, uninvoked, v4 and mission tasks are never the dedupe baseline", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("x") });
  const { server, request } = await g1Prepared((dir) => {
    g1TaskFile(dir, { status: "error", error: { code: "timeout", message: "x" }, direction: g1Direction() });
    g1TaskFile(dir, { direction: g1Direction({ providerInvoked: false, providerInvokedAt: null }) });
    g1TaskFile(dir, { version: 4, direction: undefined });
    g1TaskFile(dir, { direction: null });
  }, { spawnImpl });
  try {
    await g1RunNow(request);
    assert.equal(calls.provider.length, 1);
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T6/T8 stale blocks with one audit per status hash; only a person re-enables", async () => {
  const stale = { stdout: freshStatus(new Date(Date.now() - 100 * 3_600_000).toISOString()) };
  const { spawnImpl, calls } = routedSpawn({ status: stale, provider: reply("x") });
  const privateRoot = tmpPrivateRoot();
  let { server, request, store } = await startCvehServer({ spawnImpl, privateRoot });
  try {
    const enabledFalse = await g1Snapshot(request);
    assert.equal(enabledFalse.enabled, false, "A-T8: a non-blocked disabled lane still accepts a controlled run-now");
    const { response, snapshot } = await g1RunNow(request);
    assert.equal(response.status, 202);
    assert.equal(snapshot.blocked.code, "cveh_status_stale");
    assert.equal(snapshot.enabled, false);
    assert.equal(snapshot.nextRunAt, null);
    assert.equal(snapshot.runCountToday, 0);
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.lastError.code, "cveh_status_stale");
    const audits = () => store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_status_stale");
    assert.equal(audits().length, 1);
    assert.equal(audits()[0].direction.providerInvoked, false);
    const blocked = await request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).error.code, "automation_blocked");

    await closeServer(server);
    ({ server, request, store } = await startCvehServer({ spawnImpl, privateRoot }));
    const restarted = await g1Snapshot(request);
    assert.equal(restarted.blocked.code, "cveh_status_stale", "restart keeps blocked");
    assert.equal(restarted.enabled, false);

    assert.equal((await request("/v1/research/automation", { method: "POST", body: { enabled: true } })).status, 200);
    assert.equal((await g1Snapshot(request)).blocked, null);
    const recheck = await g1RunNow(request);
    assert.equal(recheck.snapshot.blocked.code, "cveh_status_stale");
    assert.equal(audits().length, 1, "same status hash keeps one audit");
    assert.equal(calls.provider.length, 0);
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T7 an audit written before a crash is not duplicated after restart", async () => {
  const stale = { stdout: freshStatus(new Date(Date.now() - 100 * 3_600_000).toISOString()) };
  const { spawnImpl, calls } = routedSpawn({ status: stale, provider: reply("x") });
  const { server, request, store } = await g1Prepared((dir, paths) => {
    const prior = createResearchTaskStore({ paths, researcherId: "researcher-1" });
    prior.recordBlocked({
      sessionId: AUTOMATION_SESSION,
      request: "audit",
      provider: "codex",
      model: "m",
      source: "automation",
      direction: { ...g1Direction({ nextSha256: null }), statusFileSha256: G1_EMPTY_STATUS_SHA },
      code: "cveh_status_stale",
      message: "stale",
    });
  }, { spawnImpl });
  try {
    const { snapshot } = await g1RunNow(request);
    assert.equal(snapshot.blocked.code, "cveh_status_stale");
    assert.equal(store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_status_stale").length, 1);
    assert.equal(calls.provider.length, 0);
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T9 override: exact 64-hex one-shot, four semantic branches and 400 formats", async () => {
  const next = { stdout: `${SECRET_NEXT}\n` };
  const { spawnImpl, calls } = routedSpawn({ next, provider: reply("작업명: a\n핵심 결론: b\n다음 작업: c") });
  const { server, request, store } = await startCvehServer({ spawnImpl });
  const override = (expectedNextSha256) => ({ action: "run-now", override: { allowSameNext: true, expectedNextSha256 } });
  try {
    for (const bad of [
      { allowSameNext: true, expectedNextSha256: G1_NEXT_SHA.slice(0, 16) },
      { allowSameNext: true, expectedNextSha256: G1_NEXT_SHA.toUpperCase() },
      { allowSameNext: true, expectedNextSha256: "z".repeat(64) },
      { allowSameNext: false, expectedNextSha256: G1_NEXT_SHA },
      { allowSameNext: true, expectedNextSha256: G1_NEXT_SHA, extra: 1 },
      [G1_NEXT_SHA],
      "yes",
    ]) {
      const response = await request("/v1/research/automation", { method: "POST", body: { action: "run-now", override: bad } });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "bad_override");
    }
    assert.equal(calls.provider.length, 0);

    await g1RunNow(request); // baseline: last = X
    assert.equal(calls.provider.length, 1);
    // expected == current == last → one-shot bypass
    await g1RunNow(request, override(G1_NEXT_SHA));
    assert.equal(calls.provider.length, 2);
    const overridden = store.list(AUTOMATION_SESSION).find((task) => task.direction?.dedupeOverride === true);
    assert.ok(overridden, "dedupeOverride recorded");
    // next run without override → skip again
    const after = await g1RunNow(request);
    assert.equal(after.snapshot.lastSkip.code, "cveh_next_unchanged");
    assert.equal(calls.provider.length, 2);
    // expected != current, current == last → skip
    await g1RunNow(request, override(g1Sha("something else")));
    assert.equal(calls.provider.length, 2);
    // expected != current, current != last → normal run without override flag
    next.stdout = `${G1_OTHER_NEXT}\n`;
    await g1RunNow(request, override(g1Sha("something else")));
    assert.equal(calls.provider.length, 3);
    // expected == current, current != last (last is now the other next) → normal run
    next.stdout = `${SECRET_NEXT}\n`;
    await g1RunNow(request, override(G1_NEXT_SHA));
    assert.equal(calls.provider.length, 4);
    assert.equal(store.list(AUTOMATION_SESSION).filter((task) => task.direction?.dedupeOverride === true).length, 1);
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T9b override never bypasses a stale status", async () => {
  const stale = { stdout: freshStatus(new Date(Date.now() - 100 * 3_600_000).toISOString()) };
  const { spawnImpl, calls } = routedSpawn({ status: stale, provider: reply("x") });
  const { server, request } = await startCvehServer({ spawnImpl });
  try {
    const { snapshot } = await g1RunNow(request, { action: "run-now", override: { allowSameNext: true, expectedNextSha256: G1_NEXT_SHA } });
    assert.equal(snapshot.blocked.code, "cveh_status_stale");
    assert.equal(calls.provider.length, 0);
  } finally {
    await closeServer(server);
  }
});

const g1ServerWithCtx = (wrapCtx) => {
  const automationPath = require.resolve("../automation");
  const serverPath = require.resolve("../server");
  const automationModule = require(automationPath);
  const original = automationModule.createResearchAutomation;
  delete require.cache[serverPath];
  automationModule.createResearchAutomation = (options) =>
    original({ ...options, run: (ctx) => options.run(wrapCtx(ctx)) });
  try {
    return require(serverPath).createRuntimeServer;
  } finally {
    automationModule.createResearchAutomation = original;
    delete require.cache[serverPath];
  }
};

test("G1 A-T10 mark → charge → spawn order, and a false or throwing charge spawns nothing", async () => {
  const observed = {};
  const privateRoot = tmpPrivateRoot();
  const atSpawn = (child, call) => {
    const statePath = path.join(privateRoot, "runtime", "automation-state.json");
    observed.runCountAtSpawn = JSON.parse(fs.readFileSync(statePath, "utf8")).runCountToday;
    const taskDir = path.join(privateRoot, "researchers", "researcher-1", "tasks");
    observed.invokedAtSpawn = fs.readdirSync(taskDir)
      .map((name) => JSON.parse(fs.readFileSync(path.join(taskDir, name), "utf8")))
      .some((task) => task.status === "running" && task.direction?.providerInvoked === true);
    reply("작업명: a\n핵심 결론: b\n다음 작업: c")(child, call);
  };
  const ordered = routedSpawn({ provider: atSpawn });
  const first = await startCvehServer({ spawnImpl: ordered.spawnImpl, privateRoot });
  try {
    await g1RunNow(first.request);
    assert.equal(observed.runCountAtSpawn, 1, "charged before spawn");
    assert.equal(observed.invokedAtSpawn, true, "marked before spawn");
  } finally {
    await closeServer(first.server);
  }

  for (const [label, wrap, code] of [
    ["false", (ctx) => ({ ...ctx, chargeProviderRun: () => false }), "aborted"],
    ["throw", (ctx) => ({ ...ctx, chargeProviderRun: () => { throw Object.assign(new Error("x"), { code: "automation_charge_failed" }); } }), "automation_charge_failed"],
  ]) {
    const { spawnImpl, calls } = routedSpawn({ provider: reply("x") });
    const run = await startCvehServer({ spawnImpl, createServer: g1ServerWithCtx(wrap) });
    try {
      await g1RunNow(run.request);
      const task = await waitFor(() => settledAutomationTask(run.store));
      assert.equal(task.error.code, code, label);
      assert.equal(calls.provider.length, 0, `${label}: no spawn`);
    } finally {
      await closeServer(run.server);
    }
  }
});

test("G1 A-T11 mission automation is charged before spawn and manual HTTP is never charged", async () => {
  const lines = [];
  const log = { info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) };
  const privateRoot = tmpPrivateRoot();
  let runCountAtSpawn = null;
  const atSpawn = (child, call) => {
    runCountAtSpawn = JSON.parse(fs.readFileSync(path.join(privateRoot, "runtime", "automation-state.json"), "utf8")).runCountToday;
    reply("x")(child, call);
  };
  const { spawnImpl } = routedSpawn({ provider: atSpawn });
  const { server, request } = await startCvehServer({ spawnImpl, privateRoot, log, researcher: { automation: { direction: "mission" } } });
  try {
    const response = await request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: "agent:researcher-1:manual", messages: [{ role: "user", content: "manual" }] },
    });
    assert.equal(response.status, 200);
    assert.equal((await g1Snapshot(request)).runCountToday, 0, "manual HTTP is not charged");
    const { snapshot } = await g1RunNow(request);
    assert.equal(runCountAtSpawn, 1, "mission run charged before spawn");
    assert.equal(snapshot.runCountToday, 1);
    assert.ok(!lines.some((line) => line.includes("automation_uncharged_completion")));
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T11b a queued deadline is never charged", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("manual done", 600) });
  const { server, request } = await startCvehServer({ spawnImpl, automationDeadlineMs: 150 });
  try {
    const manual = request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: "agent:researcher-1:manual", messages: [{ role: "user", content: "slow" }] },
    });
    await waitFor(() => calls.provider.length === 1);
    const { snapshot } = await g1RunNow(request);
    assert.equal(snapshot.lastError.code, "automation_deadline_exceeded");
    assert.equal(snapshot.runCountToday, 0);
    await manual;
  } finally {
    await closeServer(server);
  }
});

test("G1 A-T12 run-now while running is busy and skip does not touch the queue", async () => {
  const { spawnImpl, calls } = routedSpawn({ provider: reply("작업명: a\n핵심 결론: b\n다음 작업: c", 300) });
  const { server, request } = await startCvehServer({ spawnImpl });
  try {
    const first = request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
    assert.equal((await first).status, 202);
    await waitFor(() => calls.provider.length === 1);
    const busy = await request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).error.code, "automation_busy");
    await g1AwaitRun(request, null);
    const manual = request("/v1/chat/completions", {
      method: "POST",
      body: { session_id: "agent:researcher-1:manual", messages: [{ role: "user", content: "slow" }] },
    });
    await waitFor(() => calls.provider.length === 2);
    const { snapshot } = await g1RunNow(request);
    assert.equal(snapshot.lastSkip.code, "cveh_next_unchanged");
    assert.equal((await (await request("/state")).json()).queue.waiting, 0);
    assert.equal(calls.provider.length, 2);
    await manual;
  } finally {
    await closeServer(server);
  }
});

// ── G1-B1: approved-baseline mode through the server ────────────────────────

const b1sCrypto = require("node:crypto");
const { cvehDirFor: b1sCvehDir } = require("../cveh");
const b1sSha = (value) => b1sCrypto.createHash("sha256").update(value).digest("hex");
const B1S_DECLARED = "2026-12-02T08:18:08+09:00";
const B1S_HEAD = "a".repeat(40);
const B1S_SOURCE = "research/example/target.json";

const b1sWorkspace = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cveh-b1s-")));
  for (const dir of ["scripts", "data", "docs", "research/example"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const script of ["cveh", "check_project_status.py", "check_target_readiness.py"]) {
    fs.writeFileSync(path.join(root, "scripts", script), "# fake\n");
  }
  fs.writeFileSync(path.join(root, B1S_SOURCE), "{}");
  const status = JSON.stringify({ updated_at: B1S_DECLARED, coordination: [], targets: [{ phase: "active", source: B1S_SOURCE }] });
  fs.writeFileSync(path.join(root, "data", "project-status.json"), status);
  fs.writeFileSync(path.join(root, "docs", "project-status.md"), "# docs\n");
  return { root, statusSha: b1sSha(status), docsSha: b1sSha("# docs\n") };
};

// Approved observation fakes plus the existing provider fake.
const b1sSpawn = (work, { behaviors = {}, provider = reply("작업명: a\n핵심 결론: b\n다음 작업: c") } = {}) => {
  const calls = { observation: [], provider: [], children: [] };
  const providerSpawn = fakeSpawn(provider, calls.provider);
  const spawnImpl = (command, args, options) => {
    let key = null;
    if (command === "git") key = args.includes("--show-toplevel") ? "top" : "head";
    else if (args[2] === "scripts/cveh") key = args[3];
    else if (args[2] === "scripts/check_project_status.py") key = "check";
    else if (args[2] === "scripts/check_target_readiness.py") key = "ready";
    if (!key) {
      const child = providerSpawn(command, args, options);
      calls.children.push(child);
      return child;
    }
    calls.observation.push(key);
    const defaults = {
      top: { stdout: `${work.root}\n` },
      head: { stdout: `${B1S_HEAD}\n` },
      status: { stdout: freshStatus(B1S_DECLARED) },
      check: { stdout: "project status is consistent\n" },
      ready: { stdout: JSON.stringify({ stage: "passive", ready: true, target_code_executed: false }) },
      next: { stdout: `${SECRET_NEXT}\n` },
    };
    const behavior = { ...defaults[key], ...(behaviors[key] ?? {}) };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      if (child.exitCode === null) {
        child.exitCode = 143;
        setImmediate(() => child.emit("close", 143));
      }
    };
    setImmediate(() => {
      if (behavior.hang) return;
      if (behavior.stdout) child.stdout.write(behavior.stdout);
      setImmediate(() => {
        if (child.killed) return;
        child.exitCode = behavior.code ?? 0;
        child.emit("close", child.exitCode);
      });
    });
    return child;
  };
  return { spawnImpl, calls };
};

const b1sPrepared = async ({ work = b1sWorkspace(), baseline = true, spawn, automation = {}, createServer, privateRoot } = {}) => {
  const root = privateRoot ?? tmpPrivateRoot();
  const { paths } = initPrivate({ LABS_PRIVATE_DIR: root });
  if (baseline) {
    const dir = b1sCvehDir(paths, "researcher-1");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "baseline.json");
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify({
        approvedAt: new Date(Date.now() - 3_600_000).toISOString(),
        head: B1S_HEAD,
        statusFileSha256: work.statusSha,
        docsStatusSha256: work.docsSha,
        declaredUpdatedAt: B1S_DECLARED,
        ...(baseline === true ? {} : baseline),
      }), { mode: 0o600 });
    }
  }
  const started = await startCvehServer({
    privateRoot: root,
    spawnImpl: spawn.spawnImpl,
    createServer,
    researcher: { workdir: work.root, automation: { freshnessMode: "approved-baseline", ...automation } },
  });
  return { ...started, work, paths, root };
};

test("B-T1 the default mode server run creates no cveh directory", async () => {
  const { spawnImpl } = routedSpawn({ provider: reply("작업명: a\n핵심 결론: b\n다음 작업: c") });
  const { server, request, config } = await startCvehServer({ spawnImpl });
  try {
    await g1RunNow(request);
    assert.ok(!fs.existsSync(b1sCvehDir(config.paths, "researcher-1")));
  } finally {
    await closeServer(server);
  }
});

test("B-T5/T11 integrity failures block with one audit per code:fingerprint across re-checks and restarts", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work, { behaviors: { head: { stdout: `${"b".repeat(40)}\n` } } });
  let fx = await b1sPrepared({ work, spawn });
  try {
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.blocked.code, "cveh_baseline_mismatch");
    assert.equal(snapshot.runCountToday, 0);
    assert.equal(spawn.calls.provider.length, 0);
    const audits = () => fx.store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_baseline_mismatch");
    assert.equal(audits().length, 1);
    const fingerprint = audits()[0].direction.blockedFingerprintSha256;
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(fx.store.scanAutomation({ sessionId: AUTOMATION_SESSION }).blockedAuditKeys.has(`cveh_baseline_mismatch:${fingerprint}`));
    assert.equal((await fx.request("/v1/research/automation", { method: "POST", body: { action: "run-now" } })).status, 409);

    const root = fx.root;
    await closeServer(fx.server);
    fx = await b1sPrepared({ work, spawn, privateRoot: root });
    assert.equal((await g1Snapshot(fx.request)).blocked.code, "cveh_baseline_mismatch", "restart keeps blocked");
    await fx.request("/v1/research/automation", { method: "POST", body: { enabled: true } });
    await g1RunNow(fx.request);
    assert.equal(audits().length, 1, "same state → still one audit");

    spawn.calls.observation.length = 0;
    await fx.request("/v1/research/automation", { method: "POST", body: { enabled: true } });
    fs.appendFileSync(path.join(work.root, "docs", "project-status.md"), "x");
    await g1RunNow(fx.request);
    assert.equal(audits().length, 2, "docs change → new fingerprint → new audit");
    const keys = new Set(audits().map((task) => task.direction.blockedFingerprintSha256));
    assert.equal(keys.size, 2);
    for (const task of audits()) {
      assert.ok(!JSON.stringify(task).includes(B1S_HEAD), "observed values are not stored");
    }
  } finally {
    await closeServer(fx.server);
  }
});

test("B-T6 a transient timeout is an ordinary failure that keeps the lane enabled after one occurrence", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work, { behaviors: { check: { hang: true } } });
  const fx = await b1sPrepared({ work, spawn, automation: { cvehTimeoutMs: 1_000 } });
  try {
    await fx.request("/v1/research/automation", { method: "POST", body: { enabled: true } });
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.lastError.code, "cveh_observation_docs_timeout");
    assert.equal(snapshot.blocked, null);
    assert.equal(snapshot.enabled, true);
    assert.equal(snapshot.consecutiveFailures, 1);
    assert.equal(spawn.calls.provider.length, 0);
  } finally {
    await closeServer(fx.server);
  }
});

test("B-T7 a shutdown during the observation is not blocked", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work, { behaviors: { ready: { hang: true } } });
  const fx = await b1sPrepared({ work, spawn, automation: { cvehTimeoutMs: 5_000 } });
  await fx.request("/v1/research/automation", { method: "POST", body: { action: "run-now" } });
  await waitFor(() => spawn.calls.observation.includes("ready"));
  await closeServer(fx.server);
  const state = JSON.parse(fs.readFileSync(path.join(fx.root, "runtime", "automation-state.json"), "utf8"));
  assert.equal(state.blocked ?? null, null);
  assert.equal(state.lastError.code, "runtime_shutdown");
});

const b1sServerWithMarkHook = (hook) => {
  const tasksPath = require.resolve("../tasks");
  const serverPath = require.resolve("../server");
  const tasksModule = require(tasksPath);
  const original = tasksModule.createResearchTaskStore;
  delete require.cache[serverPath];
  tasksModule.createResearchTaskStore = (options) => {
    const store = original(options);
    return {
      ...store,
      markProviderStarted: (taskId, ...rest) => {
        const marked = store.markProviderStarted(taskId, ...rest);
        hook();
        return marked;
      },
    };
  };
  try {
    return require(serverPath).createRuntimeServer;
  } finally {
    tasksModule.createResearchTaskStore = original;
    delete require.cache[serverPath];
  }
};

test("B-T8/T23 a baseline replaced after mark blocks; the failed provider task is the only audit", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work);
  let baselineFile;
  const createServer = b1sServerWithMarkHook(() => {
    const replacement = `${baselineFile}.new`;
    fs.writeFileSync(replacement, fs.readFileSync(baselineFile), { mode: 0o600 });
    fs.renameSync(replacement, baselineFile);
  });
  const root = tmpPrivateRoot();
  const { paths } = initPrivate({ LABS_PRIVATE_DIR: root });
  baselineFile = path.join(b1sCvehDir(paths, "researcher-1"), "baseline.json");
  const fx = await b1sPrepared({ work, spawn, createServer, privateRoot: root });
  try {
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.blocked.code, "cveh_baseline_changed");
    assert.equal(snapshot.runCountToday, 0, "not charged");
    assert.equal(spawn.calls.provider.length, 0, "no spawn");
    const failed = fx.store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_baseline_changed");
    assert.equal(failed.length, 1, "no separate audit task");
    assert.equal(failed[0].direction.providerInvoked, true);
    const fingerprint = failed[0].direction.blockedFingerprintSha256;
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(fx.store.scanAutomation({ sessionId: AUTOMATION_SESSION }).blockedAuditKeys.has(`cveh_baseline_changed:${fingerprint}`));
  } finally {
    await closeServer(fx.server);
  }
});

test("B-T23 other provider-start exceptions are not turned into blocked in approved mode", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work);
  const createServer = g1ServerWithCtx((ctx) => ({
    ...ctx,
    chargeProviderRun: () => { throw Object.assign(new Error("x"), { code: "automation_charge_failed" }); },
  }));
  const fx = await b1sPrepared({ work, spawn, createServer });
  try {
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.blocked, null);
    assert.equal(snapshot.lastError.code, "automation_charge_failed");
    assert.equal(spawn.calls.provider.length, 0);
  } finally {
    await closeServer(fx.server);
  }
});

test("B-T2 an approved-mode success runs the provider with the audit fingerprint pre-set and no audit", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work);
  const fx = await b1sPrepared({ work, spawn });
  try {
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.blocked, null);
    assert.equal(spawn.calls.provider.length, 1);
    const task = fx.store.list(AUTOMATION_SESSION).find((entry) => entry.status === "completed");
    assert.match(task.direction.blockedFingerprintSha256, /^[0-9a-f]{64}$/);
    assert.equal(fx.store.scanAutomation({ sessionId: AUTOMATION_SESSION }).blockedAuditKeys.size, 0, "completed tasks are not audits");
  } finally {
    await closeServer(fx.server);
  }
});

test("B-T12 routine approved-mode runs never create or change a baseline", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work);
  const fx = await b1sPrepared({ work, spawn, baseline: false });
  const baselineFile = path.join(b1sCvehDir(fx.paths, "researcher-1"), "baseline.json");
  try {
    for (let index = 0; index < 3; index += 1) {
      await fx.request("/v1/research/automation", { method: "POST", body: { enabled: true } });
      const { snapshot } = await g1RunNow(fx.request);
      assert.equal(snapshot.blocked.code, "cveh_baseline_missing");
    }
    assert.ok(!fs.existsSync(baselineFile), "no baseline written by the runtime");
    assert.equal(spawn.calls.observation.length, 0, "no CVEH command without a baseline");
    assert.equal(fx.store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_baseline_missing").length, 1);
    assert.ok(!Object.keys(require.cache).some((file) => file.endsWith("cveh-baseline.js")));
  } finally {
    await closeServer(fx.server);
  }
});

test("B1-fix2 a cveh directory moved behind a symlink after mark blocks as baseline_changed and touches nothing", async () => {
  const work = b1sWorkspace();
  const spawn = b1sSpawn(work);
  const root = tmpPrivateRoot();
  const { paths } = initPrivate({ LABS_PRIVATE_DIR: root });
  const cvehDir = b1sCvehDir(paths, "researcher-1");
  const moved = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "b1s-moved-")), "cveh");
  const createServer = b1sServerWithMarkHook(() => {
    if (fs.existsSync(moved)) return;
    fs.renameSync(cvehDir, moved);
    fs.symlinkSync(moved, cvehDir);
  });
  const fx = await b1sPrepared({ work, spawn, createServer, privateRoot: root });
  try {
    const { snapshot } = await g1RunNow(fx.request);
    assert.equal(snapshot.blocked.code, "cveh_baseline_changed");
    assert.equal(snapshot.runCountToday, 0, "not charged");
    assert.equal(spawn.calls.provider.length, 0, "no spawn");
    const failed = fx.store.list(AUTOMATION_SESSION).filter((task) => task.error?.code === "cveh_baseline_changed");
    assert.equal(failed.length, 1, "the failed provider task is the only audit");
    assert.equal(failed[0].direction.providerInvoked, true, "marked");
    const fingerprint = failed[0].direction.blockedFingerprintSha256;
    assert.ok(fx.store.scanAutomation({ sessionId: AUTOMATION_SESSION }).blockedAuditKeys.has(`cveh_baseline_changed:${fingerprint}`));
    assert.ok(fs.lstatSync(cvehDir).isSymbolicLink(), "symlink left in place");
    assert.equal(fs.readlinkSync(cvehDir), moved);
    const record = JSON.parse(fs.readFileSync(path.join(moved, "baseline.json"), "utf8"));
    assert.equal(record.head, B1S_HEAD, "moved baseline untouched");
    assert.ok(!fs.readdirSync(moved).some((name) => name.endsWith(".tmp")));
  } finally {
    await closeServer(fx.server);
  }
});
