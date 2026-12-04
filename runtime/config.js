"use strict";

// Labs Runtime configuration. Everything private (token, config, CLI working
// directories) lives outside the repository under the private root.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RUNTIME_HOST = "127.0.0.1";
const DEFAULT_PORT = 7770;
const PROVIDER_IDS = ["claude", "codex"];
const DEFAULT_PROVIDER = "claude";
const RESEARCHERS = [
  { id: "researcher-1", name: "핀", role: "취약점·실습 연구원" },
];
const CODEX_SANDBOXES = ["read-only", "workspace-write"];
const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const DEFAULT_AUTOMATION = Object.freeze({
  enabled: false,
  intervalMinutes: 60,
  maxRunsPerDay: 24,
  maxConsecutiveFailures: 3,
  runOnStart: false,
  mission: null,
  direction: "mission",
  cvehTimeoutMs: 10_000,
  maxStatusAgeHours: 72,
  cvehPython: null,
  freshnessMode: "declared-72h",
});
const AUTOMATION_DIRECTIONS = ["mission", "cveh-cli"];
// declared-72h: the CVEH status updated_at must be at most 72h old (default).
// approved-baseline: a person-approved baseline (14-day hard cap from its
// approvedAt) must match a fresh read-only observation.
const FRESHNESS_MODES = ["declared-72h", "approved-baseline"];

const DEFAULT_LIMITS = Object.freeze({
  cliTimeoutMs: 180_000,
  maxOutputBytes: 64 * 1024,
  maxProgressBytes: 16 * 1024 * 1024,
  maxPromptChars: 32_000,
  maxRequestBytes: 256 * 1024,
  maxConcurrency: 1,
  maxQueueLength: 4,
});

const resolvePrivateRoot = (env = process.env) => {
  const override = String(env.LABS_PRIVATE_DIR ?? "").trim();
  if (override) return path.resolve(override.replace(/^~(?=$|[\\/])/, os.homedir()));
  return path.join(os.homedir(), "security-labs-private");
};

const REPO_ROOT = path.resolve(__dirname, "..");

// Private data must never live inside the (public) repository. A sibling name
// such as "..private" is still inside, so compare path segments, not prefixes.
const isOutside = (target, root) => {
  const relative = path.relative(root, target);
  if (!relative) return false;
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

// Resolves symlinks in the longest existing prefix of `target`, so a path that
// does not exist yet is still checked against where it would really land.
const realpathOfNearestExisting = (target) => {
  let existing = path.resolve(target);
  const rest = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...rest);
};

// Private data must never live inside the (public) repository. Compares path
// segments (a child named "..private" is still inside) and real paths (a
// symlink pointing into the repository is inside).
const assertOutsideRepo = (privateRoot, repoRoot = REPO_ROOT) => {
  repoRoot = repoRoot ?? REPO_ROOT;
  const lexicalOk = isOutside(path.resolve(privateRoot), path.resolve(repoRoot));
  const realOk = isOutside(realpathOfNearestExisting(privateRoot), realpathOfNearestExisting(repoRoot));
  if (!lexicalOk || !realOk) {
    throw new Error("The private directory must be outside the repository.");
  }
};

const resolvePaths = (privateRoot) => ({
  privateRoot,
  runtimeDir: path.join(privateRoot, "runtime"),
  tokenFile: path.join(privateRoot, "runtime", "token"),
  configFile: path.join(privateRoot, "runtime", "config.json"),
  automationStateFile: path.join(privateRoot, "runtime", "automation-state.json"),
  lockFile: path.join(privateRoot, "runtime", "runtime.lock"),
  researchersDir: path.join(privateRoot, "researchers"),
});

const researcherWorkdir = (paths, researcherId) =>
  path.join(paths.researchersDir, researcherId, "workdir");

const readJsonIfExists = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw new Error(`Invalid JSON in ${path.basename(file)}: ${error.message}`);
  }
};

const normalizeProvider = (value, source) => {
  const provider = String(value ?? "").trim().toLowerCase();
  if (!provider) return null;
  if (!PROVIDER_IDS.includes(provider)) {
    throw new Error(`Unknown provider "${provider}" in ${source}. Use one of: ${PROVIDER_IDS.join(", ")}.`);
  }
  return provider;
};

const optionalString = (value, maxLength = 200) => {
  const normalized = String(value ?? "").trim();
  return normalized ? normalized.slice(0, maxLength) : null;
};

const normalizeChoice = (value, choices, source) => {
  const normalized = optionalString(value)?.toLowerCase() ?? null;
  if (!normalized) return null;
  if (!choices.includes(normalized)) {
    throw new Error(`Unknown value "${normalized}" in ${source}. Use one of: ${choices.join(", ")}.`);
  }
  return normalized;
};

const normalizeProject = (value, workdir) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = optionalString(value.name, 80) ?? path.basename(workdir);
  const id = optionalString(value.id, 80) ?? name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return {
    id: id || "project",
    name,
    mode: normalizeChoice(value.mode, CODEX_SANDBOXES, "config.json project.mode") ?? "read-only",
  };
};

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const booleanValue = (value, fallback) =>
  typeof value === "boolean" ? value : fallback;

// Optional interpreter override for the CVEH preflight: an absolute path only.
const normalizeCvehPython = (value) => {
  const python = optionalString(value, 4_096);
  if (!python) return null;
  if (!path.isAbsolute(python)) {
    throw new Error("config.json automation.cvehPython must be an absolute path.");
  }
  return path.resolve(python);
};

const normalizeAutomation = (value) => {
  const automation = value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  return {
    enabled: booleanValue(automation.enabled, DEFAULT_AUTOMATION.enabled),
    intervalMinutes: Math.min(
      24 * 60,
      positiveInt(automation.intervalMinutes, DEFAULT_AUTOMATION.intervalMinutes),
    ),
    maxRunsPerDay: Math.min(
      144,
      positiveInt(automation.maxRunsPerDay, DEFAULT_AUTOMATION.maxRunsPerDay),
    ),
    maxConsecutiveFailures: Math.min(
      10,
      positiveInt(
        automation.maxConsecutiveFailures,
        DEFAULT_AUTOMATION.maxConsecutiveFailures,
      ),
    ),
    runOnStart: booleanValue(automation.runOnStart, DEFAULT_AUTOMATION.runOnStart),
    mission: optionalString(automation.mission, 8_000),
    direction: normalizeChoice(
      automation.direction,
      AUTOMATION_DIRECTIONS,
      "config.json automation.direction",
    ) ?? DEFAULT_AUTOMATION.direction,
    cvehTimeoutMs: Math.min(
      30_000,
      Math.max(1_000, positiveInt(automation.cvehTimeoutMs, DEFAULT_AUTOMATION.cvehTimeoutMs)),
    ),
    maxStatusAgeHours: Math.min(
      720,
      positiveInt(automation.maxStatusAgeHours, DEFAULT_AUTOMATION.maxStatusAgeHours),
    ),
    cvehPython: normalizeCvehPython(automation.cvehPython),
    freshnessMode: normalizeChoice(
      automation.freshnessMode,
      FRESHNESS_MODES,
      "config.json automation.freshnessMode",
    ) ?? DEFAULT_AUTOMATION.freshnessMode,
  };
};

const readToken = (tokenFile) => {
  let token;
  try {
    token = fs.readFileSync(tokenFile, "utf8").trim();
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error("Runtime token not found. Run `npm run labs-runtime:init` first.");
    }
    throw error;
  }
  if (token.length < 32) throw new Error("Runtime token is too short; re-run init.");
  return token;
};

// Provider precedence: LABS_PROVIDER env > private config.json > default (claude).
// includeToken=false (operator tools such as the baseline CLI) never reads the
// token file and returns no token field; the server keeps the default (true).
const loadConfig = (env = process.env, { repoRoot, includeToken = true } = {}) => {
  const privateRoot = resolvePrivateRoot(env);
  const paths = resolvePaths(privateRoot);
  for (const target of [privateRoot, paths.tokenFile, paths.configFile, paths.lockFile]) {
    assertOutsideRepo(target, repoRoot);
  }
  const fileConfig = readJsonIfExists(paths.configFile) ?? {};
  const fileLimits = fileConfig.limits ?? {};
  const limits = {};
  for (const [key, fallback] of Object.entries(DEFAULT_LIMITS)) {
    limits[key] = positiveInt(fileLimits[key], fallback);
  }
  const researchers = RESEARCHERS.map((researcher) => {
    const researcherConfig = fileConfig.researchers?.[researcher.id] ?? {};
    const fromFile = researcherConfig.provider;
    const provider =
      normalizeProvider(env.LABS_PROVIDER, "LABS_PROVIDER") ??
      normalizeProvider(fromFile, "config.json") ??
      DEFAULT_PROVIDER;
    const configuredWorkdir = optionalString(researcherConfig.workdir, 4_096);
    const workdir = configuredWorkdir
      ? path.resolve(configuredWorkdir.replace(/^~(?=$|[\\/])/, os.homedir()))
      : researcherWorkdir(paths, researcher.id);
    assertOutsideRepo(workdir, repoRoot);
    const project = normalizeProject(researcherConfig.project, workdir);
    const model = optionalString(researcherConfig.model, 200);
    const reasoningEffort = normalizeChoice(
      researcherConfig.reasoningEffort,
      REASONING_EFFORTS,
      "config.json reasoningEffort",
    );
    const automation = normalizeAutomation(researcherConfig.automation);
    if (automation.cvehPython) assertOutsideRepo(automation.cvehPython, repoRoot);
    const sandbox = normalizeChoice(
      researcherConfig.sandbox ?? project?.mode,
      CODEX_SANDBOXES,
      "config.json sandbox",
    ) ?? "read-only";
    return {
      ...researcher,
      name: optionalString(researcherConfig.name, 80) ?? researcher.name,
      role: optionalString(researcherConfig.role, 120) ?? researcher.role,
      provider,
      workdir,
      project,
      model,
      reasoningEffort,
      sandbox,
      cyberAccessProgram: optionalString(researcherConfig.cyberAccessProgram, 80),
      automation,
    };
  });
  return {
    host: RUNTIME_HOST,
    port: positiveInt(env.LABS_RUNTIME_PORT, DEFAULT_PORT),
    paths,
    limits,
    researchers,
    ...(includeToken ? { token: readToken(paths.tokenFile) } : {}),
  };
};

module.exports = {
  DEFAULT_LIMITS,
  DEFAULT_AUTOMATION,
  DEFAULT_PORT,
  DEFAULT_PROVIDER,
  FRESHNESS_MODES,
  PROVIDER_IDS,
  RESEARCHERS,
  RUNTIME_HOST,
  assertOutsideRepo,
  loadConfig,
  readToken,
  researcherWorkdir,
  resolvePaths,
  resolvePrivateRoot,
};
