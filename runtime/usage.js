"use strict";

// Subscription usage-limit detection and per-provider waiting for the Labs
// Runtime.
//
// Contract:
// - Classification only looks at CLI control output: Claude stderr, and Codex
//   `error` / `turn.failed` control events plus stderr. Model output (Claude
//   stdout, Codex agent messages and the final message) is never an input.
// - An unrecognized failure stays `exit_nonzero` (fail-open). Raw text, its
//   fingerprint and account details are never stored or logged; only
//   provider, code, patternId and retry times are kept.
// - Only a non-escalated `usage_limited` makes a provider wait. Repeated
//   limits without a known retry time escalate after 6 detections or 12 hours,
//   after which the same failure is reported as a plain `exit_nonzero`.

const crypto = require("node:crypto");
const nodeFs = require("node:fs");
const path = require("node:path");

const { assertOutsideRepo } = require("./config");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const KNOWN_RETRY_MARGIN_MS = 2 * MINUTE_MS;
const MAX_RECHECK_MS = 24 * HOUR_MS;
const MIN_WAIT_MS = MINUTE_MS;
const UNKNOWN_BACKOFF_MINUTES = [15, 30, 60, 120, 240];
const ESCALATE_AFTER_DETECTIONS = 6;
const ESCALATE_AFTER_MS = 12 * HOUR_MS;
const MAX_CONTROL_MESSAGE_CHARS = 1_024;
const STATE_VERSION = 1;

// Next occurrence of a local wall-clock time; an already-passed time means the
// next day.
const nextLocalTime = (hour24, minute, now) => {
  const target = new Date(now);
  target.setHours(hour24, minute, 0, 0);
  if (target.getTime() <= now) target.setDate(target.getDate() + 1);
  return target.getTime();
};

const parseClock = (text, now) => {
  const match = /^\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b/i.exec(String(text ?? ""));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const hour24 = (hour % 12) + (match[3].toLowerCase() === "p" ? 12 : 0);
  return nextLocalTime(hour24, minute, now);
};

// Pattern table. Each entry matches one line exactly (anchored) and yields a
// retry time or null. The vendor wording is not yet confirmed against a real
// exhausted session; a mismatch simply leaves the error as exit_nonzero.
const USAGE_PATTERNS = {
  codex: [
    {
      id: "codex.usage_limit.try_again_at",
      line: /^\s*You['’]ve hit your usage limit\b.*$/im,
      retryAt: (line, now) => {
        const match = /try again at\s+(\d{1,2}:\d{2}\s*[AP]\.?M\.?)/i.exec(line);
        return match ? parseClock(match[1], now) : null;
      },
    },
  ],
  claude: [
    {
      id: "claude.usage_limit.epoch",
      line: /^\s*Claude AI usage limit reached\|(\d{9,11})\s*$/m,
      retryAt: (line) => {
        const seconds = Number(/\|(\d{9,11})\s*$/.exec(line)?.[1]);
        return Number.isFinite(seconds) ? seconds * 1000 : null;
      },
    },
    {
      id: "claude.usage_limit.resets",
      line: /^\s*(?:5-hour|weekly|usage) limit reached\b.*$/im,
      retryAt: (line, now) => {
        const match = /\bresets?\s+(?:at\s+)?(.+)$/i.exec(line);
        return match ? parseClock(match[1], now) : null;
      },
    },
  ],
};

// Returns { provider, patternId, retryAt } or null. Inputs are discarded by
// the caller right after this call.
const classifyUsageLimit = ({ providerId, stderrTail = "", controlMessage = "", now = Date.now() } = {}) => {
  const patterns = USAGE_PATTERNS[providerId];
  if (!patterns) return null;
  const sources = providerId === "codex"
    ? [String(controlMessage ?? "").slice(-MAX_CONTROL_MESSAGE_CHARS), String(stderrTail ?? "")]
    : [String(stderrTail ?? "")];
  for (const source of sources) {
    if (!source) continue;
    for (const pattern of patterns) {
      const line = pattern.line.exec(source)?.[0];
      if (!line) continue;
      const retryAt = pattern.retryAt(line, now);
      return {
        provider: providerId,
        patternId: pattern.id,
        retryAt: Number.isFinite(retryAt) ? retryAt : null,
      };
    }
  }
  return null;
};

const codedError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

const retryAfterSeconds = (resumeAt, now = Date.now()) =>
  Math.min(86_400, Math.max(1, Math.ceil((resumeAt - now) / 1000)));

const isFiniteOrNull = (value) => value === null || Number.isFinite(value);

const validEntry = (entry) =>
  entry && typeof entry === "object" && !Array.isArray(entry) &&
  entry.code === "usage_limited" &&
  typeof entry.patternId === "string" &&
  Number.isFinite(entry.detectedAt) &&
  typeof entry.retryAtKnown === "boolean" &&
  isFiniteOrNull(entry.retryAt) &&
  Number.isFinite(entry.resumeAt) &&
  typeof entry.escalated === "boolean" &&
  (entry.unconfirmedLimit === null || (
    entry.unconfirmedLimit && typeof entry.unconfirmedLimit === "object" &&
    Number.isFinite(entry.unconfirmedLimit.since) &&
    Number.isInteger(entry.unconfirmedLimit.detections)
  ));

const createUsageStore = ({
  paths,
  repoRoot,
  now = Date.now,
  log = console,
  fs = nodeFs,
  randomUUID = crypto.randomUUID,
} = {}) => {
  const file = path.join(paths.runtimeDir, "usage-state.json");
  assertOutsideRepo(file, repoRoot);

  const load = () => {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return {};
      log.warn("[labs-runtime] usage state ignored code=usage_state_corrupt");
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      const providers = parsed?.version === STATE_VERSION ? parsed.providers : null;
      if (!providers || typeof providers !== "object" || Array.isArray(providers) ||
        !Object.values(providers).every(validEntry)) {
        throw new Error("invalid");
      }
      return { ...providers };
    } catch {
      // Fail-open: never block on an unreadable state. Only the code is logged.
      log.warn("[labs-runtime] usage state ignored code=usage_state_corrupt");
      return {};
    }
  };

  let providers = load();

  // In-memory state stays authoritative for this process if the write fails;
  // a failed write is logged by code only and never changes a job's outcome.
  const persist = () => {
    try {
      assertOutsideRepo(file, repoRoot);
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      assertOutsideRepo(tmp, repoRoot);
      fs.writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, providers }), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
    } catch {
      log.warn("[labs-runtime] usage state not saved code=usage_state_write_failed");
    }
  };

  // Current wait for a provider, or null. Known retry times wait until
  // retryAt + 2 minutes but are re-checked at most every 24 hours (rolled
  // forward on each call, without calling the provider).
  const waitInfo = (providerId) => {
    const entry = providers[providerId];
    if (!entry || entry.escalated) return null;
    const current = now();
    const until = entry.retryAtKnown ? entry.retryAt + KNOWN_RETRY_MARGIN_MS : entry.resumeAt;
    if (current >= until) return null;
    return {
      provider: providerId,
      resumeAt: Math.max(current + 1, Math.min(until, current + MAX_RECHECK_MS)),
      retryAt: entry.retryAtKnown ? entry.retryAt : null,
      retryAtKnown: entry.retryAtKnown,
    };
  };

  const limitedError = (providerId, info, patternId = null) =>
    codedError(
      "usage_limited",
      `${providerId} usage limit reached; retry after ${new Date(info.resumeAt).toISOString()}.`,
      {
        usage: {
          provider: providerId,
          patternId,
          retryAt: info.retryAt,
          retryAtKnown: info.retryAtKnown,
          resumeAt: info.resumeAt,
          escalated: false,
        },
      },
    );

  // Throws usage_limited (unique code, never "aborted") while waiting.
  const assertReady = (providerId) => {
    const info = waitInfo(providerId);
    if (!info) return;
    const error = limitedError(providerId, info, providers[providerId]?.patternId ?? null);
    error.usage.gated = true;
    throw error;
  };

  const recordLimited = (providerId, detection = {}) => {
    const current = now();
    const previous = providers[providerId] ?? null;
    const retryAt = Number.isFinite(detection.retryAt) ? detection.retryAt : null;
    const known = retryAt !== null && retryAt > current;
    const priorUnconfirmed = previous?.unconfirmedLimit ?? null;
    // Exact future retry times are exempt from escalation until they pass.
    const escalated = !known && Boolean(
      previous?.escalated ||
      (priorUnconfirmed && (
        priorUnconfirmed.detections >= ESCALATE_AFTER_DETECTIONS ||
        current - priorUnconfirmed.since >= ESCALATE_AFTER_MS
      )),
    );
    const unconfirmedLimit = known
      ? priorUnconfirmed
      : {
          since: priorUnconfirmed?.since ?? current,
          detections: (priorUnconfirmed?.detections ?? 0) + 1,
        };
    let resumeAt;
    if (known) {
      resumeAt = retryAt + KNOWN_RETRY_MARGIN_MS;
    } else {
      const step = Math.min(unconfirmedLimit.detections - 1, UNKNOWN_BACKOFF_MINUTES.length - 1);
      resumeAt = current + Math.max(MIN_WAIT_MS, UNKNOWN_BACKOFF_MINUTES[step] * MINUTE_MS);
    }
    providers[providerId] = {
      code: "usage_limited",
      patternId: typeof detection.patternId === "string" ? detection.patternId.slice(0, 80) : "unknown",
      detectedAt: current,
      retryAtKnown: known,
      retryAt: known ? retryAt : null,
      resumeAt,
      unconfirmedLimit,
      escalated,
    };
    persist();
    return { escalated, info: waitInfo(providerId) };
  };

  const recordSuccess = (providerId) => {
    if (!providers[providerId]) return;
    delete providers[providerId];
    persist();
  };

  // Maps a provider failure to the error the caller should see. A
  // non-escalated limit becomes a waiting usage_limited error; an escalated
  // one is reported as a plain exit_nonzero. Other errors pass through.
  const settleFailure = (providerId, error) => {
    if (error?.code !== "usage_limited" || !error.usage || error.usage.gated) return error;
    const { escalated, info } = recordLimited(providerId, error.usage);
    log.warn(
      `[labs-runtime] provider usage limit provider=${providerId} code=usage_limited ` +
      `patternId=${providers[providerId].patternId} escalated=${escalated}`,
    );
    if (escalated || !info) {
      return codedError("exit_nonzero", `${providerId} exited with a non-zero status.`);
    }
    return limitedError(providerId, info, providers[providerId].patternId);
  };

  return { assertReady, file, recordLimited, recordSuccess, settleFailure, waitInfo };
};

module.exports = {
  ESCALATE_AFTER_DETECTIONS,
  ESCALATE_AFTER_MS,
  KNOWN_RETRY_MARGIN_MS,
  MAX_RECHECK_MS,
  UNKNOWN_BACKOFF_MINUTES,
  USAGE_PATTERNS,
  classifyUsageLimit,
  createUsageStore,
  retryAfterSeconds,
};
