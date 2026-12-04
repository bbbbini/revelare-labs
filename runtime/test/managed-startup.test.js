"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createRuntimeLock } = require("../lock");
const {
  includeLoopbackAllowlist,
  isEnabled,
  startManagedLabsRuntime,
} = require("../../server/labs-runtime-manager");

const quietLog = { info() {}, warn() {}, error() {} };

// A unique private runtime directory per test; never the real private folder.
const makeRuntimeDir = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "labs-managed-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  return runtimeDir;
};

const makeConfig = (runtimeDir) => ({
  host: "127.0.0.1",
  port: 7770,
  token: "secret",
  paths: {
    tokenFile: path.join(runtimeDir, "token"),
    runtimeDir,
    lockFile: path.join(runtimeDir, "runtime.lock"),
  },
});

// Locks created by the manager never register process exit hooks in tests.
const testLock = (options) => createRuntimeLock({ ...options, registerExit: () => () => {} });

// Deterministic time: sleep advances a fake clock and yields to other tasks.
const fakeClock = () => {
  let current = 1_000_000;
  return {
    now: () => current,
    sleep: async (ms) => {
      current += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
};

class FakeRuntimeServer extends EventEmitter {
  constructor({ failWith = null, onListening = () => {} } = {}) {
    super();
    this.listening = false;
    this.failWith = failWith;
    this.onListening = onListening;
  }
  listen() {
    if (this.failWith) {
      queueMicrotask(() => this.emit("error", this.failWith));
      return;
    }
    this.listening = true;
    this.onListening();
    queueMicrotask(() => this.emit("listening"));
  }
  unref() {}
  close(callback) {
    this.listening = false;
    callback();
  }
}

test("managed Labs Runtime is enabled by default and supports an explicit opt-out", () => {
  assert.equal(isEnabled({}), true);
  assert.equal(isEnabled({ LABS_RUNTIME_AUTOSTART: "true" }), true);
  assert.equal(isEnabled({ LABS_RUNTIME_AUTOSTART: "false" }), false);
  assert.equal(isEnabled({ LABS_RUNTIME_AUTOSTART: "0" }), false);
});

test("managed Labs Runtime adds only the required loopback host", () => {
  const env = { CUSTOM_RUNTIME_ALLOWLIST: "runtime.example,127.0.0.1" };
  includeLoopbackAllowlist(env);
  assert.equal(env.CUSTOM_RUNTIME_ALLOWLIST, "runtime.example,127.0.0.1");

  const empty = {};
  includeLoopbackAllowlist(empty);
  assert.equal(empty.CUSTOM_RUNTIME_ALLOWLIST, "127.0.0.1");
});

test("managed Labs Runtime initializes private state, configures the proxy, and listens", async (t) => {
  const env = {};
  const calls = [];
  class FakeServer extends EventEmitter {
    constructor() {
      super();
      this.listening = false;
      this.unrefCalled = false;
    }
    listen(port, host) {
      calls.push(["listen", port, host]);
      this.listening = true;
      queueMicrotask(() => this.emit("listening"));
    }
    unref() {
      this.unrefCalled = true;
    }
    close(callback) {
      this.listening = false;
      callback();
    }
  }
  const server = new FakeServer();
  const config = makeConfig(makeRuntimeDir(t));

  const managed = await startManagedLabsRuntime({
    env,
    log: quietLog,
    initPrivateImpl: () => calls.push(["init"]),
    loadConfigImpl: () => config,
    probeImpl: async () => false,
    portCheckImpl: async () => false,
    createLockImpl: testLock,
    createRuntimeServerImpl: (received, options) => {
      assert.equal(received, config);
      assert.equal(options.env, env);
      return server;
    },
  });

  assert.equal(managed.mode, "managed");
  assert.deepEqual(calls, [["init"], ["listen", 7770, "127.0.0.1"]]);
  assert.equal(server.unrefCalled, true);
  assert.equal(env.CUSTOM_RUNTIME_ALLOWLIST, "127.0.0.1");
  assert.equal(env.CUSTOM_RUNTIME_TOKEN_FILE, config.paths.tokenFile);
  assert.equal(fs.existsSync(config.paths.lockFile), true);
  await managed.close();
  assert.equal(server.listening, false);
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("managed Labs Runtime reuses a healthy existing process", async () => {
  let created = false;
  const result = await startManagedLabsRuntime({
    env: {},
    log: quietLog,
    initPrivateImpl: () => {},
    loadConfigImpl: () => ({
      host: "127.0.0.1",
      port: 7770,
      token: "secret",
      paths: { tokenFile: "/private/runtime/token" },
    }),
    probeImpl: async () => true,
    createRuntimeServerImpl: () => {
      created = true;
    },
  });

  assert.equal(result.mode, "existing");
  assert.equal(created, false);
});

const managedOptions = (config, overrides = {}) => ({
  env: {},
  log: quietLog,
  initPrivateImpl: () => {},
  loadConfigImpl: () => config,
  portCheckImpl: async () => false,
  createLockImpl: testLock,
  ...overrides,
});

test("managed Labs Runtime does not touch the lock when a healthy runtime answers first", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  let lockCreated = false;
  const result = await startManagedLabsRuntime(managedOptions(config, {
    probeImpl: async () => true,
    createLockImpl: (options) => {
      lockCreated = true;
      return testLock(options);
    },
    createRuntimeServerImpl: () => assert.fail("must not create a runtime"),
  }));
  assert.equal(result.mode, "existing");
  assert.equal(lockCreated, false);
  assert.deepEqual(fs.readdirSync(config.paths.runtimeDir), []);
});

test("managed Labs Runtime joins a runtime that becomes healthy right after the lock is acquired", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const answers = [false, true];
  const result = await startManagedLabsRuntime(managedOptions(config, {
    probeImpl: async () => answers.shift(),
    createRuntimeServerImpl: () => assert.fail("must not create a runtime"),
  }));
  assert.equal(result.mode, "existing");
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("two concurrent managed cold starts create exactly one runtime", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const clock = fakeClock();
  let healthy = false;
  let created = 0;
  const options = managedOptions(config, {
    probeImpl: async () => healthy,
    sleepImpl: clock.sleep,
    nowImpl: clock.now,
    createRuntimeServerImpl: () => {
      created += 1;
      return new FakeRuntimeServer({ onListening: () => { healthy = true; } });
    },
  });

  const results = await Promise.all([
    startManagedLabsRuntime(options),
    startManagedLabsRuntime(options),
  ]);

  assert.equal(created, 1);
  assert.deepEqual(results.map((result) => result.mode).sort(), ["existing", "managed"]);
  const owner = results.find((result) => result.mode === "managed");
  assert.equal(fs.existsSync(config.paths.lockFile), true);
  await owner.close();
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("managed Labs Runtime creates the runtime only after it owns the lock", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const order = [];
  const managed = await startManagedLabsRuntime(managedOptions(config, {
    probeImpl: async () => false,
    createLockImpl: (options) => {
      const lock = testLock(options);
      return {
        ...lock,
        tryAcquire: () => {
          const step = lock.tryAcquire();
          order.push(`acquire:${step.status}`);
          return step;
        },
      };
    },
    createRuntimeServerImpl: () => {
      const record = JSON.parse(fs.readFileSync(config.paths.lockFile, "utf8"));
      assert.equal(record.pid, process.pid);
      assert.equal(record.kind, "managed");
      order.push("create");
      return new FakeRuntimeServer();
    },
  }));
  assert.deepEqual(order, ["acquire:acquired", "create"]);
  await managed.close();
});

test("managed Labs Runtime fails closed with runtime_lock_busy when a live owner never becomes healthy", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const holder = testLock({
    lockFile: config.paths.lockFile,
    runtimeDir: config.paths.runtimeDir,
  });
  assert.equal(holder.tryAcquire().status, "acquired");
  const before = fs.statSync(config.paths.lockFile);
  const clock = fakeClock();
  let created = 0;

  await assert.rejects(
    startManagedLabsRuntime(managedOptions(config, {
      probeImpl: async () => false,
      sleepImpl: clock.sleep,
      nowImpl: clock.now,
      lockWaitMs: 2_000,
      lockIntervalMs: 250,
      createRuntimeServerImpl: () => {
        created += 1;
      },
    })),
    { code: "runtime_lock_busy" },
  );

  assert.equal(created, 0);
  const after = fs.statSync(config.paths.lockFile);
  assert.equal(after.ino, before.ino);
  assert.equal(holder.release().released, true);
});

test("managed Labs Runtime releases the lock when listening fails", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const failure = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  await assert.rejects(
    startManagedLabsRuntime(managedOptions(config, {
      probeImpl: async () => false,
      createRuntimeServerImpl: () => new FakeRuntimeServer({ failWith: failure }),
    })),
    { code: "runtime_port_in_use" },
  );
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("managed Labs Runtime refuses to start when the port is open but unhealthy", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  await assert.rejects(
    startManagedLabsRuntime(managedOptions(config, {
      probeImpl: async () => false,
      portCheckImpl: async () => true,
      createRuntimeServerImpl: () => assert.fail("must not create a runtime"),
    })),
    { code: "runtime_port_unhealthy" },
  );
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("managed Labs Runtime close stops the server and releases the lock", async (t) => {
  const config = makeConfig(makeRuntimeDir(t));
  const server = new FakeRuntimeServer();
  const managed = await startManagedLabsRuntime(managedOptions(config, {
    probeImpl: async () => false,
    createRuntimeServerImpl: () => server,
  }));
  assert.equal(server.listening, true);
  await managed.close();
  await managed.close();
  assert.equal(server.listening, false);
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});
