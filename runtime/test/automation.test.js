"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createResearchAutomation } = require("../automation");
const { resolvePaths } = require("../config");

test("automatic research pauses after consecutive failures and can be explicitly resumed", async () => {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-automation-test-"));
  const scheduler = createResearchAutomation({
    config: {
      enabled: true,
      intervalMinutes: 60,
      maxRunsPerDay: 24,
      maxConsecutiveFailures: 3,
      runOnStart: false,
    },
    paths: resolvePaths(privateRoot),
    researcherId: "researcher-1",
    // A provider failure: the provider invocation was committed, then failed.
    run: async ({ chargeProviderRun }) => {
      chargeProviderRun();
      throw Object.assign(new Error("failed"), { code: "provider_failed" });
    },
    setTimer: () => 1,
    clearTimer: () => {},
    log: { warn() {} },
  });

  scheduler.start();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(() => scheduler.execute(), /failed/);
  }
  assert.deepEqual(scheduler.snapshot(), {
    enabled: false,
    status: "paused",
    intervalMinutes: 60,
    maxRunsPerDay: 24,
    maxConsecutiveFailures: 3,
    runCountToday: 3,
    consecutiveFailures: 3,
    nextRunAt: null,
    lastRunAt: scheduler.snapshot().lastRunAt,
    lastCompletedAt: scheduler.snapshot().lastCompletedAt,
    lastTaskId: null,
    lastError: { code: "provider_failed", at: scheduler.snapshot().lastError.at },
    lastSkip: null,
    blocked: null,
  });

  const resumed = scheduler.setEnabled(true);
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.consecutiveFailures, 0);
  assert.equal(resumed.lastError, null);
  scheduler.stop();
});

// ── P0-F usage waits (R17–R23) ───────────────────────────────────────────────

const { createUsageStore } = require("../usage");

const HOUR_MS = 3_600_000;

const usageHarness = (t, { gate, run, maxRunsPerDay = 24, startAt = Date.UTC(2026, 11, 1, 1, 0, 0) } = {}) => {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-automation-usage-"));
  t.after(() => fs.rmSync(privateRoot, { recursive: true, force: true }));
  const paths = resolvePaths(privateRoot);
  let current = startAt;
  const timers = [];
  const runCalls = [];
  const scheduler = createResearchAutomation({
    config: {
      enabled: true,
      intervalMinutes: 60,
      maxRunsPerDay,
      maxConsecutiveFailures: 3,
      runOnStart: false,
    },
    paths,
    researcherId: "researcher-1",
    run: async (ctx) => {
      runCalls.push(current);
      return run ? run(ctx) : { taskId: null };
    },
    now: () => current,
    setTimer: (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimer: () => {},
    log: { warn() {} },
    usageGate: gate,
    providerId: "codex",
  });
  t.after(() => scheduler.stop());
  return {
    scheduler,
    paths,
    runCalls,
    timers,
    now: () => current,
    setNow: (value) => { current = value; },
    // Fires the most recent timer as the scheduler would.
    fire: async () => {
      const timer = timers.at(-1);
      current = Math.max(current, scheduler.snapshot().nextRunAt ?? current);
      timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
};

const fakeGate = () => {
  let wait = null;
  return {
    waitInfo: () => wait,
    set: (value) => { wait = value; },
  };
};

const usageError = (escalated = false) => Object.assign(new Error("codex usage limit reached"), {
  code: "usage_limited",
  usage: { provider: "codex", escalated },
});

test("R17 while a provider waits, timers and run-now start nothing and change no counts", async (t) => {
  const gate = fakeGate();
  const harness = usageHarness(t, { gate });
  const resumeAt = harness.now() + 2 * HOUR_MS;
  gate.set({ provider: "codex", resumeAt, retryAtKnown: true });
  harness.scheduler.start();

  const result = await harness.scheduler.execute();
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "usage_limited");
  await harness.fire();

  const snapshot = harness.scheduler.snapshot();
  assert.equal(harness.runCalls.length, 0);
  assert.equal(snapshot.runCountToday, 0);
  assert.equal(snapshot.consecutiveFailures, 0);
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.nextRunAt, resumeAt);
  assert.deepEqual(snapshot.usageWait, { provider: "codex", resumeAt, retryAtKnown: true });
});

test("R18 a trusted usage limit refunds the run and finally schedules the resume time", async (t) => {
  const gate = fakeGate();
  let resumeAt = null;
  const harness = usageHarness(t, {
    gate,
    run: async () => {
      resumeAt = harness.now() + 3 * HOUR_MS;
      gate.set({ provider: "codex", resumeAt, retryAtKnown: false });
      throw usageError();
    },
  });
  harness.scheduler.start();
  await assert.rejects(() => harness.scheduler.execute(), { code: "usage_limited" });
  const snapshot = harness.scheduler.snapshot();
  assert.equal(harness.runCalls.length, 1);
  assert.equal(snapshot.runCountToday, 0);
  assert.equal(snapshot.consecutiveFailures, 0);
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.lastError.code, "usage_limited");
  assert.equal(snapshot.nextRunAt, resumeAt, "not overwritten by the regular interval");
  assert.notEqual(snapshot.nextRunAt, harness.now() + HOUR_MS);
});

test("R19 escalated usage limits count as ordinary failures and pause automation", async (t) => {
  for (const failure of [() => usageError(true), () => Object.assign(new Error("x"), { code: "exit_nonzero" })]) {
    // Failures after the provider invocation was committed.
    const harness = usageHarness(t, {
      gate: fakeGate(),
      run: async ({ chargeProviderRun }) => { chargeProviderRun(); throw failure(); },
    });
    harness.scheduler.start();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(() => harness.scheduler.execute());
    }
    const snapshot = harness.scheduler.snapshot();
    assert.equal(snapshot.enabled, false);
    assert.equal(snapshot.consecutiveFailures, 3);
    assert.equal(snapshot.runCountToday, 3);
  }
});

test("R20 timeout, deadline and shutdown failures are counted as before", async (t) => {
  const codes = ["timeout", "automation_deadline_exceeded", "runtime_shutdown"];
  let index = 0;
  const harness = usageHarness(t, {
    gate: fakeGate(),
    run: async () => { throw Object.assign(new Error("x"), { code: codes[index++] }); },
  });
  harness.scheduler.start();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(() => harness.scheduler.execute());
  }
  const snapshot = harness.scheduler.snapshot();
  assert.equal(snapshot.consecutiveFailures, 3);
  assert.equal(snapshot.enabled, false);
  assert.equal(snapshot.lastError.code, "runtime_shutdown");
});

test("R21 a CVEH preflight failure still counts, and no preflight runs while waiting", async (t) => {
  const gate = fakeGate();
  let preflights = 0;
  const harness = usageHarness(t, {
    gate,
    run: async () => {
      preflights += 1;
      throw Object.assign(new Error("stale"), { code: "cveh_status_stale" });
    },
  });
  harness.scheduler.start();
  await assert.rejects(() => harness.scheduler.execute(), { code: "cveh_status_stale" });
  assert.equal(harness.scheduler.snapshot().consecutiveFailures, 1);
  assert.equal(preflights, 1);

  gate.set({ provider: "codex", resumeAt: harness.now() + HOUR_MS, retryAtKnown: false });
  const skipped = await harness.scheduler.execute();
  assert.equal(skipped.reason, "usage_limited");
  assert.equal(preflights, 1, "no preflight while the provider waits");
  assert.equal(harness.scheduler.snapshot().consecutiveFailures, 1);
});

test("R22 a usage wait takes priority over the daily limit, which applies again afterwards", async (t) => {
  const gate = fakeGate();
  const harness = usageHarness(t, { gate, maxRunsPerDay: 1 });
  harness.scheduler.start();
  await harness.scheduler.execute();
  assert.equal(harness.scheduler.snapshot().runCountToday, 1);

  const resumeAt = harness.now() + 2 * HOUR_MS;
  gate.set({ provider: "codex", resumeAt, retryAtKnown: true });
  const waiting = await harness.scheduler.execute();
  assert.equal(waiting.reason, "usage_limited");
  assert.equal(harness.scheduler.snapshot().nextRunAt, resumeAt);

  gate.set(null);
  const limited = await harness.scheduler.execute();
  assert.equal(limited.reason, "daily_limit");
  assert.equal(harness.scheduler.snapshot().nextRunAt, Date.UTC(2026, 11, 2, 0, 0, 0));
  assert.equal(harness.runCalls.length, 1);
});

test("R23 a far retry time rolls forward every 24 hours without runs, then resumes at retryAt + 2 minutes", async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 1, 0, 0);
  let current = startAt;
  const usagePaths = resolvePaths(fs.mkdtempSync(path.join(os.tmpdir(), "labs-automation-usage-store-")));
  t.after(() => fs.rmSync(usagePaths.privateRoot, { recursive: true, force: true }));
  fs.mkdirSync(usagePaths.runtimeDir, { recursive: true, mode: 0o700 });
  const store = createUsageStore({ paths: usagePaths, now: () => current, log: { warn() {} } });
  const retryAt = startAt + 3 * 24 * HOUR_MS + 30 * 60_000;
  store.recordLimited("codex", { patternId: "claude.usage_limit.epoch", retryAt });

  const harness = usageHarness(t, { gate: store, startAt });
  const sync = () => { current = harness.now(); };
  harness.scheduler.start();
  const result = await harness.scheduler.execute();
  assert.equal(result.reason, "usage_limited");
  const wakes = [harness.scheduler.snapshot().nextRunAt];
  for (let day = 0; day < 3; day += 1) {
    harness.setNow(wakes.at(-1));
    sync();
    await harness.fire();
    wakes.push(harness.scheduler.snapshot().nextRunAt);
  }
  assert.deepEqual(wakes, [
    startAt + 24 * HOUR_MS,
    startAt + 48 * HOUR_MS,
    startAt + 72 * HOUR_MS,
    retryAt + 2 * 60_000,
  ]);
  const snapshot = harness.scheduler.snapshot();
  assert.equal(harness.runCalls.length, 0, "no run, preflight or provider spawn while waiting");
  assert.equal(snapshot.runCountToday, 0);
  assert.equal(snapshot.consecutiveFailures, 0);

  harness.setNow(retryAt + 2 * 60_000);
  sync();
  await harness.fire();
  assert.equal(harness.runCalls.length, 1, "runs once the wait is over");
});

test("R23b a restarted scheduler keeps waiting on the persisted usage state", async (t) => {
  const startAt = Date.UTC(2026, 11, 1, 1, 0, 0);
  const usagePaths = resolvePaths(fs.mkdtempSync(path.join(os.tmpdir(), "labs-automation-usage-restart-")));
  t.after(() => fs.rmSync(usagePaths.privateRoot, { recursive: true, force: true }));
  fs.mkdirSync(usagePaths.runtimeDir, { recursive: true, mode: 0o700 });
  createUsageStore({ paths: usagePaths, now: () => startAt, log: { warn() {} } })
    .recordLimited("codex", { patternId: "codex.usage_limit.try_again_at", retryAt: null });
  const reloaded = createUsageStore({ paths: usagePaths, now: () => startAt + 60_000, log: { warn() {} } });
  const harness = usageHarness(t, { gate: reloaded, startAt: startAt + 60_000 });
  harness.scheduler.start();
  const result = await harness.scheduler.execute();
  assert.equal(result.reason, "usage_limited");
  assert.equal(harness.scheduler.snapshot().nextRunAt, startAt + 15 * 60_000);
  assert.equal(harness.runCalls.length, 0);
  assert.equal(harness.scheduler.snapshot().runCountToday, 0);
});

// ── G1-A1 provider-commit charging and skipped/blocked outcomes ──────────────

const makeScheduler = (paths, { run, gate = null, maxRunsPerDay = 24, startAt = Date.UTC(2026, 11, 2, 1, 0, 0), logs = [] } = {}) => {
  let current = startAt;
  const timers = [];
  const runCalls = [];
  const scheduler = createResearchAutomation({
    config: { enabled: true, intervalMinutes: 60, maxRunsPerDay, maxConsecutiveFailures: 3, runOnStart: false },
    paths,
    researcherId: "researcher-1",
    run: async (ctx) => {
      runCalls.push(ctx);
      return run ? run(ctx) : { taskId: null };
    },
    now: () => current,
    setTimer: (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimer: () => {},
    log: { warn: (line) => logs.push(String(line)) },
    usageGate: gate,
    providerId: gate ? "codex" : null,
  });
  return {
    scheduler,
    runCalls,
    timers,
    logs,
    now: () => current,
    advance: (ms) => { current += ms; },
  };
};

const tmpPaths = (t) => {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-automation-g1-"));
  t.after(() => {
    fs.chmodSync(path.join(privateRoot), 0o700);
    fs.rmSync(privateRoot, { recursive: true, force: true });
  });
  const paths = resolvePaths(privateRoot);
  fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  return paths;
};

const readState = (paths) => JSON.parse(fs.readFileSync(paths.automationStateFile, "utf8"));
const deferredSignal = () => {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
};
const charged = (code) => async ({ chargeProviderRun }) => {
  chargeProviderRun();
  throw Object.assign(new Error(code), { code });
};

test("G1-A1 a skip charges nothing and keeps the previous error, failures and enabled", async (t) => {
  const paths = tmpPaths(t);
  let mode = "fail";
  const h = makeScheduler(paths, {
    run: async (ctx) => {
      if (mode === "fail") return charged("provider_failed")(ctx);
      return { outcome: "skipped", code: "cveh_next_unchanged", overrideIgnored: true };
    },
  });
  h.scheduler.start();
  await assert.rejects(() => h.scheduler.execute(), { code: "provider_failed" });
  const before = h.scheduler.snapshot();
  assert.equal(before.runCountToday, 1);

  mode = "skip";
  h.advance(5_000);
  const result = await h.scheduler.execute();
  assert.equal(result.accepted, true);
  assert.equal(result.outcome, "skipped");
  const after = h.scheduler.snapshot();
  assert.equal(after.runCountToday, 1, "skip charges nothing");
  assert.equal(after.consecutiveFailures, 1);
  assert.deepEqual(after.lastError, before.lastError, "skip keeps the previous error");
  assert.equal(after.enabled, true);
  assert.deepEqual(after.lastSkip, { code: "cveh_next_unchanged", at: h.now(), overrideIgnored: true });
  assert.equal(after.lastRunAt, h.now());
  assert.equal(after.lastCompletedAt, h.now());
  assert.equal(after.nextRunAt, h.now() + 3_600_000, "skip schedules the regular interval");
});

test("G1-A1 blocked pauses without charging, survives restart and only setEnabled(true) clears it", async (t) => {
  const paths = tmpPaths(t);
  let outcome = "blocked";
  const runImpl = async () => (outcome === "blocked"
    ? { outcome: "blocked", code: "cveh_status_stale", statusUpdatedAt: 1_700_000_000_000 }
    : { taskId: "task-x" });
  const h = makeScheduler(paths, { run: runImpl });
  h.scheduler.start();
  const result = await h.scheduler.execute();
  assert.equal(result.outcome, "blocked");
  const blocked = h.scheduler.snapshot();
  assert.equal(blocked.enabled, false);
  assert.equal(blocked.status, "paused");
  assert.equal(blocked.nextRunAt, null);
  assert.equal(readState(paths).nextRunAt, null, "finally keeps the paused schedule");
  assert.equal(blocked.runCountToday, 0);
  assert.equal(blocked.consecutiveFailures, 0);
  assert.deepEqual(blocked.lastError, { code: "cveh_status_stale", at: h.now() });
  assert.deepEqual(blocked.blocked, { code: "cveh_status_stale", at: h.now(), statusUpdatedAt: 1_700_000_000_000 });

  const rejected = await h.scheduler.execute();
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "blocked");
  assert.equal(h.runCalls.length, 1, "blocked execute never calls run");

  // Restart: a new instance on the same state stays blocked and schedules nothing.
  h.scheduler.stop();
  const restarted = makeScheduler(paths, { run: runImpl });
  restarted.scheduler.start();
  assert.equal(restarted.timers.length, 0);
  assert.equal(restarted.scheduler.snapshot().enabled, false);
  assert.deepEqual(restarted.scheduler.snapshot().blocked, blocked.blocked);
  assert.equal((await restarted.scheduler.execute()).reason, "blocked");

  const resumed = restarted.scheduler.setEnabled(true);
  assert.equal(resumed.blocked, null);
  assert.equal(resumed.lastError, null);
  assert.equal(resumed.consecutiveFailures, 0);
  assert.equal(resumed.enabled, true);
  assert.notEqual(resumed.nextRunAt, null);

  // Still stale: blocked again.
  assert.equal((await restarted.scheduler.execute()).outcome, "blocked");
  assert.equal(restarted.scheduler.snapshot().enabled, false);
  outcome = "completed";
  restarted.scheduler.setEnabled(true);
  assert.equal((await restarted.scheduler.execute()).outcome, "completed");
  restarted.scheduler.stop();
});

test("G1-A1 setEnabled(true) keeps lastSkip", async (t) => {
  const paths = tmpPaths(t);
  const h = makeScheduler(paths, { run: async () => ({ outcome: "skipped", code: "cveh_next_unchanged" }) });
  h.scheduler.start();
  await h.scheduler.execute();
  h.scheduler.setEnabled(false);
  const resumed = h.scheduler.setEnabled(true);
  assert.equal(resumed.lastSkip.code, "cveh_next_unchanged");
  h.scheduler.stop();
});

test("G1-A1 chargeProviderRun counts once, repeats without counting and refuses after the attempt", async (t) => {
  const paths = tmpPaths(t);
  let late = null;
  const answers = [];
  const savedCounts = [];
  const h = makeScheduler(paths, {
    run: async ({ chargeProviderRun, attemptId }) => {
      late = chargeProviderRun;
      answers.push(chargeProviderRun(), chargeProviderRun());
      assert.equal(typeof attemptId, "string");
      savedCounts.push(readState(paths).runCountToday);
      return { taskId: "task-1" };
    },
  });
  h.scheduler.start();
  await h.scheduler.execute();
  assert.deepEqual(answers, [true, true]);
  assert.equal(h.scheduler.snapshot().runCountToday, 1);
  assert.equal(late(), false, "a late call after the attempt ended");
  assert.equal(h.scheduler.snapshot().runCountToday, 1);
  assert.equal(h.logs.length, 0);
  await h.scheduler.execute();
  assert.deepEqual(savedCounts, [1, 2], "each charge is saved before the provider starts");
  assert.notEqual(h.runCalls[0].attemptId, h.runCalls[1].attemptId);
  assert.equal(JSON.stringify(readState(paths)).includes(h.runCalls[0].attemptId), false, "attemptId is not stored");
  h.scheduler.stop();
});

test("G1-A1 failures before a charge count 0 runs; failures after a charge count 1", async (t) => {
  const paths = tmpPaths(t);
  let mode = "preflight";
  const h = makeScheduler(paths, {
    run: async (ctx) => {
      if (mode === "preflight") throw Object.assign(new Error("x"), { code: "cveh_status_failed" });
      return charged("exit_nonzero")(ctx);
    },
  });
  h.scheduler.start();
  await assert.rejects(() => h.scheduler.execute(), { code: "cveh_status_failed" });
  assert.equal(h.scheduler.snapshot().runCountToday, 0, "a preflight failure is not a provider run");
  assert.equal(h.scheduler.snapshot().consecutiveFailures, 1, "but it still counts as a failure (D4)");
  mode = "provider";
  await assert.rejects(() => h.scheduler.execute(), { code: "exit_nonzero" });
  assert.equal(h.scheduler.snapshot().runCountToday, 1);
  assert.equal(h.scheduler.snapshot().consecutiveFailures, 2);
  h.scheduler.stop();
});

test("G1-A1 a crash before the charge leaves 0 runs; after the charge leaves 1", async (t) => {
  const paths = tmpPaths(t);
  const gate = deferredSignal();
  const chargeNow = deferredSignal();
  const h = makeScheduler(paths, {
    run: async ({ chargeProviderRun }) => {
      await chargeNow.promise;
      chargeProviderRun();
      await gate.promise;
      return { taskId: "task-1" };
    },
  });
  h.scheduler.start();
  const pending = h.scheduler.execute();
  await new Promise((resolve) => setImmediate(resolve));
  // "Crash" view: a fresh instance reads the persisted state mid-attempt.
  assert.equal(makeScheduler(paths).scheduler.snapshot().runCountToday, 0);
  assert.equal(readState(paths).lastRunAt, h.now(), "the attempt start is recorded");
  chargeNow.release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(makeScheduler(paths).scheduler.snapshot().runCountToday, 1);
  gate.release();
  await pending;
  h.scheduler.stop();
});

test("G1-A1 trusted usage limits are net zero whether or not the run was charged", async (t) => {
  for (const chargeFirst of [true, false]) {
    const paths = tmpPaths(t);
    const h = makeScheduler(paths, {
      run: async ({ chargeProviderRun }) => {
        if (chargeFirst) chargeProviderRun();
        throw Object.assign(new Error("limit"), { code: "usage_limited", usage: { provider: "codex", escalated: false } });
      },
    });
    h.scheduler.start();
    await assert.rejects(() => h.scheduler.execute(), { code: "usage_limited" });
    const snapshot = h.scheduler.snapshot();
    assert.equal(snapshot.runCountToday, 0, `chargeFirst=${chargeFirst}`);
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.enabled, true);
    assert.equal(snapshot.lastError.code, "usage_limited");
    h.scheduler.stop();
  }
  const paths = tmpPaths(t);
  const escalated = makeScheduler(paths, {
    run: async ({ chargeProviderRun }) => {
      chargeProviderRun();
      throw Object.assign(new Error("limit"), { code: "usage_limited", usage: { provider: "codex", escalated: true } });
    },
  });
  escalated.scheduler.start();
  await assert.rejects(() => escalated.scheduler.execute());
  assert.equal(escalated.scheduler.snapshot().runCountToday, 1);
  assert.equal(escalated.scheduler.snapshot().consecutiveFailures, 1);
  escalated.scheduler.stop();
});

test("G1-A1 a charge that cannot be saved fails closed and is undone", async (t) => {
  const paths = tmpPaths(t);
  let chargeError = null;
  const h = makeScheduler(paths, {
    run: async ({ chargeProviderRun }) => {
      fs.chmodSync(paths.runtimeDir, 0o500);
      try {
        chargeProviderRun();
      } catch (error) {
        chargeError = error;
        throw error;
      } finally {
        fs.chmodSync(paths.runtimeDir, 0o700);
      }
      assert.fail("the provider must not start");
    },
  });
  h.scheduler.start();
  await assert.rejects(() => h.scheduler.execute(), { code: "automation_charge_failed" });
  assert.equal(chargeError.code, "automation_charge_failed");
  assert.equal(h.scheduler.snapshot().runCountToday, 0);
  assert.equal(readState(paths).runCountToday, 0);
  assert.equal(h.scheduler.snapshot().consecutiveFailures, 1);
  h.scheduler.stop();
});

test("G1-A1 compatibility: an uncharged completion counts once; contract slips are logged by code", async (t) => {
  const paths = tmpPaths(t);
  let result = { taskId: "task-legacy" };
  let chargeIt = false;
  const h = makeScheduler(paths, {
    run: async ({ chargeProviderRun }) => {
      if (chargeIt) chargeProviderRun();
      return result;
    },
  });
  h.scheduler.start();
  await h.scheduler.execute();
  assert.equal(h.scheduler.snapshot().runCountToday, 1);
  assert.equal(h.scheduler.snapshot().lastTaskId, "task-legacy");
  assert.deepEqual(h.logs, ["[labs-runtime] automation completion counted code=automation_uncharged_completion"]);

  chargeIt = true;
  result = { outcome: "completed", taskId: "task-2" };
  await h.scheduler.execute();
  assert.equal(h.scheduler.snapshot().runCountToday, 2);
  assert.equal(h.logs.length, 1, "a charged completion is not double counted");

  result = { outcome: "skipped", code: "cveh_next_unchanged" };
  await h.scheduler.execute();
  assert.equal(h.scheduler.snapshot().runCountToday, 3, "a charge is never refunded by a skip");
  assert.match(h.logs.at(-1), /code=automation_outcome_after_charge outcome=skipped/);

  chargeIt = false;
  result = { outcome: "mystery" };
  await assert.rejects(() => h.scheduler.execute(), { code: "automation_bad_outcome" });
  h.scheduler.stop();
});

test("G1-A1 malformed optional v1 fields read as null and never re-enable automation", (t) => {
  const paths = tmpPaths(t);
  fs.writeFileSync(paths.automationStateFile, JSON.stringify({
    version: 1,
    enabled: false,
    lastSkip: { code: 5, at: "x" },
    blocked: "yes",
  }), { mode: 0o600 });
  const h = makeScheduler(paths);
  const snapshot = h.scheduler.snapshot();
  assert.equal(snapshot.lastSkip, null);
  assert.equal(snapshot.blocked, null);
  assert.equal(snapshot.enabled, false);

  fs.writeFileSync(paths.automationStateFile, JSON.stringify({ version: 1, enabled: true }), { mode: 0o600 });
  const plain = makeScheduler(paths).scheduler.snapshot();
  assert.equal(plain.lastSkip, null);
  assert.equal(plain.blocked, null);

  fs.writeFileSync(paths.automationStateFile, JSON.stringify({
    version: 1,
    enabled: false,
    blocked: { code: "task_history_unreadable", at: 1_700_000_000_000 },
  }), { mode: 0o600 });
  const blocked = makeScheduler(paths).scheduler.snapshot();
  assert.deepEqual(blocked.blocked, { code: "task_history_unreadable", at: 1_700_000_000_000 });
});

test("G1-A1 the daily limit counts charged runs only", async (t) => {
  const paths = tmpPaths(t);
  let skip = true;
  const h = makeScheduler(paths, {
    maxRunsPerDay: 2,
    run: async ({ chargeProviderRun }) => {
      if (skip) return { outcome: "skipped", code: "cveh_next_unchanged" };
      chargeProviderRun();
      return { outcome: "completed", taskId: "task" };
    },
  });
  h.scheduler.start();
  for (let i = 0; i < 3; i += 1) assert.equal((await h.scheduler.execute()).outcome, "skipped");
  assert.equal(h.scheduler.snapshot().runCountToday, 0);
  skip = false;
  await h.scheduler.execute();
  await h.scheduler.execute();
  assert.equal(h.scheduler.snapshot().runCountToday, 2);
  assert.equal((await h.scheduler.execute()).reason, "daily_limit");
  assert.equal(h.runCalls.length, 5);
  h.scheduler.stop();
});

test("G1-A1 override is passed to run in memory only", async (t) => {
  const paths = tmpPaths(t);
  const override = { allowSameNext: true, expectedNextSha256: "abcdef0123456789" };
  const h = makeScheduler(paths, { run: async () => ({ outcome: "skipped", code: "cveh_next_unchanged" }) });
  h.scheduler.start();
  await h.scheduler.execute({ override });
  assert.equal(h.runCalls[0].override, override);
  await h.scheduler.execute();
  assert.equal(h.runCalls[1].override, undefined, "an override never carries over");
  const saved = fs.readFileSync(paths.automationStateFile, "utf8");
  assert.equal(saved.includes("allowSameNext"), false);
  assert.equal(saved.includes("abcdef0123456789"), false);
  h.scheduler.stop();
});
