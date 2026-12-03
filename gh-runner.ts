import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface CommandOptions {
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  env?: Record<string, string>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

export class CodespacesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodespacesError";
  }
}

export const AUTH_HELP =
  "Open Codespaces in the BB sidebar and choose Sign in to GitHub. Alternatively, on the BB server run gh auth login, then gh auth refresh -h github.com -s codespace. If GH_TOKEN or GITHUB_TOKEN is set, update that token's Codespaces permission instead.";

const MAX_OUTPUT = 2 * 1024 * 1024;
type GhChild = ChildProcessByStdio<Writable, Readable, Readable>;

function sendChildSignal(child: GhChild, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
  }
}

function buildGhEnvironment(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
    GH_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

function createAbortCoordinator(child: GhChild, timeoutMs: number, signal?: AbortSignal) {
  let failure: Error | null = null;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const halt = (message: string) => {
    if (failure) {
      return;
    }
    failure = new CodespacesError(message);
    sendChildSignal(child, "SIGTERM");
    killTimer = setTimeout(() => sendChildSignal(child, "SIGKILL"), 1000);
    killTimer.unref();
  };
  const onAbort = () => halt("Codespaces operation cancelled.");
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(
    () => halt("Codespaces operation timed out. Check its state in GitHub before retrying."),
    timeoutMs,
  );
  timeout.unref();
  return {
    halt,
    failWith(error: Error) {
      failure = error;
    },
    getFailure() {
      return failure;
    },
    cleanup() {
      clearTimeout(timeout);
      if (killTimer) {
        clearTimeout(killTimer);
      }
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function attachStreamCollector(
  child: GhChild,
  halt: (message: string) => void,
  onOutput?: (chunk: string) => void,
) {
  let stdout = "";
  let stderr = "";
  let size = 0;
  const append = (stream: "stdout" | "stderr", text: string) => {
    if (stream === "stdout") {
      stdout += text;
    } else {
      stderr += text;
    }
  };
  const receive = (stream: "stdout" | "stderr", chunk: Buffer) => {
    size += chunk.byteLength;
    if (size > MAX_OUTPUT) {
      halt("GitHub CLI output exceeded the 2 MiB limit.");
      return;
    }
    const text = chunk.toString("utf8");
    append(stream, text);
    onOutput?.(text);
  };
  child.stdout.on("data", chunk => receive("stdout", chunk));
  child.stderr.on("data", chunk => receive("stderr", chunk));
  return () => ({ stdout, stderr });
}

function mapSpawnError(error: NodeJS.ErrnoException): CodespacesError {
  return new CodespacesError(
    error.code === "ENOENT"
      ? "GitHub CLI (gh) is not installed or is not on the BB server's PATH. Install it from https://cli.github.com/."
      : "Could not launch GitHub CLI on the BB server.",
  );
}

export const runGh: CommandRunner = (argv, options = {}) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CodespacesError("Codespaces operation cancelled."));
      return;
    }
    const child = spawn("gh", argv, {
      env: buildGhEnvironment(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const coordinator = createAbortCoordinator(child, options.timeoutMs ?? 60_000, options.signal);
    const readOutput = attachStreamCollector(child, coordinator.halt, options.onOutput);
    child.stdin.on("error", () => {});
    child.on("error", (error: NodeJS.ErrnoException) => coordinator.failWith(mapSpawnError(error)));
    child.on("close", code => {
      coordinator.cleanup();
      const failure = coordinator.getFailure();
      if (failure) {
        reject(failure);
      } else {
        const output = readOutput();
        resolve({ exitCode: code ?? 1, stdout: output.stdout, stderr: output.stderr });
      }
    });
    child.stdin.end(options.stdin ?? "");
  });
