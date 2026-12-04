"use strict";

// Baseline approval CLI tests. Only isolated temporary private roots and fake
// or fixture CVEH workspaces are used; the real private root is never touched.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { approveBaseline, parseArgs } = require("../cveh-baseline");
const { cvehDirFor, runCvehPreflight } = require("../cveh");
const { loadConfig } = require("../config");
const { initPrivate } = require("../init-private");

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const DECLARED = "2026-12-02T08:18:08+09:00";
const HEAD = "a".repeat(40);
const SOURCE = "research/example/target.json";
const NEXT = "Continue active hunt: owner/repo — Review the source of the session handler";
const MISSION_MARKER = "MISSION_MARKER_DO_NOT_PRINT";

const statusText = (declared) =>
  `# CVEH project status\n\nGenerated from \`data/project-status.json\` at \`${declared}\`.\n\n`;

const fakeWorkspace = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cveh-cli-")));
  for (const dir of ["scripts", "data", "docs", "research/example"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const script of ["cveh", "check_project_status.py", "check_target_readiness.py"]) {
    fs.writeFileSync(path.join(root, "scripts", script), "# fake\n");
  }
  fs.writeFileSync(path.join(root, SOURCE), "{}");
  const status = JSON.stringify({ updated_at: DECLARED, coordination: [], targets: [{ phase: "active", source: SOURCE }] });
  fs.writeFileSync(path.join(root, "data", "project-status.json"), status);
  fs.writeFileSync(path.join(root, "docs", "project-status.md"), "# docs\n");
  return { root, statusSha: sha(status), docsSha: sha("# docs\n") };
};

const fakeSpawn = (work, behaviors) => (command, args) => {
  let key = "other";
  if (command === "git") key = args.includes("--show-toplevel") ? "top" : "head";
  else if (args[2] === "scripts/cveh") key = args[3];
  else if (args[2] === "scripts/check_project_status.py") key = "check";
  else if (args[2] === "scripts/check_target_readiness.py") key = "ready";
  const defaults = {
    top: { stdout: `${work.root}\n` },
    head: { stdout: `${HEAD}\n` },
    status: { stdout: statusText(DECLARED) },
    check: { stdout: "project status is consistent\n" },
    ready: { stdout: JSON.stringify({ stage: "passive", ready: true, target_code_executed: false }) },
    next: { stdout: `${NEXT}\n` },
  };
  const behavior = { ...(defaults[key] ?? {}), ...(behaviors[key] ?? {}) };
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => setImmediate(() => child.emit("close", 143));
  setImmediate(() => {
    if (behavior.stderr) child.stderr.write(behavior.stderr);
    if (behavior.stdout) child.stdout.write(behavior.stdout);
    setImmediate(() => child.emit("close", behavior.code ?? 0));
  });
  return child;
};

const fixture = ({ work = fakeWorkspace() } = {}) => {
  const privateRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "labs-cli-")));
  const env = { LABS_PRIVATE_DIR: privateRoot, PATH: process.env.PATH, HOME: os.homedir() };
  const { paths } = initPrivate(env);
  fs.writeFileSync(paths.configFile, JSON.stringify({
    researchers: {
      "researcher-1": {
        provider: "codex",
        workdir: work.root,
        project: { id: "cveh", name: "CVEH", mode: "read-only" },
        automation: { mission: MISSION_MARKER, cvehTimeoutMs: 2_000 },
      },
    },
  }));
  const behaviors = {};
  const args = (overrides = {}) => [
    "approve",
    "--researcher", overrides.researcher ?? "researcher-1",
    "--head", overrides.head ?? (work.head ?? HEAD),
    "--status-sha", overrides.statusSha ?? work.statusSha,
    "--docs-sha", overrides.docsSha ?? work.docsSha,
    "--declared", overrides.declared ?? DECLARED,
  ];
  const run = (argv = args(), extra = {}) =>
    approveBaseline({ argv, env, spawnImpl: work.real ? undefined : fakeSpawn(work, behaviors), ...extra });
  const cvehDir = cvehDirFor(paths, "researcher-1");
  return { work, env, paths, behaviors, args, run, cvehDir, baselineFile: path.join(cvehDir, "baseline.json"), lockFile: path.join(cvehDir, "baseline.lock") };
};

test("B-T14 a matching approval writes an owner-only five-key baseline atomically and prints only ok/code/approvedAt", async () => {
  const fx = fixture();
  const { exitCode, output } = await fx.run();
  assert.equal(exitCode, 0, output.code);
  assert.deepEqual(Object.keys(output).sort(), ["approvedAt", "code", "ok"]);
  assert.equal(output.ok, true);
  const record = JSON.parse(fs.readFileSync(fx.baselineFile, "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["approvedAt", "declaredUpdatedAt", "docsStatusSha256", "head", "statusFileSha256"]);
  assert.equal(record.declaredUpdatedAt, DECLARED);
  assert.equal(fs.statSync(fx.baselineFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(fx.cvehDir).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(fx.lockFile), "lock removed");
  assert.deepEqual(fs.readdirSync(fx.cvehDir).filter((name) => name.endsWith(".tmp")), []);
});

test("B-T15 bad arguments, unknown researchers and mismatched values never write", async () => {
  const fx = fixture();
  const good = fx.args();
  const badArgv = [
    good.slice(0, -2),
    [...good, "--extra", "x"],
    ["approve", ...good.slice(1, 3), ...good.slice(1, 3), ...good.slice(5)],
    fx.args({ head: "XYZ" }),
    fx.args({ statusSha: "a".repeat(63) }),
    fx.args({ declared: "yesterday" }),
    ["write", ...good.slice(1)],
  ];
  for (const argv of badArgv) {
    const { exitCode, output } = await fx.run(argv);
    assert.equal(exitCode, 2);
    assert.equal(output.code, "baseline_bad_args");
  }
  assert.equal(parseArgs(good).researcherId, "researcher-1");
  assert.equal((await fx.run(fx.args({ researcher: "researcher-2" }))).output.code, "baseline_unknown_researcher");
  for (const overrides of [{ head: "b".repeat(40) }, { statusSha: "c".repeat(64) }, { docsSha: "d".repeat(64) }, { declared: "2026-12-02T08:18:09+09:00" }]) {
    assert.equal((await fx.run(fx.args(overrides))).output.code, "baseline_args_mismatch");
  }
  assert.ok(!fs.existsSync(fx.baselineFile));
  assert.ok(!fs.existsSync(fx.lockFile));
});

test("B-T15 the second observation must equal the first (status, docs, head, declared, checks)", async () => {
  const mutations = {
    "status file": (fx) => fs.appendFileSync(path.join(fx.work.root, "data", "project-status.json"), " "),
    docs: (fx) => fs.appendFileSync(path.join(fx.work.root, "docs", "project-status.md"), "x"),
    head: (fx) => { fx.behaviors.head = { stdout: `${"b".repeat(40)}\n` }; },
    declared: (fx) => {
      const declared = "2026-12-02T09:00:00+09:00";
      fs.writeFileSync(path.join(fx.work.root, "data", "project-status.json"),
        JSON.stringify({ updated_at: declared, coordination: [], targets: [{ phase: "active", source: SOURCE }] }));
      fx.behaviors.status = { stdout: statusText(declared) };
    },
    "check result": (fx) => {
      fx.behaviors.ready = { code: 1, stdout: JSON.stringify({ stage: "passive", ready: false, target_code_executed: false }) };
    },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const fx = fixture();
    const { output } = await fx.run(fx.args(), { hooks: { beforeSecondObservation: () => mutate(fx) } });
    assert.equal(output.code, "baseline_race", label);
    assert.ok(!fs.existsSync(fx.baselineFile), `${label}: no baseline`);
    assert.deepEqual(fs.readdirSync(fx.cvehDir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")), [], `${label}: tmp and lock cleaned`);
  }
});

test("B-T15 concurrent runs: only one proceeds, the other is busy, and a held lock is never reclaimed", async () => {
  const fx = fixture();
  let second;
  const first = fx.run(fx.args(), {
    hooks: {
      beforeSecondObservation: async () => {
        second = await fx.run();
      },
    },
  });
  const firstResult = await first;
  assert.equal(firstResult.output.ok, true);
  assert.equal(second.output.code, "baseline_busy");
  fs.writeFileSync(fx.lockFile, JSON.stringify({ pid: 999999 }), { mode: 0o600 });
  assert.equal((await fx.run()).output.code, "baseline_busy");
  assert.ok(fs.existsSync(fx.lockFile), "stale lock left for a person");
});

test("B-T15 an unsafe existing baseline or a swapped directory is never replaced", async () => {
  for (const [label, prepare] of [
    ["symlink", (fx) => {
      fs.mkdirSync(fx.cvehDir, { recursive: true, mode: 0o700 });
      const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cli-target-")), "b.json");
      fs.writeFileSync(target, "victim");
      fs.symlinkSync(target, fx.baselineFile);
      return target;
    }],
    ["hardlink", (fx) => {
      fs.mkdirSync(fx.cvehDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(fx.baselineFile, "victim", { mode: 0o600 });
      fs.linkSync(fx.baselineFile, path.join(fx.cvehDir, "extra-link"));
      return fx.baselineFile;
    }],
  ]) {
    const fx = fixture();
    const victim = prepare(fx);
    const { output } = await fx.run();
    assert.equal(output.code, "baseline_unsafe_existing", label);
    assert.equal(fs.readFileSync(victim, "utf8"), "victim");
  }
  const fx = fixture();
  const { output } = await fx.run(fx.args(), {
    hooks: {
      beforeSecondObservation: () => {
        fs.renameSync(fx.cvehDir, `${fx.cvehDir}.moved`);
        fs.mkdirSync(fx.cvehDir, { mode: 0o700 });
      },
    },
  });
  assert.equal(output.ok, false);
  assert.ok(["baseline_unsafe_dir", "baseline_lock_replaced"].includes(output.code));
  assert.ok(!fs.existsSync(fx.baselineFile));
  assert.ok(!fs.existsSync(path.join(`${fx.cvehDir}.moved`, "baseline.json")));
});

test("B-T16 a lock replaced by another inode is never removed", async () => {
  const fx = fixture();
  const { output } = await fx.run(fx.args(), {
    hooks: {
      beforeSecondObservation: () => {
        fs.unlinkSync(fx.lockFile);
        fs.writeFileSync(fx.lockFile, "someone else", { mode: 0o600 });
      },
    },
  });
  assert.equal(output.code, "baseline_lock_replaced");
  assert.equal(fs.readFileSync(fx.lockFile, "utf8"), "someone else");
});

test("B-T17 crash before rename keeps the old state; crash after rename leaves a complete baseline", async () => {
  const before = fixture();
  await before.run(before.args(), { hooks: { beforeRename: () => "abandon" } });
  assert.ok(!fs.existsSync(before.baselineFile));
  assert.equal(fs.readdirSync(before.cvehDir).filter((name) => name.endsWith(".tmp")).length, 1, "tmp left as by a killed process");
  assert.ok(fs.existsSync(before.lockFile));
  assert.equal((await before.run()).output.code, "baseline_busy", "no automatic lock reclaim");

  const after = fixture();
  await after.run(after.args(), { hooks: { afterRename: () => "abandon" } });
  const record = JSON.parse(fs.readFileSync(after.baselineFile, "utf8"));
  assert.equal(Object.keys(record).length, 5);
  assert.equal(record.head, HEAD);
});

test("B-T25 the CLI never reads the token and prints no token, config, mission or path", async () => {
  const fx = fixture();
  const token = fs.readFileSync(fx.paths.tokenFile, "utf8").trim();
  fs.chmodSync(fx.paths.tokenFile, 0o000);
  try {
    const results = [await fx.run(), await fx.run(fx.args({ head: "b".repeat(40) })), await fx.run(["approve"])];
    assert.equal(results[0].output.ok, true, "succeeds without reading the token");
    for (const { output } of results) {
      const text = JSON.stringify(output);
      for (const secret of [token, MISSION_MARKER, fx.work.root, fx.paths.privateRoot, fx.work.statusSha]) {
        assert.ok(!text.includes(secret));
      }
    }
    assert.equal(loadConfig(fx.env, { includeToken: false }).token, undefined);
  } finally {
    fs.chmodSync(fx.paths.tokenFile, 0o600);
  }
  assert.equal(typeof loadConfig(fx.env).token, "string", "the default still includes the token");
});

test("B-T12 the runtime server does not import the baseline writer", () => {
  const serverSource = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const cvehSource = fs.readFileSync(path.join(__dirname, "..", "cveh.js"), "utf8");
  const importsWriter = /require\(\s*["'][^"']*cveh-baseline/;
  assert.ok(!importsWriter.test(serverSource));
  assert.ok(!importsWriter.test(cvehSource));
});

const realTools = spawnSync("python3", ["--version"]).status === 0 && spawnSync("git", ["--version"]).status === 0;

test(
  "B-T18 approving against a real git and python fixture leaves the workspace unchanged and the baseline passes the preflight",
  { skip: realTools ? false : "python3 or git is not available" },
  async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cveh-cli-real-")));
    for (const dir of ["scripts", "data", "docs", "research/example", "src/fakecveh"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, SOURCE), "{}");
    fs.writeFileSync(path.join(root, "data", "project-status.json"),
      JSON.stringify({ updated_at: DECLARED, coordination: [], targets: [{ phase: "active", source: SOURCE }] }));
    fs.writeFileSync(path.join(root, "docs", "project-status.md"), "# docs\n");
    fs.writeFileSync(path.join(root, "src/fakecveh/__init__.py"),
      "import json, pathlib\nROOT = pathlib.Path(__file__).resolve().parents[2]\ndef updated():\n    return json.loads((ROOT / 'data' / 'project-status.json').read_text())['updated_at']\n");
    const header = "import sys, json\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))\nimport fakecveh\n";
    fs.writeFileSync(path.join(root, "scripts", "cveh"),
      `${header}if sys.argv[1] == 'status':\n    print('# CVEH project status\\n\\nGenerated from \`data/project-status.json\` at \`%s\`.\\n' % fakecveh.updated(), end='')\nelse:\n    print(${JSON.stringify(NEXT)})\n`);
    fs.writeFileSync(path.join(root, "scripts", "check_project_status.py"), `${header}fakecveh.updated()\nprint('project status is consistent')\n`);
    fs.writeFileSync(path.join(root, "scripts", "check_target_readiness.py"),
      `${header}print(json.dumps({'stage': sys.argv[3], 'ready': True, 'target_code_executed': False}))\n`);
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "add", ".");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "fixture");
    const snapshot = () => {
      const pycache = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === ".git") continue;
          if (entry.name === "__pycache__") pycache.push(path.join(dir, entry.name));
          else if (entry.isDirectory()) walk(path.join(dir, entry.name));
        }
      };
      walk(root);
      return JSON.stringify({ status: git("status", "--porcelain", "--ignored"), head: git("rev-parse", "HEAD"), pycache });
    };
    const work = {
      root,
      real: true,
      head: git("rev-parse", "HEAD").trim(),
      statusSha: sha(fs.readFileSync(path.join(root, "data", "project-status.json"))),
      docsSha: sha(fs.readFileSync(path.join(root, "docs", "project-status.md"))),
    };
    const fx = fixture({ work });
    const before = snapshot();
    const { output } = await fx.run();
    assert.equal(output.ok, true, output.code);
    assert.equal(snapshot(), before, "CVEH fixture unchanged");
    const result = await runCvehPreflight({
      workdir: root,
      sandbox: "read-only",
      timeoutMs: 10_000,
      freshnessMode: "approved-baseline",
      researcherId: "researcher-1",
      paths: fx.paths,
    });
    assert.equal(result.ok, true, result.code);
    assert.equal(snapshot(), before);
  },
);
