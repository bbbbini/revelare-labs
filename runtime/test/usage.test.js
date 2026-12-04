"use strict";

// Usage-limit classification, per-provider waits and timing (P0-F R1–R11).
// Deterministic: fixed local wall-clock times, injected clocks, fake child
// processes. No real provider is ever started.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { PROVIDERS, runCli } = require("../providers");
const {
  ESCALATE_AFTER_MS,
  KNOWN_RETRY_MARGIN_MS,
  MAX_RECHECK_MS,
  classifyUsageLimit,
  createUsageStore,
} = require("../usage");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RAW_FRAGMENTS = ["Upgrade to Pro", "example.invalid", "fake.user"];
const CODEX_LIMIT = "You've hit your usage limit. Upgrade to Pro (https://example.invalid/upgrade) or try again at 1:11 PM.";
const local = (hour, minute = 0, day = 1) => new Date(2026, 11, day, hour, minute, 0, 0).getTime();

const tmpRuntime = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "labs-usage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  return { runtimeDir };
};

const makeStore = (t, { now, logs = [] } = {}) => {
  const paths = tmpRuntime(t);
  let current = now ?? local(10);
  const store = createUsageStore({
    paths,
    now: () => current,
    log: { warn: (line) => logs.push(line), info() {} },
  });
  return {
    store,
    paths,
    logs,
    setNow: (value) => { current = value; },
    advance: (ms) => { current += ms; },
    now: () => current,
  };
};

// Fake child process scripted by `script(child, call)` after stdin closes.
const fakeSpawn = (script, calls = []) => (command, args) => {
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
  const call = { command, args };
  calls.push(call);
  child.stdin.resume();
  child.stdin.on("finish", () => script(child, call));
  return child;
};

const exitWith = ({ stdout = "", stderr = "", code = 1, finalMessage = null }) => (child, call) => {
  setImmediate(() => {
    if (finalMessage !== null && call.command === "codex") {
      fs.writeFileSync(call.args[call.args.indexOf("--output-last-message") + 1], finalMessage);
    }
    if (stdout) child.stdout.write(stdout);
    if (stderr) child.stderr.write(stderr);
    setImmediate(() => {
      child.exitCode = code;
      child.emit("close", code);
    });
  });
};

const limits = { cliTimeoutMs: 5_000, maxOutputBytes: 64 * 1024, maxProgressBytes: 1024 * 1024 };

const runProvider = (t, providerId, script) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "labs-usage-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return PROVIDERS[providerId].complete({
    prompt: "hello",
    cwd,
    limits,
    signal: new AbortController().signal,
    spawnImpl: fakeSpawn(script),
    env: { PATH: "/usr/bin" },
    researcher: { sandbox: "read-only" },
  });
};

const jsonLine = (event) => `${JSON.stringify(event)}\n`;

test("R1 a Codex control event usage limit becomes usage_limited with a local retry time", async (t) => {
  const morning = local(10);
  assert.deepEqual(classifyUsageLimit({ providerId: "codex", controlMessage: CODEX_LIMIT, now: morning }), {
    provider: "codex",
    patternId: "codex.usage_limit.try_again_at",
    retryAt: local(13, 11),
  });
  const afternoon = local(14);
  assert.equal(
    classifyUsageLimit({ providerId: "codex", controlMessage: CODEX_LIMIT, now: afternoon }).retryAt,
    local(13, 11, 2),
    "an already-passed time means the next day",
  );

  for (const event of [
    { type: "turn.failed", error: { message: CODEX_LIMIT } },
    { type: "error", message: CODEX_LIMIT },
  ]) {
    const error = await runProvider(t, "codex", exitWith({ stdout: jsonLine(event), stderr: "account fake.user@example.invalid\n" }))
      .then(() => assert.fail("must reject"), (failure) => failure);
    assert.equal(error.code, "usage_limited");
    assert.equal(error.usage.patternId, "codex.usage_limit.try_again_at");
    assert.equal(error.usage.retryAtKnown, true);
    assert.equal(error.stderrTail, undefined);
    for (const fragment of RAW_FRAGMENTS) {
      assert.equal(JSON.stringify({ ...error, message: error.message }).includes(fragment), false);
    }
  }
});

test("R2 a Claude stderr epoch limit fixes the retry time", async (t) => {
  const epoch = 1_800_000_000;
  const error = await runProvider(t, "claude", exitWith({ stderr: `Claude AI usage limit reached|${epoch}\n` }))
    .then(() => assert.fail("must reject"), (failure) => failure);
  assert.equal(error.code, "usage_limited");
  assert.equal(error.usage.patternId, "claude.usage_limit.epoch");
  assert.equal(error.usage.retryAt, epoch * 1000);
  assert.equal(error.usage.retryAtKnown, true);
});

test("R3 a Claude resets line with an unreadable time leaves the retry time unknown", () => {
  const parsed = classifyUsageLimit({
    providerId: "claude",
    stderrTail: "5-hour limit reached ∙ resets 3pm\n",
    now: local(10),
  });
  assert.equal(parsed.patternId, "claude.usage_limit.resets");
  assert.equal(parsed.retryAt, local(15));
  const unknown = classifyUsageLimit({
    providerId: "claude",
    stderrTail: "weekly limit reached ∙ resets on Monday\n",
    now: local(10),
  });
  assert.equal(unknown.patternId, "claude.usage_limit.resets");
  assert.equal(unknown.retryAt, null);
});

test("R4 an ordinary non-zero exit stays exit_nonzero with its stderr tail", async (t) => {
  const error = await runProvider(t, "codex", exitWith({ stderr: "error: unknown model\n" }))
    .then(() => assert.fail("must reject"), (failure) => failure);
  assert.equal(error.code, "exit_nonzero");
  assert.match(error.stderrTail, /unknown model/);
  assert.equal(error.usage, undefined);
});

test("R5 timeout, abort, spawn and size failures and a clean exit are never usage_limited", async () => {
  const limitStderr = "Claude AI usage limit reached|1800000000\n";
  const hang = (child) => child.stderr.write(limitStderr);

  const timeout = await runCli({
    command: "claude", args: [], input: "x", timeoutMs: 20, maxOutputBytes: 1024,
    spawnImpl: fakeSpawn(hang),
    classifyFailure: ({ stderrTail }) => classifyUsageLimit({ providerId: "claude", stderrTail }),
  }).catch((error) => error);
  assert.equal(timeout.code, "timeout");

  const controller = new AbortController();
  const aborted = runCli({
    command: "claude", args: [], input: "x", timeoutMs: 5_000, maxOutputBytes: 1024, signal: controller.signal,
    spawnImpl: fakeSpawn(hang),
    classifyFailure: ({ stderrTail }) => classifyUsageLimit({ providerId: "claude", stderrTail }),
  }).catch((error) => error);
  setImmediate(() => controller.abort());
  assert.equal((await aborted).code, "aborted");

  const spawnFailed = await runCli({
    command: "claude", args: [], input: "x", timeoutMs: 5_000, maxOutputBytes: 1024,
    spawnImpl: () => { throw new Error("ENOENT"); },
    classifyFailure: () => assert.fail("never classified"),
  }).catch((error) => error);
  assert.equal(spawnFailed.code, "spawn_failed");

  const tooLarge = await runCli({
    command: "claude", args: [], input: "x", timeoutMs: 5_000, maxOutputBytes: 8,
    spawnImpl: fakeSpawn((child) => { child.stderr.write(limitStderr); child.stdout.write("x".repeat(64)); }),
    classifyFailure: ({ stderrTail }) => classifyUsageLimit({ providerId: "claude", stderrTail }),
  }).catch((error) => error);
  assert.equal(tooLarge.code, "output_too_large");

  const clean = await runCli({
    command: "claude", args: [], input: "x", timeoutMs: 5_000, maxOutputBytes: 1024,
    spawnImpl: fakeSpawn(exitWith({ stdout: "answer", stderr: limitStderr, code: 0 })),
    classifyFailure: () => assert.fail("never classified on success"),
  });
  assert.equal(clean, "answer");
});

test("R6 model output is never a classifier input", async (t) => {
  // Claude stdout, even short, is model text.
  const claude = await runProvider(t, "claude", exitWith({ stdout: "Claude AI usage limit reached|1800000000\n" }))
    .then(() => assert.fail("must reject"), (failure) => failure);
  assert.equal(claude.code, "exit_nonzero");

  // Codex agent messages and the final message file are model text.
  const agentMessage = jsonLine({ type: "item.completed", item: { type: "agent_message", text: CODEX_LIMIT } });
  const codex = await runProvider(t, "codex", exitWith({ stdout: agentMessage, finalMessage: CODEX_LIMIT }))
    .then(() => assert.fail("must reject"), (failure) => failure);
  assert.equal(codex.code, "exit_nonzero");

  assert.equal(classifyUsageLimit({ providerId: "claude", controlMessage: CODEX_LIMIT }), null);
  assert.equal(classifyUsageLimit({ providerId: "unknown", stderrTail: CODEX_LIMIT }), null);
  assert.equal(classifyUsageLimit({ providerId: "codex", controlMessage: `note: ${CODEX_LIMIT}` }), null, "anchored");
});

test("R7 an unrecognized failure stores nothing", (t) => {
  const { store } = makeStore(t);
  const plain = Object.assign(new Error("codex exited with code 1."), { code: "exit_nonzero", stderrTail: "fake.user" });
  assert.equal(store.settleFailure("codex", plain), plain);
  assert.equal(fs.existsSync(store.file), false);
});

test("R8 resume times: +2 minutes, 24-hour roll-forward and bounded unknown backoff", (t) => {
  const clock = makeStore(t);
  const { store } = clock;

  const soon = clock.now() + 3 * HOUR;
  store.recordLimited("codex", { patternId: "codex.usage_limit.try_again_at", retryAt: soon });
  assert.equal(store.waitInfo("codex").resumeAt, soon + KNOWN_RETRY_MARGIN_MS);

  const far = clock.now() + 3 * 24 * HOUR;
  store.recordLimited("codex", { patternId: "claude.usage_limit.epoch", retryAt: far });
  for (let day = 0; day < 3; day += 1) {
    assert.equal(store.waitInfo("codex").resumeAt, clock.now() + MAX_RECHECK_MS, "re-check at most every 24h");
    clock.advance(MAX_RECHECK_MS);
  }
  assert.equal(store.waitInfo("codex").resumeAt, far + KNOWN_RETRY_MARGIN_MS, "within 24h: retryAt + 2 minutes");
  clock.setNow(far + KNOWN_RETRY_MARGIN_MS);
  assert.equal(store.waitInfo("codex"), null);

  store.recordSuccess("codex");
  const waits = [];
  for (let detection = 0; detection < 6; detection += 1) {
    const past = clock.now() - MINUTE;
    const { info } = store.recordLimited("codex", { patternId: "codex.usage_limit.try_again_at", retryAt: detection === 0 ? past : null });
    waits.push((info.resumeAt - clock.now()) / MINUTE);
  }
  assert.deepEqual(waits, [15, 30, 60, 120, 240, 240], "a past retry time counts as unknown");
});

test("R9 unconfirmed limits escalate after 6 detections or 12 hours; exact retry times are exempt", (t) => {
  {
    const clock = makeStore(t);
    const { store } = clock;
    const limited = () => Object.assign(new Error("x"), {
      code: "usage_limited",
      usage: { provider: "codex", patternId: "codex.usage_limit.try_again_at", retryAt: null },
    });
    for (let detection = 1; detection <= 6; detection += 1) {
      const result = store.settleFailure("codex", limited());
      assert.equal(result.code, "usage_limited", `detection ${detection} still waits`);
    }
    const escalated = store.settleFailure("codex", limited());
    assert.equal(escalated.code, "exit_nonzero");
    assert.equal(escalated.usage, undefined);
    assert.equal(store.waitInfo("codex"), null, "escalated limits never block");
    store.recordSuccess("codex");
    assert.equal(store.waitInfo("codex"), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.file, "utf8")).providers, {});
  }
  {
    const clock = makeStore(t);
    const { store } = clock;
    store.recordLimited("codex", { patternId: "p", retryAt: null });
    store.recordLimited("codex", { patternId: "p", retryAt: null });
    clock.advance(ESCALATE_AFTER_MS);
    assert.equal(store.recordLimited("codex", { patternId: "p", retryAt: null }).escalated, true, "12 hours first");
  }
  {
    const clock = makeStore(t);
    const { store } = clock;
    for (let i = 0; i < 6; i += 1) store.recordLimited("codex", { patternId: "p", retryAt: null });
    const exact = store.recordLimited("codex", { patternId: "p", retryAt: clock.now() + HOUR });
    assert.equal(exact.escalated, false, "an exact future retry time is exempt");
    const state = JSON.parse(fs.readFileSync(store.file, "utf8")).providers.codex;
    assert.equal(state.unconfirmedLimit.detections, 6, "exact detections do not count");
  }
});

test("R10 a corrupt usage state fails open, logs only the code and is rewritten safely", (t) => {
  for (const content of ["{not json fake.user", JSON.stringify({ version: 1, providers: { codex: { code: "other" } } })]) {
    const paths = tmpRuntime(t);
    const file = path.join(paths.runtimeDir, "usage-state.json");
    fs.writeFileSync(file, content, { mode: 0o600 });
    const logs = [];
    const store = createUsageStore({ paths, log: { warn: (line) => logs.push(line) } });
    assert.equal(store.waitInfo("codex"), null);
    assert.doesNotThrow(() => store.assertReady("codex"));
    assert.deepEqual(logs, ["[labs-runtime] usage state ignored code=usage_state_corrupt"]);
    store.recordLimited("codex", { patternId: "codex.usage_limit.try_again_at", retryAt: Date.now() + HOUR });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(saved.providers.codex).sort(), [
      "code", "detectedAt", "escalated", "patternId", "resumeAt", "retryAt", "retryAtKnown", "unconfirmedLimit",
    ]);
    assert.equal(fs.readdirSync(paths.runtimeDir).filter((name) => name.endsWith(".tmp")).length, 0);
  }
});

test("R11 waits are per provider and the gate error has its own code", (t) => {
  const { store } = makeStore(t);
  store.recordLimited("codex", { patternId: "codex.usage_limit.try_again_at", retryAt: null });
  assert.doesNotThrow(() => store.assertReady("claude"));
  assert.throws(() => store.assertReady("codex"), (error) => {
    assert.equal(error.code, "usage_limited");
    assert.notEqual(error.code, "aborted");
    assert.equal(error.usage.gated, true);
    assert.equal(error.usage.provider, "codex");
    return true;
  });
});
