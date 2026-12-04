"use strict";

// Persistent, single-researcher automation scheduler for the private Labs
// Runtime. It never performs project work itself; every run is sent through
// the same authenticated chat/task path used by an operator request.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { assertOutsideRepo } = require("./config");

const VERSION = 1;
const START_DELAY_MS = 1_000;

const codedError = (code, message) => Object.assign(new Error(message), { code });

const safeCode = (value) => {
  const code = typeof value === "string" ? value.trim().slice(0, 100) : "";
  return code || null;
};

// Optional state v1 fields. Anything malformed reads as null; it never changes
// `enabled`, so a damaged file cannot re-enable automation.
const parseLastSkip = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const code = safeCode(value.code);
  if (!code || !Number.isFinite(value.at)) return null;
  return {
    code,
    at: value.at,
    ...(typeof value.overrideIgnored === "boolean" ? { overrideIgnored: value.overrideIgnored } : {}),
  };
};

const parseBlocked = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const code = safeCode(value.code);
  if (!code || !Number.isFinite(value.at)) return null;
  return {
    code,
    at: value.at,
    ...(Number.isFinite(value.statusUpdatedAt) ? { statusUpdatedAt: value.statusUpdatedAt } : {}),
  };
};

const dayKey = (timestamp) => new Date(timestamp).toISOString().slice(0, 10);

const nextUtcDay = (timestamp) => {
  const next = new Date(timestamp);
  next.setUTCHours(24, 0, 0, 0);
  return next.getTime();
};

const readPersisted = (file) => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
};

const createResearchAutomation = ({
  config,
  paths,
  researcherId,
  run,
  repoRoot,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  randomUUID = crypto.randomUUID,
  log = console,
  // Optional provider usage gate ({ waitInfo(providerId) }). While it reports a
  // wait, no run starts: no run count, failure, preflight or provider spawn.
  usageGate = null,
  providerId = null,
} = {}) => {
  const stateFile = paths.automationStateFile;
  assertOutsideRepo(stateFile, repoRoot);
  const persisted = readPersisted(stateFile);
  const intervalMs = config.intervalMinutes * 60_000;
  const initialDay = dayKey(now());
  let state = {
    version: VERSION,
    researcherId,
    enabled: typeof persisted?.enabled === "boolean" ? persisted.enabled : config.enabled,
    day: persisted?.day === initialDay ? initialDay : initialDay,
    runCountToday: persisted?.day === initialDay && Number.isInteger(persisted?.runCountToday)
      ? Math.max(0, persisted.runCountToday)
      : 0,
    consecutiveFailures: Number.isInteger(persisted?.consecutiveFailures)
      ? Math.max(0, persisted.consecutiveFailures)
      : 0,
    lastRunAt: Number.isFinite(persisted?.lastRunAt) ? persisted.lastRunAt : null,
    lastCompletedAt: Number.isFinite(persisted?.lastCompletedAt) ? persisted.lastCompletedAt : null,
    lastTaskId: typeof persisted?.lastTaskId === "string" ? persisted.lastTaskId : null,
    nextRunAt: Number.isFinite(persisted?.nextRunAt) ? persisted.nextRunAt : null,
    lastError: persisted?.lastError && typeof persisted.lastError === "object"
      ? {
          code: String(persisted.lastError.code || "automation_failed").slice(0, 100),
          at: Number.isFinite(persisted.lastError.at) ? persisted.lastError.at : null,
        }
      : null,
    lastSkip: parseLastSkip(persisted?.lastSkip),
    blocked: parseBlocked(persisted?.blocked),
  };
  let timer = null;
  let started = false;
  let running = false;

  const writeState = () => {
    assertOutsideRepo(stateFile, repoRoot);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
    assertOutsideRepo(tmp, repoRoot);
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, stateFile);
  };

  const resetDayIfNeeded = () => {
    const currentDay = dayKey(now());
    if (state.day === currentDay) return;
    state = { ...state, day: currentDay, runCountToday: 0 };
  };

  const usageWait = () => {
    if (!usageGate || !providerId) return null;
    try {
      return usageGate.waitInfo(providerId) ?? null;
    } catch {
      return null;
    }
  };

  const snapshot = () => {
    resetDayIfNeeded();
    const wait = usageWait();
    return {
      ...(usageGate
        ? {
            usageWait: wait
              ? { provider: wait.provider, resumeAt: wait.resumeAt, retryAtKnown: wait.retryAtKnown }
              : null,
          }
        : {}),
      enabled: state.enabled,
      status: running ? "running" : state.enabled ? "scheduled" : "paused",
      intervalMinutes: config.intervalMinutes,
      maxRunsPerDay: config.maxRunsPerDay,
      maxConsecutiveFailures: config.maxConsecutiveFailures,
      runCountToday: state.runCountToday,
      consecutiveFailures: state.consecutiveFailures,
      nextRunAt: state.enabled ? state.nextRunAt : null,
      lastRunAt: state.lastRunAt,
      lastCompletedAt: state.lastCompletedAt,
      lastTaskId: state.lastTaskId,
      lastError: state.lastError,
      lastSkip: state.lastSkip,
      blocked: state.blocked,
    };
  };

  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const scheduleAt = (timestamp) => {
    cancelTimer();
    state.nextRunAt = timestamp;
    writeState();
    if (!started || !state.enabled) return;
    const delay = Math.max(0, Math.min(timestamp - now(), 2_147_000_000));
    timer = setTimer(() => {
      timer = null;
      void execute().catch((error) => {
        log.warn(`[labs-runtime] automation execution failed code=${error?.code ?? "unknown"}`);
      });
    }, delay);
  };

  const scheduleNext = () => {
    resetDayIfNeeded();
    if (!state.enabled) {
      state.nextRunAt = null;
      writeState();
      return;
    }
    // The only place that picks the next wake: a usage resume time while the
    // provider waits, otherwise the daily limit or the regular interval.
    const wait = usageWait();
    const target = wait
      ? wait.resumeAt
      : state.runCountToday >= config.maxRunsPerDay
        ? nextUtcDay(now())
        : now() + intervalMs;
    scheduleAt(target);
  };

  // runCountToday counts committed provider invocations only. run(ctx) calls
  // ctx.chargeProviderRun() right before spawning the provider; skipped,
  // blocked and pre-provider failures are never charged, even across a crash.
  const execute = async ({ override } = {}) => {
    resetDayIfNeeded();
    if (running) return { accepted: false, reason: "already_running", automation: snapshot() };
    // Blocked automation waits for a person (setEnabled(true)); nothing runs.
    if (state.blocked) return { accepted: false, reason: "blocked", automation: snapshot() };
    const wait = usageWait();
    if (wait) {
      scheduleNext();
      return { accepted: false, reason: "usage_limited", resumeAt: wait.resumeAt, automation: snapshot() };
    }
    if (state.runCountToday >= config.maxRunsPerDay) {
      scheduleNext();
      return { accepted: false, reason: "daily_limit", automation: snapshot() };
    }
    cancelTimer();
    running = true;
    const attempt = { id: randomUUID(), active: true, charged: false };
    // lastRunAt is the attempt start; lastError is kept until an outcome
    // replaces it (a skip must not erase the previous error).
    state = { ...state, nextRunAt: null, lastRunAt: now() };
    writeState();

    // Called once by the server right before the provider is spawned. A
    // repeated call does not count again; a call after the attempt ended
    // returns false and the caller must not spawn. A failed save is undone and
    // fails closed (automation_charge_failed), so nothing is spawned.
    const chargeProviderRun = () => {
      if (!attempt.active) return false;
      if (attempt.charged) return true;
      resetDayIfNeeded();
      state = { ...state, runCountToday: state.runCountToday + 1 };
      try {
        writeState();
      } catch {
        state = { ...state, runCountToday: Math.max(0, state.runCountToday - 1) };
        throw codedError("automation_charge_failed", "The automatic run could not be recorded.");
      }
      attempt.charged = true;
      return true;
    };

    try {
      const result = await run({ attemptId: attempt.id, chargeProviderRun, override });
      const outcome = result?.outcome ?? "completed";
      if (outcome === "skipped" || outcome === "blocked") {
        const code = safeCode(result.code) ?? `automation_${outcome}`;
        if (attempt.charged) {
          log.warn(`[labs-runtime] automation outcome after charge code=automation_outcome_after_charge outcome=${outcome}`);
        }
        const at = now();
        state = outcome === "skipped"
          ? {
              ...state,
              lastCompletedAt: at,
              lastSkip: {
                code,
                at,
                ...(typeof result.overrideIgnored === "boolean" ? { overrideIgnored: result.overrideIgnored } : {}),
              },
            }
          : {
              ...state,
              enabled: false,
              lastCompletedAt: at,
              lastError: { code, at },
              blocked: {
                code,
                at,
                ...(Number.isFinite(result.statusUpdatedAt) ? { statusUpdatedAt: result.statusUpdatedAt } : {}),
              },
            };
        return { accepted: true, outcome, code, automation: snapshot() };
      }
      if (outcome !== "completed") {
        throw codedError("automation_bad_outcome", "The automatic run returned an unknown outcome.");
      }
      if (!attempt.charged) {
        // Compatibility with a server that does not charge yet: a completed
        // run is counted once at completion.
        resetDayIfNeeded();
        state = { ...state, runCountToday: state.runCountToday + 1 };
        log.warn("[labs-runtime] automation completion counted code=automation_uncharged_completion");
      }
      state = {
        ...state,
        lastCompletedAt: now(),
        lastTaskId: typeof result?.taskId === "string" ? result.taskId : state.lastTaskId,
        consecutiveFailures: 0,
        lastError: null,
      };
      return { accepted: true, outcome: "completed", taskId: state.lastTaskId, automation: snapshot() };
    } catch (error) {
      if (error?.code === "usage_limited" && !error.usage?.escalated) {
        // A trusted usage limit is not a failure: a charged run is refunded
        // (net 0), an uncharged one stays 0. Failures and enabled are kept;
        // finally schedules the resume time.
        state = {
          ...state,
          runCountToday: attempt.charged ? Math.max(0, state.runCountToday - 1) : state.runCountToday,
          lastCompletedAt: now(),
          lastError: { code: "usage_limited", at: now() },
        };
        throw error;
      }
      const consecutiveFailures = state.consecutiveFailures + 1;
      state = {
        ...state,
        enabled: consecutiveFailures >= config.maxConsecutiveFailures
          ? false
          : state.enabled,
        lastCompletedAt: now(),
        consecutiveFailures,
        lastError: {
          code: String(error?.code || "automation_failed").slice(0, 100),
          at: now(),
        },
      };
      throw error;
    } finally {
      // The single place that ends an attempt and picks the next wake.
      attempt.active = false;
      running = false;
      scheduleNext();
    }
  };

  const setEnabled = (enabled) => {
    state.enabled = Boolean(enabled);
    if (state.enabled) {
      // Only a person re-enables; this also clears a blocked state. lastSkip
      // is informational and kept.
      state.consecutiveFailures = 0;
      state.lastError = null;
      state.blocked = null;
    }
    if (!state.enabled) {
      cancelTimer();
      state.nextRunAt = null;
      writeState();
    } else {
      scheduleNext();
    }
    return snapshot();
  };

  const start = () => {
    if (started) return snapshot();
    started = true;
    resetDayIfNeeded();
    if (!state.enabled) {
      writeState();
      return snapshot();
    }
    if (config.runOnStart && !state.lastRunAt) {
      scheduleAt(now() + START_DELAY_MS);
    } else if (state.nextRunAt) {
      scheduleAt(Math.max(now() + 50, state.nextRunAt));
    } else {
      scheduleNext();
    }
    return snapshot();
  };

  const stop = () => {
    started = false;
    cancelTimer();
  };

  return { execute, setEnabled, snapshot, start, stop, stateFile };
};

module.exports = { createResearchAutomation, dayKey, nextUtcDay };
