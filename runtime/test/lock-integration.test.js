"use strict";

// Integration tests with real standalone runtime processes. Every test uses a
// fresh temporary LABS_PRIVATE_DIR and an OS-assigned free port, never the
// operator's private folder or the default runtime port. No chat request is
// sent, so no AI CLI is ever started.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { initPrivate } = require("../init-private");
const { loadConfig } = require("../config");
const { createResearchTaskStore } = require("../tasks");

const SERVER_SCRIPT = path.resolve(__dirname, "..", "server.js");
const STARTUP_LIMIT_MS = 15_000;

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const setupPrivate = async (t) => {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "labs-lock-it-"));
  const port = await freePort();
  const env = { ...process.env, LABS_PRIVATE_DIR: privateRoot, LABS_RUNTIME_PORT: String(port) };
  delete env.LABS_PROVIDER;
  initPrivate(env);
  const config = loadConfig(env);
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
      }
    }
    fs.rmSync(privateRoot, { recursive: true, force: true });
    assert.equal(fs.existsSync(privateRoot), false);
  });
  const start = () => {
    const child = spawn(process.execPath, [SERVER_SCRIPT], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.output = "";
    child.stdout.on("data", (chunk) => { child.output += chunk; });
    child.stderr.on("data", (chunk) => { child.output += chunk; });
    child.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    children.add(child);
    return child;
  };
  return { config, start };
};

const healthy = (config) =>
  new Promise((resolve) => {
    const request = http.request(
      {
        hostname: config.host,
        port: config.port,
        path: "/health",
        agent: false,
        headers: { Authorization: `Bearer ${config.token}` },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    request.setTimeout(750, () => request.destroy());
    request.on("error", () => resolve(false));
    request.end();
  });

const waitFor = async (predicate, message) => {
  const deadline = Date.now() + STARTUP_LIMIT_MS;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(message);
};

const withTimeout = (promise, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), STARTUP_LIMIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
};

const readLock = (config) => JSON.parse(fs.readFileSync(config.paths.lockFile, "utf8"));

test("a second standalone runtime joins the healthy owner and leaves its state untouched", async (t) => {
  const { config, start } = await setupPrivate(t);
  const owner = start();
  await waitFor(() => healthy(config), "the first runtime never became healthy");
  const ownerLock = readLock(config);
  assert.equal(ownerLock.pid, owner.pid);
  assert.equal(ownerLock.kind, "standalone");

  // Created after the owner's own startup recovery, so only a duplicate writer
  // could change it.
  const tasks = createResearchTaskStore({ paths: config.paths, researcherId: "researcher-1" });
  const marker = tasks.create({
    sessionId: "agent:researcher-1:main",
    request: "lock integration marker",
    provider: "codex",
    model: "codex-cli",
    project: null,
  });

  const second = start();
  const result = await withTimeout(second.exited, "the second runtime did not exit");
  assert.deepEqual(result, { code: 0, signal: null });
  assert.match(second.output, /already running/);
  assert.equal(tasks.read(marker.id).status, "running");
  assert.equal(readLock(config).nonce, ownerLock.nonce);
  assert.equal(await healthy(config), true);

  owner.kill("SIGTERM");
  assert.deepEqual(await withTimeout(owner.exited, "the owner did not stop"), { code: 0, signal: null });
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});

test("a SIGKILLed owner leaves a stale lock that the next runtime reclaims by ESRCH", async (t) => {
  const { config, start } = await setupPrivate(t);
  const first = start();
  await waitFor(() => healthy(config), "the first runtime never became healthy");
  const firstLock = readLock(config);

  first.kill("SIGKILL");
  assert.equal((await withTimeout(first.exited, "the first runtime did not die")).signal, "SIGKILL");
  assert.equal(readLock(config).nonce, firstLock.nonce);

  const next = start();
  await waitFor(() => healthy(config), "the replacement runtime never became healthy");
  const nextLock = readLock(config);
  assert.equal(nextLock.pid, next.pid);
  assert.notEqual(nextLock.nonce, firstLock.nonce);
  const leftovers = fs.readdirSync(config.paths.runtimeDir).filter((name) => name.startsWith("runtime.lock."));
  assert.deepEqual(leftovers, []);

  next.kill("SIGTERM");
  assert.deepEqual(await withTimeout(next.exited, "the replacement did not stop"), { code: 0, signal: null });
  assert.equal(fs.existsSync(config.paths.lockFile), false);
});
