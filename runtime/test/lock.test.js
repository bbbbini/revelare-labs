"use strict";

// Deterministic unit tests for the Labs Runtime single-writer lock. Each test
// uses its own temporary runtime directory; process liveness, hostname, clock
// and uptime are injected, so no real process is signalled and nothing sleeps.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  RECLAIM_GUARD_STALE_MS,
  acquireRuntimeOwnership,
  createRuntimeLock,
} = require("../lock");

const HOST = "test-host";
const DEAD_PID = 424_242;
const LIVE_PID = 424_243;
const EPERM_PID = 424_244;
const LOCK_KEYS = ["bootTimeMs", "hostname", "kind", "nonce", "pid", "port", "startedAt", "version"];

const makeDir = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "labs-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  return { root, runtimeDir, lockFile: path.join(runtimeDir, "runtime.lock") };
};

const fakeKill = (pid) => {
  if (pid === DEAD_PID) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  if (pid === EPERM_PID) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  return true;
};

// Wraps fs to record rename/unlink calls and run a hook before a rename.
const recordingFs = ({ beforeRename } = {}) => {
  const calls = { rename: [], unlink: [] };
  const wrapped = {
    ...fs,
    renameSync(from, to) {
      calls.rename.push([path.basename(from), path.basename(to)]);
      beforeRename?.(from, to);
      return fs.renameSync(from, to);
    },
    unlinkSync(target) {
      calls.unlink.push(path.basename(target));
      return fs.unlinkSync(target);
    },
  };
  return { fs: wrapped, calls };
};

const makeLock = (dir, overrides = {}) =>
  createRuntimeLock({
    lockFile: dir.lockFile,
    runtimeDir: dir.runtimeDir,
    hostname: HOST,
    kill: fakeKill,
    registerExit: () => () => {},
    ...overrides,
  });

const lockRecord = (overrides = {}) => ({
  version: 1,
  pid: LIVE_PID,
  nonce: `nonce-${Math.random().toString(16).slice(2)}`,
  hostname: HOST,
  bootTimeMs: 1_700_000_000_000,
  startedAt: 1_700_000_100_000,
  kind: "managed",
  port: 7999,
  ...overrides,
});

const writeLockFile = (file, content, mode = 0o600) => {
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
  fs.chmodSync(file, mode);
  return fs.statSync(file).ino;
};

const acquireWithin = (lock, attempts = 3) => {
  let step;
  for (let i = 0; i < attempts; i += 1) {
    step = lock.tryAcquire();
    if (step.status !== "retry") return step;
  }
  return step;
};

test("acquire creates a complete 0600 lock without secrets or temp files", (t) => {
  const dir = makeDir(t);
  fs.writeFileSync(path.join(dir.runtimeDir, "token"), "token-value-that-must-not-leak", { mode: 0o600 });
  const lock = makeLock(dir, { kind: "standalone", port: 7999 });

  assert.deepEqual(lock.tryAcquire(), { status: "acquired" });

  const stat = fs.lstatSync(dir.lockFile);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(stat.nlink, 1);
  const raw = fs.readFileSync(dir.lockFile, "utf8");
  const record = JSON.parse(raw);
  assert.deepEqual(Object.keys(record).sort(), LOCK_KEYS);
  assert.equal(record.pid, process.pid);
  assert.equal(record.hostname, HOST);
  assert.equal(record.kind, "standalone");
  assert.equal(record.nonce, lock.nonce);
  assert.equal(raw.includes("token-value-that-must-not-leak"), false);
  assert.deepEqual(fs.readdirSync(dir.runtimeDir).sort(), ["runtime.lock", "token"]);
});

test("a second lock with another nonce sees the live owner as held", (t) => {
  const dir = makeDir(t);
  const owner = makeLock(dir);
  assert.equal(owner.tryAcquire().status, "acquired");
  const other = makeLock(dir);
  const step = other.tryAcquire();
  assert.equal(step.status, "held");
  assert.equal(step.reason, "live");
  assert.equal(other.isHeld(), false);
});

test("an ESRCH owner is reclaimed and leaves no stale or guard files", (t) => {
  const dir = makeDir(t);
  writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID }));
  const lock = makeLock(dir);
  assert.equal(acquireWithin(lock).status, "acquired");
  assert.deepEqual(fs.readdirSync(dir.runtimeDir), ["runtime.lock"]);
  assert.equal(JSON.parse(fs.readFileSync(dir.lockFile, "utf8")).nonce, lock.nonce);
});

test("bootTime never authorizes a reclaim: live and EPERM owners stay held even after clock jumps", async (t) => {
  for (const pid of [LIVE_PID, EPERM_PID]) {
    for (const jumpMs of [0, 6 * 3_600_000, -6 * 3_600_000]) {
      const dir = makeDir(t);
      const ino = writeLockFile(dir.lockFile, lockRecord({ pid, bootTimeMs: 1_000 }));
      const recorder = recordingFs();
      let clock = 1_800_000_000_000 + jumpMs;
      const lock = makeLock(dir, {
        fs: recorder.fs,
        now: () => clock,
        uptime: () => 5,
      });

      const step = lock.tryAcquire();
      assert.equal(step.status, "held", `pid=${pid} jump=${jumpMs}`);

      await assert.rejects(
        acquireRuntimeOwnership({
          lock,
          probe: async () => false,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          waitMs: 1_000,
          intervalMs: 250,
        }),
        { code: "runtime_lock_busy" },
      );

      assert.deepEqual(recorder.calls.rename, []);
      assert.deepEqual(recorder.calls.unlink.filter((name) => name === "runtime.lock"), []);
      assert.equal(fs.statSync(dir.lockFile).ino, ino);
    }
  }
});

test("an old bootTime with an ESRCH owner is reclaimed", (t) => {
  const dir = makeDir(t);
  writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID, bootTimeMs: 1_000 }));
  const lock = makeLock(dir);
  assert.equal(acquireWithin(lock).status, "acquired");
});

test("corrupt, empty and oversized locks fail closed and are preserved", (t) => {
  for (const content of ["{", "", JSON.stringify({ ...lockRecord(), pad: "x".repeat(5_000) }), JSON.stringify({ version: 1 })]) {
    const dir = makeDir(t);
    writeLockFile(dir.lockFile, content);
    assert.throws(() => makeLock(dir).tryAcquire(), { code: "runtime_lock_corrupt" });
    assert.equal(fs.readFileSync(dir.lockFile, "utf8"), content);
  }
});

test("symlinks, loose modes and extra hard links are unsafe; a fresh link is still being created", (t) => {
  {
    const dir = makeDir(t);
    const target = path.join(dir.root, "elsewhere.json");
    writeLockFile(target, lockRecord());
    fs.symlinkSync(target, dir.lockFile);
    assert.throws(() => makeLock(dir).tryAcquire(), { code: "runtime_lock_unsafe" });
    assert.equal(fs.lstatSync(dir.lockFile).isSymbolicLink(), true);
  }
  {
    const dir = makeDir(t);
    const linkedDir = path.join(dir.root, "linked-runtime");
    fs.symlinkSync(dir.runtimeDir, linkedDir);
    const lock = createRuntimeLock({
      lockFile: path.join(linkedDir, "runtime.lock"),
      runtimeDir: linkedDir,
      hostname: HOST,
      kill: fakeKill,
      registerExit: () => () => {},
    });
    assert.throws(() => lock.tryAcquire(), { code: "runtime_lock_unsafe" });
    assert.deepEqual(fs.readdirSync(dir.runtimeDir), []);
  }
  {
    const dir = makeDir(t);
    writeLockFile(dir.lockFile, lockRecord(), 0o644);
    assert.throws(() => makeLock(dir).tryAcquire(), { code: "runtime_lock_unsafe" });
    assert.equal(fs.existsSync(dir.lockFile), true);
  }
  {
    const dir = makeDir(t);
    writeLockFile(dir.lockFile, lockRecord());
    fs.linkSync(dir.lockFile, path.join(dir.root, "extra-1"));
    fs.linkSync(dir.lockFile, path.join(dir.root, "extra-2"));
    assert.throws(() => makeLock(dir).tryAcquire(), { code: "runtime_lock_unsafe" });
  }
  {
    const dir = makeDir(t);
    writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID }));
    fs.linkSync(dir.lockFile, path.join(dir.root, "creating-tmp"));
    const recorder = recordingFs();
    const step = makeLock(dir, { fs: recorder.fs }).tryAcquire();
    assert.equal(step.status, "held");
    assert.equal(step.reason, "creating");
    assert.deepEqual(recorder.calls.rename, []);
  }
});

test("a lock from another hostname fails closed and is preserved", (t) => {
  const dir = makeDir(t);
  const ino = writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID, hostname: "other-host" }));
  assert.throws(() => makeLock(dir).tryAcquire(), { code: "runtime_lock_foreign_host" });
  assert.equal(fs.statSync(dir.lockFile).ino, ino);
});

test("the owner releases its lock once; repeated release is a no-op", (t) => {
  const dir = makeDir(t);
  const lock = makeLock(dir);
  assert.equal(lock.tryAcquire().status, "acquired");
  assert.deepEqual(lock.release(), { released: true });
  assert.deepEqual(fs.readdirSync(dir.runtimeDir), []);
  assert.deepEqual(lock.release(), { released: false, reason: "not_owned" });
});

test("non-owners and mismatched identities never rename the lock", (t) => {
  const dir = makeDir(t);
  const owner = makeLock(dir);
  assert.equal(owner.tryAcquire().status, "acquired");

  const outsiderRecorder = recordingFs();
  const outsider = makeLock(dir, { fs: outsiderRecorder.fs });
  assert.deepEqual(outsider.release(), { released: false, reason: "not_owned" });
  assert.deepEqual(outsiderRecorder.calls.rename, []);

  // Replace the owner's lock with someone else's: the pre-check must refuse.
  fs.unlinkSync(dir.lockFile);
  const foreignIno = writeLockFile(dir.lockFile, lockRecord());
  const ownerRecorder = recordingFs();
  const tracked = makeLock(dir, { fs: ownerRecorder.fs });
  assert.equal(tracked.tryAcquire().status, "held");
  assert.deepEqual(owner.release(), { released: false, reason: "mismatch" });
  assert.deepEqual(ownerRecorder.calls.rename, []);
  assert.equal(fs.statSync(dir.lockFile).ino, foreignIno);
});

test("a lock replaced between the pre-check and rename is never unlinked", (t) => {
  const dir = makeDir(t);
  const stale = lockRecord({ pid: DEAD_PID });
  writeLockFile(dir.lockFile, stale);
  const recorder = recordingFs({
    beforeRename: (from, to) => {
      if (from === dir.lockFile && to.includes(".stale-")) {
        fs.unlinkSync(dir.lockFile);
        writeLockFile(dir.lockFile, stale);
      }
    },
  });
  const lock = makeLock(dir, { fs: recorder.fs });
  assert.throws(() => lock.tryAcquire(), { code: "runtime_lock_identity_changed" });
  assert.deepEqual(recorder.calls.unlink.filter((name) => name.includes(".stale-")), []);
  const leftover = fs.readdirSync(dir.runtimeDir).filter((name) => name.includes(".stale-"));
  assert.equal(leftover.length, 1);
  assert.equal(fs.existsSync(`${dir.lockFile}.reclaim`), false);
});

test("a lock that disappears during reclaim restarts acquisition", (t) => {
  const dir = makeDir(t);
  writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID }));
  const recorder = recordingFs({
    beforeRename: (from, to) => {
      if (from === dir.lockFile && to.includes(".stale-")) fs.unlinkSync(dir.lockFile);
    },
  });
  const lock = makeLock(dir, { fs: recorder.fs });
  assert.equal(lock.tryAcquire().status, "retry");
  assert.equal(lock.tryAcquire().status, "acquired");
  assert.deepEqual(fs.readdirSync(dir.runtimeDir), ["runtime.lock"]);
});

test("a reclaim guard serializes reclaimers and a dead old guard fails closed", (t) => {
  {
    const dir = makeDir(t);
    const lockIno = writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID }));
    writeLockFile(`${dir.lockFile}.reclaim`, lockRecord({ pid: LIVE_PID }));
    const recorder = recordingFs();
    const step = makeLock(dir, { fs: recorder.fs }).tryAcquire();
    assert.equal(step.status, "held");
    assert.equal(step.reason, "reclaim_in_progress");
    assert.deepEqual(recorder.calls.rename, []);
    assert.equal(fs.statSync(dir.lockFile).ino, lockIno);
  }
  {
    const dir = makeDir(t);
    writeLockFile(dir.lockFile, lockRecord({ pid: DEAD_PID }));
    const now = 1_800_000_000_000;
    const guardIno = writeLockFile(
      `${dir.lockFile}.reclaim`,
      lockRecord({ pid: DEAD_PID, startedAt: now - RECLAIM_GUARD_STALE_MS - 1_000 }),
    );
    const recorder = recordingFs();
    assert.throws(
      () => makeLock(dir, { fs: recorder.fs, now: () => now }).tryAcquire(),
      { code: "runtime_lock_reclaim_stuck" },
    );
    assert.deepEqual(recorder.calls.rename, []);
    assert.equal(fs.statSync(`${dir.lockFile}.reclaim`).ino, guardIno);
    assert.equal(fs.existsSync(dir.lockFile), true);
  }
});

test("an unknown kill error is uncertain and fails closed", (t) => {
  const dir = makeDir(t);
  writeLockFile(dir.lockFile, lockRecord());
  const lock = makeLock(dir, {
    kill: () => {
      throw Object.assign(new Error("odd"), { code: "EINVAL" });
    },
  });
  assert.throws(() => lock.tryAcquire(), { code: "runtime_lock_uncertain" });
  assert.equal(fs.existsSync(dir.lockFile), true);
});

test("ownership joins a healthy runtime after acquiring and releases the lock", async (t) => {
  const dir = makeDir(t);
  const lock = makeLock(dir);
  const result = await acquireRuntimeOwnership({ lock, probe: async () => true });
  assert.deepEqual(result, { mode: "existing" });
  assert.equal(fs.existsSync(dir.lockFile), false);
});
