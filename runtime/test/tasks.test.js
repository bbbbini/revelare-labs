"use strict";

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
const { buildTaskDisplay, createResearchTaskStore } = require("../tasks");

const SESSION = "agent:researcher-1:main";
const tmpPrivateRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "labs-tasks-test-"));

const replySpawn = (reply) => () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.kill = () => {};
  child.stdin.on("finish", () => {
    child.stdout.write(reply);
    child.exitCode = 0;
    child.emit("close", 0);
  });
  return child;
};

const failingSpawn = () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.kill = () => {};
  child.stdin.on("finish", () => {
    child.stderr.write("private provider detail");
    child.exitCode = 1;
    child.emit("close", 1);
  });
  return child;
};

const startServer = async (privateRoot, reply = "완료 결과", spawnImpl = replySpawn(reply)) => {
  const env = { LABS_PRIVATE_DIR: privateRoot };
  initPrivate(env);
  const config = loadConfig(env);
  const server = createRuntimeServer(config, {
    spawnImpl,
    env: { PATH: "/usr/bin" },
    log: { info() {}, warn() {} },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = server.address().port;
  const base = `http://127.0.0.1:${config.port}`;
  const request = (pathname, { method = "GET", body } = {}) =>
    fetch(`${base}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  return { config, request, server };
};

test("completed tasks and markdown artifacts stay in the private researcher directory", () => {
  const privateRoot = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: privateRoot };
  initPrivate(env);
  const config = loadConfig(env);
  const store = createResearchTaskStore({
    paths: config.paths,
    researcherId: "researcher-1",
    now: () => 1_700_000_000_000,
  });
  const created = store.create({
    sessionId: SESSION,
    request: "입력 검증을 검토해 주세요.",
    provider: "claude",
    model: "claude-cli",
    project: { id: "cveh", name: "CVEH", mode: "read-only" },
  });
  const progressing = store.progress(created.id, {
    stage: "checking",
    label: "CVEH 자료를 확인하고 있습니다.",
  });
  assert.equal(progressing.activity.stage, "checking");
  assert.equal(progressing.project.name, "CVEH");
  const completed = store.complete(created.id, "검토를 완료했습니다.");
  assert.equal(completed.status, "completed");
  assert.equal(completed.artifact.name, `${created.id}.md`);
  assert.equal(store.list(SESSION)[0].result, "검토를 완료했습니다.");
  const taskPath = path.join(store.tasksDir, `${created.id}.json`);
  const artifactPath = path.join(store.artifactsDir, `${created.id}.md`);
  assert.equal(fs.statSync(taskPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(artifactPath).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(artifactPath, "utf8"), /입력 검증을 검토해 주세요/);
  assert.match(fs.readFileSync(artifactPath, "utf8"), /검토를 완료했습니다/);
  assert.match(fs.readFileSync(artifactPath, "utf8"), /프로젝트: CVEH/);
  assert.equal(completed.activity.stage, "completed");
  assert.equal(completed.display.title, "입력 검증을 검토해 주세요");
});

test("task display keeps long prompts behind a concise title and result summary", () => {
  const display = buildTaskDisplay({
    request: "[자동 연구] CVEH의 최신 상태를 읽고 긴 안전 지시를 모두 따르세요.",
    result: [
      "### 수행 내용",
      "AP-HYP-003의 권한 철회 경로를 검토했습니다.",
      "### 결론",
      "정적 근거는 있지만 동적 검증은 아직 완료되지 않았습니다.",
      "### 다음 안전한 작업",
      "격리된 실행 환경의 준비 상태를 확인합니다.",
    ].join("\n"),
    project: { name: "CVEH" },
    source: "automation",
  });
  assert.deepEqual(display, {
    title: "AP-HYP-003 권한 우회 검토",
    summary: "동적 검증은 아직 미완료",
    nextAction: "격리된 실행 환경의 준비 상태 확인",
  });
});

test("task display reduces legacy explanations to decision and action values", () => {
  const display = buildTaskDisplay({
    request: "[자동 연구] 긴 내부 지시문",
    result: [
      "### 결론",
      "AP-HYP-003은 0.93.0에서도 stale-role 경계 우회 가설로 소스 수준에서 지지됩니다. 다만 확인된 취약점이 아니라 계속 `boundary_bypass` 후보입니다.",
      "### 다음 안전한 작업",
      "Docker나 대상 코드를 실행하지 않고, 로컬에 존재하는 0.93.0 dependency/cache 자료의 해시와 출처를 읽기 전용으로 인벤토리해 공백을 확정합니다.",
    ].join("\n"),
    project: { name: "CVEH" },
    source: "automation",
  });
  assert.deepEqual(display, {
    title: "AP-HYP-003 권한 우회 검토",
    summary: "boundary_bypass 후보 · 소스 근거 확인",
    nextAction: "0.93.0 관련 자료 해시·출처 인벤토리",
  });
});

test("failed tasks retain a safe failure reason for retry", () => {
  const privateRoot = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: privateRoot };
  initPrivate(env);
  const config = loadConfig(env);
  const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
  const created = store.create({ sessionId: SESSION, request: "실패할 작업", provider: "codex", model: "codex-cli" });
  store.fail(created.id, { code: "timeout", message: "codex timed out after 180s." });
  assert.deepEqual(store.list(SESSION)[0].error, {
    code: "timeout",
    message: "codex timed out after 180s.",
  });
  assert.equal(store.list(SESSION)[0].status, "error");
});

test("tasks left running by a stopped runtime become retryable failures", () => {
  const privateRoot = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: privateRoot };
  initPrivate(env);
  const config = loadConfig(env);
  const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
  store.create({ sessionId: SESSION, request: "중단된 작업", provider: "claude", model: "claude-cli" });
  assert.equal(store.recoverInterrupted(), 1);
  assert.equal(store.list(SESSION)[0].status, "error");
  assert.equal(store.list(SESSION)[0].error.code, "runtime_restarted");
  assert.equal(store.recoverInterrupted(), 0);
});

test("the runtime exposes durable task history after chat completion", async () => {
  const running = await startServer(tmpPrivateRoot());
  try {
    const chat = await running.request("/v1/chat/completions", {
      method: "POST",
      body: {
        session_id: SESSION,
        messages: [{ role: "user", content: "연구 결과를 정리해 주세요." }],
      },
    });
    assert.equal(chat.status, 200);
    const response = await chat.json();
    assert.equal(response.task_history_saved, true);
    assert.equal(response.task.status, "completed");
    const history = await running.request(`/v1/research/tasks?session_id=${encodeURIComponent(SESSION)}`);
    const payload = await history.json();
    assert.equal(payload.tasks.length, 1);
    assert.equal(payload.tasks[0].request, "연구 결과를 정리해 주세요.");
    assert.equal(payload.tasks[0].result, "완료 결과");
    assert.equal(payload.tasks[0].activity.stage, "completed");
    assert.equal((await running.request("/v1/research/tasks?session_id=../bad")).status, 400);
  } finally {
    running.server.close();
  }
});

test("automatic research can be resumed, run immediately, and paused", async () => {
  const privateRoot = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: privateRoot };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: {
      "researcher-1": {
        provider: "claude",
        project: { id: "cveh", name: "CVEH", mode: "read-only" },
        automation: { enabled: false, intervalMinutes: 60, maxRunsPerDay: 4 },
      },
    },
  }));
  const running = await startServer(privateRoot, "자동 연구 완료");
  try {
    const initial = await (await running.request("/v1/research/automation")).json();
    assert.equal(initial.automation.status, "paused");
    const resumed = await (await running.request("/v1/research/automation", {
      method: "POST",
      body: { enabled: true },
    })).json();
    assert.equal(resumed.automation.enabled, true);
    assert.ok(resumed.automation.nextRunAt > Date.now());

    const runNow = await running.request("/v1/research/automation", {
      method: "POST",
      body: { action: "run-now" },
    });
    assert.equal(runNow.status, 202);
    let payload = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const history = await running.request(`/v1/research/tasks?session_id=${encodeURIComponent(SESSION)}`);
      payload = await history.json();
      if (payload.tasks[0]?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(payload.tasks.length, 1);
    assert.equal(payload.tasks[0].source, "automation");
    assert.equal(payload.tasks[0].result, "자동 연구 완료");
    assert.match(payload.tasks[0].request, /자동 연구/);
    assert.equal(payload.automation.runCountToday, 1);
    assert.equal(payload.automation.status, "scheduled");

    const paused = await (await running.request("/v1/research/automation", {
      method: "POST",
      body: { enabled: false },
    })).json();
    assert.equal(paused.automation.status, "paused");
    assert.equal(paused.automation.nextRunAt, null);
    assert.equal(fs.statSync(running.config.paths.automationStateFile).mode & 0o777, 0o600);
  } finally {
    running.server.close();
  }
});

test("provider failures are persisted without leaking stderr and can be retried", async () => {
  const running = await startServer(tmpPrivateRoot(), "", failingSpawn);
  try {
    const chat = await running.request("/v1/chat/completions", {
      method: "POST",
      body: {
        session_id: SESSION,
        messages: [{ role: "user", content: "실패를 기록해 주세요." }],
      },
    });
    assert.equal(chat.status, 502);
    const history = await running.request(`/v1/research/tasks?session_id=${encodeURIComponent(SESSION)}`);
    const payload = await history.json();
    assert.equal(payload.tasks[0].status, "error");
    assert.equal(payload.tasks[0].error.code, "exit_nonzero");
    assert.doesNotMatch(JSON.stringify(payload), /private provider detail/);
  } finally {
    running.server.close();
  }
});

test("task directories may not be redirected into the repository", () => {
  const privateRoot = tmpPrivateRoot();
  const env = { LABS_PRIVATE_DIR: privateRoot };
  initPrivate(env);
  const config = loadConfig(env);
  const repoRoot = path.resolve(__dirname, "..", "..");
  fs.symlinkSync(path.join(repoRoot, "runtime"), path.join(config.paths.researchersDir, "researcher-1", "tasks"));
  const store = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1", repoRoot });
  assert.throws(
    () => store.create({ sessionId: SESSION, request: "x", provider: "claude", model: "claude-cli" }),
    /outside the repository/,
  );
});
