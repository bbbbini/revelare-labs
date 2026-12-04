"use strict";

const http = require("node:http");
const net = require("node:net");

const { loadConfig } = require("../runtime/config");
const { initPrivate } = require("../runtime/init-private");
const { acquireRuntimeOwnership, createRuntimeLock } = require("../runtime/lock");
const { createRuntimeServer } = require("../runtime/server");

const isEnabled = (env) => {
  const value = String(env.LABS_RUNTIME_AUTOSTART ?? "").trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
};

const includeLoopbackAllowlist = (env) => {
  const entries = String(env.CUSTOM_RUNTIME_ALLOWLIST ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.some((entry) => entry.toLowerCase() === "127.0.0.1")) {
    entries.push("127.0.0.1");
  }
  env.CUSTOM_RUNTIME_ALLOWLIST = entries.join(",");
};

const probeLabsRuntime = (
  config,
  { httpImpl = http, timeoutMs = 750 } = {},
) =>
  new Promise((resolve) => {
    const request = httpImpl.request(
      {
        hostname: config.host,
        port: config.port,
        path: "/health",
        method: "GET",
        headers: { Authorization: `Bearer ${config.token}` },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    request.setTimeout(timeoutMs, () => request.destroy());
    request.on("error", () => resolve(false));
    request.end();
  });

// True when something accepts TCP connections on the runtime port. A timeout
// is treated as "open" so an unclear port state never leads to a second writer.
const isPortListening = (config, { netImpl = net, timeoutMs = 500 } = {}) =>
  new Promise((resolve) => {
    const socket = netImpl.connect({ host: config.host, port: config.port });
    const finish = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

const createLockFor = (config, { repoRoot, kind, createLockImpl = createRuntimeLock }) =>
  createLockImpl({
    lockFile: config.paths.lockFile,
    runtimeDir: config.paths.runtimeDir,
    repoRoot,
    kind,
    port: config.port,
  });

const portInUseError = (error) =>
  error?.code === "EADDRINUSE"
    ? Object.assign(new Error("The Labs Runtime port is already in use."), { code: "runtime_port_in_use" })
    : error;

const listen = (server, config) =>
  new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });

const close = (server) =>
  new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });

const startManagedLabsRuntime = async ({
  env = process.env,
  repoRoot,
  log = console,
  initPrivateImpl = initPrivate,
  loadConfigImpl = loadConfig,
  createRuntimeServerImpl = createRuntimeServer,
  probeImpl = probeLabsRuntime,
  portCheckImpl = isPortListening,
  createLockImpl = createRuntimeLock,
  sleepImpl,
  nowImpl,
  lockWaitMs,
  lockIntervalMs,
} = {}) => {
  if (!isEnabled(env)) {
    log.info("[labs-runtime] automatic startup disabled");
    return { mode: "disabled", close: async () => {} };
  }

  initPrivateImpl(env, { repoRoot });
  const config = loadConfigImpl(env, { repoRoot });
  includeLoopbackAllowlist(env);
  env.CUSTOM_RUNTIME_TOKEN_FILE = config.paths.tokenFile;

  if (await probeImpl(config)) {
    log.info(`[labs-runtime] using existing runtime on http://${config.host}:${config.port}`);
    return { mode: "existing", close: async () => {} };
  }

  // Only the lock owner may create the runtime: createRuntimeServer recovers
  // interrupted tasks before it listens, so a second writer would corrupt the
  // live runtime's state. Lock timeouts and uncertain lock states fail closed.
  const lock = createLockFor(config, { repoRoot, kind: "managed", createLockImpl });
  const ownership = await acquireRuntimeOwnership({
    lock,
    probe: () => probeImpl(config),
    isPortOpen: () => portCheckImpl(config),
    ...(sleepImpl ? { sleep: sleepImpl } : {}),
    ...(nowImpl ? { now: nowImpl } : {}),
    ...(lockWaitMs ? { waitMs: lockWaitMs } : {}),
    ...(lockIntervalMs ? { intervalMs: lockIntervalMs } : {}),
  });
  if (ownership.mode === "existing") {
    log.info(`[labs-runtime] using existing runtime on http://${config.host}:${config.port}`);
    return { mode: "existing", close: async () => {} };
  }

  let server = null;
  try {
    server = createRuntimeServerImpl(config, { env, repoRoot });
    await listen(server, config);
  } catch (error) {
    await close(server);
    lock.release();
    throw portInUseError(error);
  }
  // The Studio server owns the process lifetime. The managed runtime should
  // never keep a failed or shutting-down Studio process alive on its own.
  server.unref?.();
  log.info(`[labs-runtime] started with Security Labs on http://${config.host}:${config.port}`);
  return {
    mode: "managed",
    close: async () => {
      await close(server);
      lock.release();
    },
  };
};

module.exports = {
  createLockFor,
  includeLoopbackAllowlist,
  isEnabled,
  isPortListening,
  portInUseError,
  probeLabsRuntime,
  startManagedLabsRuntime,
};
