import { CodespacesError, runGh, type CommandRunner } from "./codespaces.ts";
import type { AuthState } from "./contract.ts";

export interface AuthManager {
  begin(): AuthState;
  status(): AuthState;
  cancel(): AuthState;
  logout(): Promise<AuthState>;
  dispose(): void;
}

export interface AuthOptions {
  run?: CommandRunner;
  onChange?: () => void;
  signal?: AbortSignal;
  environment?: () => Record<string, string | undefined>;
}

const DEVICE_AUTH_URL = "https://github.com/login/device";
const LOGIN_ARGV = [
  "auth", "login", "--hostname", "github.com", "--web", "--git-protocol", "https",
  "--scopes", "codespace", "--skip-ssh-key", "--clipboard=false",
];

interface AuthRuntime {
  run: CommandRunner;
  environment: () => Record<string, string | undefined>;
  onChange?: () => void;
  state: AuthState;
  controller?: AbortController;
  generation: number;
  disposed: boolean;
}

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function extractDeviceCode(buffer: string, chunk: string): { nextBuffer: string; code: string | null } {
  const nextBuffer = (buffer + chunk).slice(-8192).replace(ANSI_ESCAPE_PATTERN, "");
  const match = nextBuffer.match(/one-time code(?:\s*\(|\s*:\s*)([A-Z0-9]{4}-[A-Z0-9]{4})/i);
  return { nextBuffer, code: match ? match[1]!.toUpperCase() : null };
}

function authErrorState(message: string): AuthState {
  return { status: "error", code: null, url: null, message };
}

function classifyLoginError(error: unknown): AuthState {
  const missingCli = error instanceof CodespacesError && /not installed|PATH/.test(error.message);
  return authErrorState(
    missingCli
      ? "GitHub CLI is not installed on the BB server. Install gh, then sign in here."
      : "GitHub sign-in could not finish or timed out. Check connectivity and try again.",
  );
}

function publishState(rt: AuthRuntime, next: AuthState): AuthState {
  rt.state = next;
  rt.onChange?.();
  return { ...rt.state };
}

function finishAttempt(rt: AuthRuntime, attempt: number, next: AuthState): AuthState {
  if (attempt !== rt.generation || rt.disposed) {
    return { ...rt.state };
  }
  rt.controller = undefined;
  return publishState(rt, next);
}

function launchDeviceLogin(rt: AuthRuntime, attempt: number, signal: AbortSignal): void {
  let transcript = "";
  const onOutput = (chunk: string) => {
    if (attempt !== rt.generation || rt.disposed) {
      return;
    }
    const extracted = extractDeviceCode(transcript, chunk);
    transcript = extracted.nextBuffer;
    if (extracted.code && rt.state.code !== extracted.code) {
      publishState(rt, {
        status: "pending",
        code: extracted.code,
        url: DEVICE_AUTH_URL,
        message: "Open GitHub, enter this code, and approve GitHub CLI access. Return here when finished.",
      });
    }
  };
  void Promise.resolve()
    .then(() => rt.run(LOGIN_ARGV, { stdin: "", signal, timeoutMs: 15 * 60_000, env: { NO_COLOR: "1", CLICOLOR: "0" }, onOutput }))
    .then(
      result => finishAttempt(
        rt,
        attempt,
        result.exitCode === 0
          ? { status: "success", code: null, url: null, message: "Signed in. GitHub CLI saved the login on the BB server. Refreshing Codespaces…" }
          : authErrorState("GitHub sign-in was declined, expired, or could not finish. Try signing in again."),
      ),
      error => finishAttempt(rt, attempt, classifyLoginError(error)),
    );
}

async function performLogout(rt: AuthRuntime): Promise<AuthState> {
  if (rt.disposed) {
    return authErrorState("The plugin was reloaded. Refresh this page before signing out.");
  }
  const attempt = ++rt.generation;
  const localController = new AbortController();
  rt.controller = localController;
  try {
    const result = await rt.run(["auth", "logout", "--hostname", "github.com"], {
      signal: localController.signal,
      timeoutMs: 30_000,
      env: { NO_COLOR: "1", CLICOLOR: "0" },
    });
    return finishAttempt(
      rt,
      attempt,
      result.exitCode === 0
        ? { status: "idle", code: null, url: null, message: "Signed out of GitHub on the BB server. Refresh the page to update the Codespaces sign-in state." }
        : authErrorState("GitHub sign-out failed. Check the BB server connection and try signing in again."),
    );
  } catch {
    return finishAttempt(rt, attempt, authErrorState("GitHub sign-out could not finish. Check the BB server connection and try signing in again."));
  }
}

function beginLogin(rt: AuthRuntime): AuthState {
  if (rt.disposed) {
    return authErrorState("The plugin was reloaded. Refresh this page before signing in.");
  }
  if (rt.state.status === "starting" || rt.state.status === "pending") {
    return { ...rt.state };
  }
  const env = rt.environment();
  if (env.GH_TOKEN || env.GITHUB_TOKEN) {
    return publishState(
      rt,
      authErrorState("A server environment token overrides GitHub CLI login. Update that token's Codespaces permissions or remove the override in the server environment before signing in here."),
    );
  }
  const attempt = ++rt.generation;
  rt.controller = new AbortController();
  const snapshot = publishState(rt, { status: "starting", code: null, url: null, message: "Requesting a one-time code from GitHub…" });
  launchDeviceLogin(rt, attempt, rt.controller.signal);
  return snapshot;
}

function cancelLogin(rt: AuthRuntime): AuthState {
  rt.generation++;
  rt.controller?.abort();
  rt.controller = undefined;
  if (rt.state.status === "starting" || rt.state.status === "pending") {
    return publishState(rt, { status: "cancelled", code: null, url: null, message: "GitHub sign-in cancelled." });
  }
  return { ...rt.state };
}

export function createAuthManager(options: AuthOptions = {}): AuthManager {
  const rt: AuthRuntime = {
    run: options.run ?? runGh,
    environment: options.environment ?? (() => process.env),
    onChange: options.onChange,
    state: { status: "idle", code: null, url: null, message: null },
    generation: 0,
    disposed: false,
  };
  const dispose = () => {
    if (rt.disposed) {
      return;
    }
    rt.disposed = true;
    cancelLogin(rt);
    options.signal?.removeEventListener("abort", dispose);
  };
  options.signal?.addEventListener("abort", dispose, { once: true });
  if (options.signal?.aborted) {
    dispose();
  }
  return {
    begin: () => beginLogin(rt),
    status: () => ({ ...rt.state }),
    cancel: () => cancelLogin(rt),
    logout: () => performLogout(rt),
    dispose,
  };
}
