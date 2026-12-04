"use strict";

// CLI providers. Each one runs a logged-in subscription CLI (no API keys) with
// the prompt on stdin, in the researcher's private working directory, under a
// timeout and an output size cap.

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { classifyUsageLimit } = require("./usage");

// API keys would switch the CLIs to metered API billing; strip them so only
// the subscription login is used. CLAUDECODE marks a nested Claude Code session.
const STRIPPED_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CLAUDECODE",
];

const buildCliEnv = (baseEnv = process.env) => {
  const env = { ...baseEnv };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  return env;
};

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const runCli = ({
  command,
  args,
  input,
  cwd,
  env,
  timeoutMs,
  maxOutputBytes,
  collectOutput = true,
  signal,
  onStdout,
  classifyFailure,
  spawnImpl = spawn,
}) =>
  new Promise((resolve, reject) => {
    // Already cancelled: do not start a CLI at all.
    if (signal?.aborted) {
      reject(new CliError("aborted", "Request was cancelled."));
      return;
    }
    let child;
    try {
      child = spawnImpl(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(new CliError("spawn_failed", `Could not start ${command}: ${error.message}`));
      return;
    }
    const chunks = [];
    let outputBytes = 0;
    let stderrTail = "";
    let settled = false;
    // Set when we stop the child ourselves. The promise only settles once the
    // child has exited, so the queue never starts the next CLI run while the
    // previous one is still alive.
    let stopError = null;
    let killTimer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const stop = (error) => {
      if (stopError || settled) return;
      stopError = error;
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 2_000);
    };
    const onAbort = () => stop(new CliError("aborted", "Request was cancelled."));
    const timer = setTimeout(() => {
      stop(new CliError("timeout", `${command} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort);

    child.stdout.on("data", (chunk) => {
      if (stopError) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        stop(new CliError("output_too_large", `${command} output exceeded ${maxOutputBytes} bytes.`));
        return;
      }
      if (collectOutput) chunks.push(chunk);
      try {
        onStdout?.(chunk.toString("utf8"));
      } catch {
        // Progress reporting is best-effort and must never stop the provider.
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2_000);
    });
    child.on("error", (error) => {
      finish(new CliError("spawn_failed", `Could not start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      if (stopError) {
        finish(stopError);
        return;
      }
      if (code !== 0) {
        // Usage limits are recognized only on a non-zero exit, from CLI
        // control output. The usage error carries no raw output.
        let usage = null;
        try {
          usage = classifyFailure?.({ stderrTail, exitCode: code }) ?? null;
        } catch {
          usage = null;
        }
        if (usage) {
          const limited = new CliError("usage_limited", `${command} usage limit reached.`);
          limited.usage = { ...usage, retryAtKnown: Number.isFinite(usage.retryAt) };
          finish(limited);
          return;
        }
        const error = new CliError("exit_nonzero", `${command} exited with code ${code}.`);
        error.stderrTail = stderrTail;
        finish(error);
        return;
      }
      finish(null, collectOutput ? Buffer.concat(chunks).toString("utf8") : "");
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

const claudeProvider = {
  id: "claude",
  modelId: "claude-cli",
  label: "Claude (claude -p)",
  async complete({ prompt, cwd, limits, signal, spawnImpl, env }) {
    const output = await runCli({
      command: "claude",
      // No tools and no MCP servers: Phase 1 researchers only answer questions.
      args: ["-p", "--output-format", "text", "--tools", "", "--strict-mcp-config", "--no-session-persistence"],
      input: prompt,
      cwd,
      env: buildCliEnv(env),
      timeoutMs: limits.cliTimeoutMs,
      maxOutputBytes: limits.maxOutputBytes,
      signal,
      // stderr only: stdout is model-written text and never a classifier input.
      classifyFailure: ({ stderrTail }) => classifyUsageLimit({ providerId: "claude", stderrTail }),
      spawnImpl,
    });
    return output.trim();
  },
};

// Codex writes its final message to a file. That file holds the raw result,
// so it lives in a per-run private directory (0700, file 0600) under the
// runtime's private temp base, never in the researcher's (project) workdir.
const PROVIDER_RUN_PREFIX = "codex-run-";

const unsafeTempDir = () =>
  new CliError("provider_temp_unsafe", "Provider temp directory is not a private directory.");

// Verifies the directory itself (never following a symlink at `dir`) is a
// real directory, creating it 0700 only when it does not exist, and returns
// its identity so later operations can confirm it was not swapped.
const ensurePrivateDir = (dir) => {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if (error?.code !== "ENOENT") throw unsafeTempDir();
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      stat = fs.lstatSync(dir);
    } catch {
      throw unsafeTempDir();
    }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafeTempDir();
  fs.chmodSync(dir, 0o700);
  return { dev: stat.dev, ino: stat.ino };
};

const assertSameDir = (dir, identity) => {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    throw unsafeTempDir();
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino) {
    throw unsafeTempDir();
  }
};

const createProviderRunDir = (tempDir) => {
  const base = tempDir || path.join(os.tmpdir(), "revelare-labs-provider");
  const identity = ensurePrivateDir(base);
  const runDir = fs.mkdtempSync(path.join(base, PROVIDER_RUN_PREFIX));
  assertSameDir(base, identity);
  fs.chmodSync(runDir, 0o700);
  return runDir;
};

// Removes run directories left behind by a forced exit (finally never ran).
// The base itself must be a real, non-symlink private directory (checked
// before it is listed and again before every removal); otherwise nothing is
// removed and provider_temp_unsafe is thrown. Only this runtime's own
// prefixed, non-symlink directories are touched.
const cleanupStaleProviderRuns = (tempDir) => {
  if (!tempDir) return 0;
  const identity = ensurePrivateDir(tempDir);
  const entries = fs.readdirSync(tempDir, { withFileTypes: true });
  assertSameDir(tempDir, identity);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.name.startsWith(PROVIDER_RUN_PREFIX) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    assertSameDir(tempDir, identity);
    fs.rmSync(path.join(tempDir, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
};

const codexProvider = {
  id: "codex",
  modelId: "codex-cli",
  label: "Codex (codex exec)",
  async complete({ prompt, cwd, limits, signal, spawnImpl, env, researcher, onProgress, tempDir }) {
    // codex prints progress on stdout; read only the final message from a file
    // kept outside the project workdir.
    const runDir = createProviderRunDir(tempDir);
    const lastMessageFile = path.join(runDir, `.codex-last-${crypto.randomUUID()}.txt`);
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      researcher?.sandbox ?? "read-only",
    ];
    if (researcher?.model) args.push("--model", researcher.model);
    if (researcher?.reasoningEffort) {
      args.push("--config", `model_reasoning_effort=\"${researcher.reasoningEffort}\"`);
    }
    if (researcher?.cyberAccessProgram) {
      args.push("--cyber-access-program", researcher.cyberAccessProgram);
    }
    args.push(
      "--json",
      "--ephemeral",
      "--color",
      "never",
      "--cd",
      cwd,
      "--output-last-message",
      lastMessageFile,
      "-",
    );
    const progress = createCodexProgressParser(onProgress);
    try {
      fs.writeFileSync(lastMessageFile, "", { mode: 0o600, flag: "wx" });
      await runCli({
        command: "codex",
        args,
        input: prompt,
        cwd,
        env: buildCliEnv(env),
        timeoutMs: limits.cliTimeoutMs,
        // JSONL command events can contain command output, while the answer is
        // written to lastMessageFile. Stream and discard those events after
        // extracting safe progress labels instead of retaining them in memory.
        maxOutputBytes: limits.maxProgressBytes,
        collectOutput: false,
        signal,
        onStdout: progress.push,
        // Control events (error / turn.failed) and stderr only; agent
        // messages and the final message file are never classifier inputs.
        classifyFailure: ({ stderrTail }) => {
          progress.flush();
          return classifyUsageLimit({
            providerId: "codex",
            stderrTail,
            controlMessage: progress.controlErrorMessage(),
          });
        },
        spawnImpl,
      });
      progress.flush();
      const stat = fs.statSync(lastMessageFile);
      if (stat.size > limits.maxOutputBytes) {
        throw new CliError("output_too_large", `codex output exceeded ${limits.maxOutputBytes} bytes.`);
      }
      return fs.readFileSync(lastMessageFile, "utf8").trim();
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  },
};

const codexProgressForEvent = (event) => {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  if (event.type === "thread.started") {
    return { stage: "preparing", label: "AI 연구 세션을 준비하고 있습니다." };
  }
  if (event.type === "turn.started") {
    return { stage: "analyzing", label: "프로젝트 자료와 현재 상태를 분석하고 있습니다." };
  }
  if (event.type === "turn.completed") {
    return { stage: "finalizing", label: "분석 결과와 다음 작업을 정리하고 있습니다." };
  }
  if (event.type !== "item.started" && event.type !== "item.completed") return null;
  const item = event.item && typeof event.item === "object" ? event.item : {};
  const type = String(item.type ?? "");
  if (type === "command_execution") {
    return { stage: "checking", label: "CVEH 자료와 검증 명령을 확인하고 있습니다." };
  }
  if (type === "file_change") {
    return { stage: "recording", label: "연구 산출물을 정리하고 있습니다." };
  }
  if (type === "web_search") {
    return { stage: "researching", label: "허용된 공개 자료를 확인하고 있습니다." };
  }
  if (type === "reasoning") {
    return { stage: "analyzing", label: "근거와 가설을 검토하고 있습니다." };
  }
  if (type === "agent_message") {
    return { stage: "finalizing", label: "확인한 내용을 응답으로 정리하고 있습니다." };
  }
  return null;
};

// Error text from a Codex control event (`error` or `turn.failed`), bounded.
// Agent messages and other items are never returned.
const codexControlErrorMessage = (event) => {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  let message = null;
  if (event.type === "error") message = event.message;
  else if (event.type === "turn.failed") message = event.error?.message;
  return typeof message === "string" && message ? message.slice(0, 1_024) : null;
};

const createCodexProgressParser = (onProgress) => {
  const maxLineChars = 64 * 1024;
  let buffer = "";
  let discardingLongLine = false;
  let lastControlError = "";
  const parseLine = (line) => {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line);
      const controlError = codexControlErrorMessage(event);
      if (controlError) lastControlError = controlError;
      const progress = codexProgressForEvent(event);
      if (progress) onProgress?.(progress);
    } catch {
      // Older CLIs can print plain text even with --json. Ignore it safely.
    }
  };
  return {
    controlErrorMessage: () => lastControlError,
    push(chunk) {
      let text = chunk;
      if (discardingLongLine) {
        const newline = text.search(/\r?\n/);
        if (newline < 0) return;
        discardingLongLine = false;
        text = text.slice(newline + 1);
      }
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length <= maxLineChars) parseLine(line);
      }
      if (buffer.length > maxLineChars) {
        buffer = "";
        discardingLongLine = true;
      }
    },
    flush() {
      if (!discardingLongLine) parseLine(buffer);
      buffer = "";
      discardingLongLine = false;
    },
  };
};

const PROVIDERS = { claude: claudeProvider, codex: codexProvider };

const getProvider = (id) => {
  const provider = PROVIDERS[id];
  if (!provider) throw new Error(`Unknown provider "${id}".`);
  return provider;
};

module.exports = {
  CliError,
  PROVIDERS,
  STRIPPED_ENV_KEYS,
  buildCliEnv,
  cleanupStaleProviderRuns,
  codexControlErrorMessage,
  codexProgressForEvent,
  createCodexProgressParser,
  getProvider,
  runCli,
};
