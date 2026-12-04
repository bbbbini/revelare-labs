"use strict";

// Operator-only CVEH baseline approval (G1-B1). Run once by the designated
// operator after a person approved the baseline and the PM verified a
// read-only observation:
//
//   node runtime/cveh-baseline.js approve --researcher <id> --head <hex> \
//     --status-sha <64hex> --docs-sha <64hex> --declared <ISO as recorded>
//
// The baseline is written only when all four values equal a fresh observation
// made by this same run (checked twice, the second time right before the
// atomic rename). The runtime never imports this module; it only reads the
// baseline. Output is one JSON line {ok, code, approvedAt?}: no token (never
// read), config, mission, paths or hashes.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { loadConfig } = require("./config");
const {
  APPROVED_LIMITS,
  inspectPrivateChain,
  observeCveh,
  parseBaselineRecord,
  privateDirOk,
  readPrivateFile,
  sameIdentities,
} = require("./cveh");

const FLAGS = ["--researcher", "--head", "--status-sha", "--docs-sha", "--declared"];
const HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const parseArgs = (argv) => {
  if (argv[0] !== "approve" || argv.length !== 1 + FLAGS.length * 2) return null;
  const values = {};
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!FLAGS.includes(flag) || flag in values || typeof value !== "string" || value.startsWith("--")) return null;
    values[flag] = value;
  }
  const args = {
    researcherId: values["--researcher"],
    head: values["--head"],
    statusSha: values["--status-sha"],
    docsSha: values["--docs-sha"],
    declared: values["--declared"],
  };
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(args.researcherId)) return null;
  if (!HEAD_PATTERN.test(args.head) || !HEX64_PATTERN.test(args.statusSha) || !HEX64_PATTERN.test(args.docsSha)) return null;
  if (!ISO_WITH_ZONE.test(args.declared) || !Number.isFinite(Date.parse(args.declared))) return null;
  return args;
};

const fsyncDir = (dir) => {
  let fd;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is best effort on some filesystems.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};

const sameObservation = (left, right) =>
  left.head === right.head &&
  left.statusFileSha256 === right.statusFileSha256 &&
  left.docsStatusSha256 === right.docsStatusSha256 &&
  left.declaredUpdatedAt === right.declaredUpdatedAt &&
  JSON.stringify(left.checks) === JSON.stringify(right.checks);

// Programmatic entry point (tests inject spawnImpl, now and hooks). hooks are
// unreachable from the command line.
const approveBaseline = async ({
  argv,
  env = process.env,
  repoRoot,
  now = Date.now,
  spawnImpl,
  loadConfigImpl = loadConfig,
  hooks = {},
} = {}) => {
  const args = parseArgs(argv ?? []);
  if (!args) return { exitCode: 2, output: { ok: false, code: "baseline_bad_args" } };

  let config;
  try {
    config = loadConfigImpl(env, { repoRoot, includeToken: false });
  } catch {
    return { exitCode: 1, output: { ok: false, code: "baseline_config_unavailable" } };
  }
  const researcher = config.researchers.find((entry) => entry.id === args.researcherId);
  if (!researcher) return { exitCode: 1, output: { ok: false, code: "baseline_unknown_researcher" } };
  if (researcher.sandbox !== "read-only") return { exitCode: 1, output: { ok: false, code: "cveh_sandbox_not_read_only" } };

  let chain = inspectPrivateChain({ paths: config.paths, researcherId: args.researcherId, repoRoot });
  if (!chain.ok) return { exitCode: 1, output: { ok: false, code: "baseline_unsafe_dir" } };
  if (!chain.cveh) {
    try {
      fs.mkdirSync(chain.cvehDir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") return { exitCode: 1, output: { ok: false, code: "baseline_unsafe_dir" } };
    }
    if (!sameIdentities(chain.identities)) return { exitCode: 1, output: { ok: false, code: "baseline_unsafe_dir" } };
    chain = inspectPrivateChain({ paths: config.paths, researcherId: args.researcherId, repoRoot });
    if (!chain.ok || !chain.cveh) return { exitCode: 1, output: { ok: false, code: "baseline_unsafe_dir" } };
  }
  const dirIdentity = chain.cveh;
  const baselineFile = path.join(chain.cvehDir, "baseline.json");
  const lockFile = path.join(chain.cvehDir, "baseline.lock");

  let lockFd;
  try {
    lockFd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o600);
  } catch (error) {
    return { exitCode: 1, output: { ok: false, code: error?.code === "EEXIST" ? "baseline_busy" : "baseline_unsafe_dir" } };
  }
  const lockStat = fs.fstatSync(lockFd);
  const lockIdentity = { dev: lockStat.dev, ino: lockStat.ino };
  let tmp = null;
  let result;
  let abandon = false;
  try {
    fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() }));
    fs.closeSync(lockFd);
    lockFd = undefined;

    const existing = readPrivateFile(baselineFile, APPROVED_LIMITS.baselineBytes);
    if (existing.status === "unsafe") {
      result = { exitCode: 1, output: { ok: false, code: "baseline_unsafe_existing" } };
      return result;
    }

    const observe = () => observeCveh({
      workdir: researcher.workdir,
      python: researcher.automation.cvehPython,
      timeoutMs: researcher.automation.cvehTimeoutMs,
      env,
      spawnImpl,
    });
    const first = await observe();
    if (!first.ok) {
      result = { exitCode: 1, output: { ok: false, code: first.code } };
      return result;
    }
    const observed = first.observation;
    if (
      observed.head !== args.head ||
      observed.statusFileSha256 !== args.statusSha ||
      observed.docsStatusSha256 !== args.docsSha ||
      observed.declaredUpdatedAt !== args.declared
    ) {
      result = { exitCode: 1, output: { ok: false, code: "baseline_args_mismatch" } };
      return result;
    }

    const approvedAt = new Date(now()).toISOString();
    const record = {
      approvedAt,
      head: args.head,
      statusFileSha256: args.statusSha,
      docsStatusSha256: args.docsSha,
      declaredUpdatedAt: args.declared,
    };
    tmp = `${baselineFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    await hooks.beforeSecondObservation?.();
    const second = await observe();
    if (!second.ok || !sameObservation(first.observation, second.observation)) {
      result = { exitCode: 1, output: { ok: false, code: "baseline_race" } };
      return result;
    }
    const dirNow = fs.lstatSync(chain.cvehDir);
    if (
      !privateDirOk(dirNow) || dirNow.dev !== dirIdentity.dev || dirNow.ino !== dirIdentity.ino ||
      !sameIdentities(chain.identities)
    ) {
      result = { exitCode: 1, output: { ok: false, code: "baseline_unsafe_dir" } };
      return result;
    }
    if ((await hooks.beforeRename?.()) === "abandon") {
      // Test-only crash simulation: leave tmp and lock exactly as a killed
      // process would.
      abandon = true;
      return { exitCode: 1, output: { ok: false, code: "baseline_abandoned" } };
    }
    fs.renameSync(tmp, baselineFile);
    tmp = null;
    fsyncDir(chain.cvehDir);
    if ((await hooks.afterRename?.()) === "abandon") {
      abandon = true;
      return { exitCode: 1, output: { ok: false, code: "baseline_abandoned" } };
    }

    const written = readPrivateFile(baselineFile, APPROVED_LIMITS.baselineBytes);
    const parsed = written.status === "ok" ? parseBaselineRecord(written.buffer) : null;
    if (!parsed || JSON.stringify(parsed) !== JSON.stringify(record)) {
      result = { exitCode: 1, output: { ok: false, code: "baseline_verify_failed" } };
      return result;
    }
    result = { exitCode: 0, output: { ok: true, code: "baseline_approved", approvedAt } };
    return result;
  } catch {
    result = { exitCode: 1, output: { ok: false, code: "baseline_internal_error" } };
    return result;
  } finally {
    if (!abandon) {
      if (lockFd !== undefined) {
        try {
          fs.closeSync(lockFd);
        } catch {
          // already closed
        }
      }
      if (tmp) fs.rmSync(tmp, { force: true });
      let lockReplaced = true;
      try {
        const current = fs.lstatSync(lockFile);
        if (current.isFile() && !current.isSymbolicLink() && current.dev === lockIdentity.dev && current.ino === lockIdentity.ino) {
          fs.unlinkSync(lockFile);
          lockReplaced = false;
        }
      } catch {
        lockReplaced = true;
      }
      if (lockReplaced && result) {
        result.exitCode = 1;
        result.output = { ok: false, code: "baseline_lock_replaced" };
      }
    }
  }
};

if (require.main === module) {
  approveBaseline({ argv: process.argv.slice(2) })
    .catch(() => ({ exitCode: 1, output: { ok: false, code: "baseline_internal_error" } }))
    .then(({ exitCode, output }) => {
      process.stdout.write(`${JSON.stringify(output)}\n`);
      process.exitCode = exitCode;
    });
}

module.exports = { approveBaseline, parseArgs };
