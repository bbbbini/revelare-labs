"use strict";

// Single-writer lock for the Labs Runtime private state directory.
//
// Scope: processes on the same host, user and PID namespace (a local machine
// or a single container). Multi-replica or shared-volume deployments need an
// orchestrator lease instead and are out of scope.
//
// Rules:
// - The lock is created as a complete file (exclusive temp file + link), so a
//   half-written lock never exists at the lock path.
// - The only automatic stale-reclaim evidence is kill(pid, 0) === ESRCH on the
//   same hostname. Live, EPERM, unknown or unsafe states are never renamed or
//   unlinked (fail closed). bootTimeMs is diagnostic only.
// - Release and reclaim verify identity (dev, ino, nonce, pid) before rename
//   and again after rename, and unlink only when both checks match.
// - The lock holds no secrets: no token, environment or prompt data.

const crypto = require("node:crypto");
const nodeFs = require("node:fs");
const os = require("node:os");

const { assertOutsideRepo } = require("./config");

const LOCK_VERSION = 1;
const MAX_LOCK_BYTES = 4096;
const RECLAIM_GUARD_STALE_MS = 5_000;
const MAX_IMMEDIATE_RETRIES = 10;
const DEFAULT_WAIT_MS = 15_000;
const DEFAULT_INTERVAL_MS = 250;

class RuntimeLockError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const lockError = (code, message) => new RuntimeLockError(code, message);

const defaultRegisterExit = (handler) => {
  process.once("exit", handler);
  return () => process.off("exit", handler);
};

const createRuntimeLock = ({
  lockFile,
  runtimeDir,
  repoRoot,
  kind = "managed",
  port = null,
  fs = nodeFs,
  pid = process.pid,
  hostname = os.hostname(),
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  kill = (target, signal) => process.kill(target, signal),
  now = Date.now,
  uptime = os.uptime,
  randomUUID = crypto.randomUUID,
  registerExit = defaultRegisterExit,
} = {}) => {
  if (!lockFile || !runtimeDir) throw new TypeError("lockFile and runtimeDir are required.");
  const { O_CREAT, O_EXCL, O_WRONLY, O_RDONLY, O_NOFOLLOW } = nodeFs.constants;
  const nonce = randomUUID();
  const guardFile = `${lockFile}.reclaim`;
  let identity = null;
  let unregisterExit = null;

  const checkPath = (target) => assertOutsideRepo(target, repoRoot);

  const ensureSafeDir = () => {
    checkPath(runtimeDir);
    checkPath(lockFile);
    let stat;
    try {
      stat = fs.lstatSync(runtimeDir);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        throw lockError("runtime_lock_permission", "The runtime directory cannot be inspected.");
      }
      throw lockError("runtime_lock_unsafe", "The runtime directory is missing.");
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw lockError("runtime_lock_unsafe", "The runtime directory must be a real directory.");
    }
    if (uid !== null && stat.uid !== uid) {
      throw lockError("runtime_lock_unsafe", "The runtime directory is owned by another user.");
    }
    if ((stat.mode & 0o022) !== 0) {
      throw lockError("runtime_lock_unsafe", "The runtime directory is writable by other users.");
    }
  };

  // Reads a lock-like file without following symlinks. Returns null when the
  // file is missing, { raced: true } when it was replaced while being read,
  // and { creating: true } for the normal link-then-unlink window.
  const readRecord = (file) => {
    let fd;
    try {
      fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (error?.code === "ELOOP" || error?.code === "EMLINK") {
        throw lockError("runtime_lock_unsafe", "The runtime lock is a symbolic link.");
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        throw lockError("runtime_lock_permission", "The runtime lock cannot be read.");
      }
      throw error;
    }
    try {
      const opened = fs.fstatSync(fd);
      let linked;
      try {
        linked = fs.lstatSync(file);
      } catch (error) {
        if (error?.code === "ENOENT") return { raced: true };
        throw error;
      }
      if (linked.isSymbolicLink()) {
        throw lockError("runtime_lock_unsafe", "The runtime lock is a symbolic link.");
      }
      if (linked.dev !== opened.dev || linked.ino !== opened.ino) return { raced: true };
      if (!opened.isFile()) {
        throw lockError("runtime_lock_unsafe", "The runtime lock is not a regular file.");
      }
      if (uid !== null && opened.uid !== uid) {
        throw lockError("runtime_lock_unsafe", "The runtime lock is owned by another user.");
      }
      if ((opened.mode & 0o777) !== 0o600) {
        throw lockError("runtime_lock_unsafe", "The runtime lock must have mode 0600.");
      }
      if (opened.nlink > 2) {
        throw lockError("runtime_lock_unsafe", "The runtime lock has unexpected hard links.");
      }
      if (opened.size > MAX_LOCK_BYTES) {
        throw lockError("runtime_lock_corrupt", "The runtime lock is too large.");
      }
      const buffer = Buffer.alloc(MAX_LOCK_BYTES + 1);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length > MAX_LOCK_BYTES) {
        throw lockError("runtime_lock_corrupt", "The runtime lock is too large.");
      }
      let record;
      try {
        record = JSON.parse(buffer.subarray(0, length).toString("utf8"));
      } catch {
        throw lockError("runtime_lock_corrupt", "The runtime lock is not valid JSON.");
      }
      const valid = record && typeof record === "object" && !Array.isArray(record) &&
        record.version === LOCK_VERSION &&
        Number.isInteger(record.pid) && record.pid > 0 &&
        typeof record.nonce === "string" && record.nonce.length > 0 &&
        typeof record.hostname === "string" &&
        Number.isFinite(record.startedAt);
      if (!valid) throw lockError("runtime_lock_corrupt", "The runtime lock is missing fields.");
      return {
        dev: opened.dev,
        ino: opened.ino,
        creating: opened.nlink === 2,
        record,
      };
    } finally {
      fs.closeSync(fd);
    }
  };

  // Only ESRCH on the same host proves the owner is gone.
  const ownerState = (record) => {
    if (record.hostname !== hostname) {
      throw lockError(
        "runtime_lock_foreign_host",
        "The runtime lock belongs to another host; shared private volumes are not supported.",
      );
    }
    try {
      kill(record.pid, 0);
      return "live";
    } catch (error) {
      if (error?.code === "EPERM") return "live";
      if (error?.code === "ESRCH") return "dead";
      throw lockError("runtime_lock_uncertain", "The runtime lock owner could not be checked.");
    }
  };

  const buildRecord = () => ({
    version: LOCK_VERSION,
    pid,
    nonce,
    hostname,
    bootTimeMs: Math.round((now() - uptime() * 1000) / 1000) * 1000,
    startedAt: now(),
    kind,
    port,
  });

  // Exclusive temp file + link: the target only ever appears complete.
  const createExclusive = (target, record) => {
    const tmp = `${target}.${nonce}.tmp`;
    checkPath(tmp);
    const fd = fs.openSync(tmp, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    try {
      try {
        fs.writeSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.linkSync(tmp, target);
      } catch (error) {
        if (error?.code === "EEXIST") return null;
        throw error;
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    const created = readRecord(target);
    if (!created || created.raced || created.record.nonce !== nonce) {
      throw lockError("runtime_lock_identity_changed", "The runtime lock changed while it was created.");
    }
    return { dev: created.dev, ino: created.ino, nonce, pid };
  };

  const sameIdentity = (read, expected) =>
    Boolean(read) && !read.raced &&
    read.dev === expected.dev && read.ino === expected.ino &&
    read.record.nonce === expected.nonce && read.record.pid === expected.pid;

  // Verify → rename → verify again → unlink. Nothing is renamed unless the
  // first check matches, and nothing is unlinked unless the second matches.
  const retireFile = (file, expected, suffix) => {
    const before = readRecord(file);
    if (!before) return "missing";
    if (before.raced || before.creating || !sameIdentity(before, expected)) return "mismatch";
    const retired = `${file}.${suffix}-${nonce}`;
    checkPath(retired);
    try {
      fs.renameSync(file, retired);
    } catch (error) {
      if (error?.code === "ENOENT") return "missing";
      throw error;
    }
    if (!sameIdentity(readRecord(retired), expected)) return "changed";
    fs.unlinkSync(retired);
    return "removed";
  };

  const reclaimStale = (observed) => {
    const guard = createExclusive(guardFile, buildRecord());
    if (!guard) {
      const current = readRecord(guardFile);
      if (!current || current.raced) return { status: "retry" };
      if (current.creating) return { status: "held", reason: "reclaim_in_progress" };
      if (ownerState(current.record) === "dead" &&
        now() - current.record.startedAt > RECLAIM_GUARD_STALE_MS) {
        throw lockError(
          "runtime_lock_reclaim_stuck",
          "A stale lock reclaim did not finish. Check the runtime directory manually.",
        );
      }
      return { status: "held", reason: "reclaim_in_progress" };
    }
    try {
      const before = readRecord(lockFile);
      if (!before || before.raced) return { status: "retry" };
      if (before.creating) return { status: "held", reason: "creating" };
      if (before.record.nonce !== observed.record.nonce ||
        before.dev !== observed.dev || before.ino !== observed.ino) {
        return { status: "retry" };
      }
      if (ownerState(before.record) !== "dead") return { status: "held", reason: "live" };
      const expected = { dev: before.dev, ino: before.ino, nonce: before.record.nonce, pid: before.record.pid };
      const outcome = retireFile(lockFile, expected, "stale");
      if (outcome === "changed") {
        throw lockError(
          "runtime_lock_identity_changed",
          "The runtime lock changed during stale reclaim; it was left in place.",
        );
      }
      return { status: "retry" };
    } finally {
      retireFile(guardFile, guard, "release");
    }
  };

  const releaseSync = () => {
    if (!identity) return { released: false, reason: "not_owned" };
    const held = identity;
    identity = null;
    unregisterExit?.();
    unregisterExit = null;
    let outcome;
    try {
      outcome = retireFile(lockFile, held, "release");
    } catch (error) {
      return { released: false, reason: error?.code ?? "release_failed" };
    }
    if (outcome === "removed") return { released: true };
    return {
      released: false,
      reason: outcome === "changed" ? "runtime_lock_identity_changed" : outcome,
    };
  };

  // One acquisition step. Returns acquired | held | retry, or throws a
  // fail-closed RuntimeLockError. Callers loop with a bounded deadline.
  const tryAcquire = () => {
    if (identity) throw lockError("runtime_lock_reentrant", "The runtime lock is already held.");
    ensureSafeDir();
    const created = createExclusive(lockFile, buildRecord());
    if (created) {
      identity = created;
      unregisterExit = registerExit(() => releaseSync());
      return { status: "acquired" };
    }
    const current = readRecord(lockFile);
    if (!current || current.raced) return { status: "retry" };
    if (current.record.nonce === nonce) {
      throw lockError("runtime_lock_reentrant", "The runtime lock has this process's nonce.");
    }
    if (current.creating) return { status: "held", reason: "creating", pid: current.record.pid };
    const state = ownerState(current.record);
    if (state === "live") return { status: "held", reason: "live", pid: current.record.pid };
    return reclaimStale(current);
  };

  return {
    nonce,
    tryAcquire,
    release: releaseSync,
    isHeld: () => identity !== null,
  };
};

// Shared startup decision for managed and standalone runtimes:
// acquire → re-probe → own, or join a healthy owner within a bounded wait.
const acquireRuntimeOwnership = async ({
  lock,
  probe,
  isPortOpen = async () => false,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  waitMs = DEFAULT_WAIT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
}) => {
  const deadline = now() + waitMs;
  let immediateRetries = 0;
  for (;;) {
    const step = lock.tryAcquire();
    if (step.status === "acquired") {
      let healthy = false;
      let portOpen = false;
      try {
        healthy = await probe();
        if (!healthy) portOpen = await isPortOpen();
      } catch (error) {
        lock.release();
        throw error;
      }
      if (healthy) {
        lock.release();
        return { mode: "existing" };
      }
      if (portOpen) {
        lock.release();
        throw lockError(
          "runtime_port_unhealthy",
          "The runtime port is in use but did not pass the health check.",
        );
      }
      return { mode: "owner" };
    }
    if (step.status === "held" && await probe()) return { mode: "existing" };
    if (now() >= deadline) {
      throw lockError(
        "runtime_lock_busy",
        `The Labs Runtime lock is held${step.pid ? ` by pid ${step.pid}` : ""} and no healthy runtime answered in time.`,
      );
    }
    if (step.status === "retry" && immediateRetries < MAX_IMMEDIATE_RETRIES) {
      immediateRetries += 1;
      continue;
    }
    immediateRetries = 0;
    await sleep(intervalMs);
  }
};

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_WAIT_MS,
  LOCK_VERSION,
  MAX_LOCK_BYTES,
  RECLAIM_GUARD_STALE_MS,
  RuntimeLockError,
  acquireRuntimeOwnership,
  createRuntimeLock,
};
