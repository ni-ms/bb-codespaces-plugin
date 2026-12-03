import test from "node:test";
import assert from "node:assert/strict";
import { createAuthManager } from "../auth.ts";
import { CodespacesError, type CommandOptions, type CommandResult } from "../codespaces.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const ok = { exitCode: 0, stdout: "", stderr: "" };

test("device login shows only the one-time code and uses GitHub's fixed verification URL", async t => {
  const pending = deferred<CommandResult>();
  let args: string[] = [];
  let runOptions: CommandOptions | undefined;
  let notifications = 0;
  const manager = createAuthManager({
    environment: () => ({}), onChange: () => { notifications++; },
    run: async (argv, options) => { args = argv; runOptions = options; return pending.promise; },
  });
  t.after(() => manager.dispose());
  assert.deepEqual(manager.status(), { status: "idle", code: null, url: null, message: null });
  assert.equal(manager.begin().status, "starting");
  await flush();
  assert.deepEqual(args, ["auth", "login", "--hostname", "github.com", "--web", "--git-protocol", "https", "--scopes", "codespace", "--skip-ssh-key", "--clipboard=false"]);
  assert.equal(runOptions?.timeoutMs, 15 * 60 * 1000);
  assert.equal(runOptions?.stdin, "");
  assert.equal(runOptions?.signal?.aborted, false);
  runOptions?.onOutput?.("secret-token-should-not-escape\n\x1b[32m! First copy your one-");
  runOptions?.onOutput?.("time code: abcd-efgh\x1b[0m\nOpen https://attacker.invalid to continue\n");
  runOptions?.onOutput?.("still ABCD-EFGH waiting");
  const state = manager.status();
  assert.equal(state.status, "pending");
  assert.equal(state.code, "ABCD-EFGH");
  assert.equal(state.url, "https://github.com/login/device");
  assert.doesNotMatch(JSON.stringify(state), /secret-token|attacker/);
  const snapshot = manager.status();
  snapshot.code = "MUTATED";
  assert.equal(manager.status().code, "ABCD-EFGH");
  pending.resolve({ ...ok, stdout: "credential-output", stderr: "credential-output" });
  await flush();
  assert.equal(manager.status().status, "success");
  assert.equal(manager.status().code, null);
  assert.equal(manager.status().url, null);
  assert.doesNotMatch(JSON.stringify(manager.status()), /credential-output/);
  assert.ok(notifications >= 3);
});

test("begin during an active login reuses the session rather than spawning another process", async t => {
  const pending = deferred<CommandResult>();
  let calls = 0;
  const manager = createAuthManager({ environment: () => ({}), run: async () => { calls++; return pending.promise; } });
  t.after(() => manager.dispose());
  manager.begin(); manager.begin();
  await flush();
  manager.begin();
  assert.equal(calls, 1);
  pending.resolve(ok);
  await flush();
});

test("cancel aborts the process, clears the device code, and ignores late success or output", async t => {
  const pending = deferred<CommandResult>();
  let runOptions: CommandOptions | undefined;
  const manager = createAuthManager({ environment: () => ({}), run: async (_argv, options) => { runOptions = options; return pending.promise; } });
  t.after(() => manager.dispose());
  manager.begin(); await flush();
  runOptions?.onOutput?.("First copy your one-time code: ABCD-EFGH");
  assert.equal(manager.cancel().status, "cancelled");
  assert.equal(runOptions?.signal?.aborted, true);
  assert.equal(manager.status().code, null);
  runOptions?.onOutput?.("First copy your one-time code: LATE-CODE");
  pending.resolve(ok); await flush();
  assert.equal(manager.status().status, "cancelled");
});

test("a cancelled attempt cannot overwrite a newer attempt's device code", async t => {
  const attempts: { options?: CommandOptions; pending: ReturnType<typeof deferred<CommandResult>> }[] = [];
  const manager = createAuthManager({ environment: () => ({}), run: async (_argv, options) => {
    const pending = deferred<CommandResult>(); attempts.push({ options, pending }); return pending.promise;
  } });
  t.after(() => manager.dispose());
  manager.begin(); await flush(); manager.cancel(); manager.begin(); await flush();
  assert.equal(attempts.length, 2);
  attempts[1]!.options?.onOutput?.("First copy your one-time code: NEWC-ODE1");
  attempts[0]!.options?.onOutput?.("First copy your one-time code: OLDC-ODE1");
  attempts[0]!.pending.resolve(ok); await flush();
  assert.equal(manager.status().status, "pending");
  assert.equal(manager.status().code, "NEWC-ODE1");
  attempts[1]!.pending.resolve(ok); await flush();
  assert.equal(manager.status().status, "success");
});

test("server token overrides are explained without attempting or exposing credentials", async () => {
  for (const environment of [{ GH_TOKEN: "private-env-token" }, { GITHUB_TOKEN: "private-env-token" }]) {
    let calls = 0;
    const manager = createAuthManager({ environment: () => environment, run: async () => { calls++; return ok; } });
    const state = manager.begin(); await flush();
    assert.equal(state.status, "error");
    assert.match(state.message!, /environment token overrides/);
    assert.doesNotMatch(JSON.stringify(state), /private-env-token/);
    assert.equal(calls, 0);
    manager.dispose();
  }
});

test("login failures and missing CLI errors give fixed diagnostics without leaking raw output", async () => {
  for (const outcome of [
    { exitCode: 1, stdout: "secret-cli-output", stderr: "secret-cli-output" },
    new Error("secret-cli-output"),
    new CodespacesError("GitHub CLI not installed or missing PATH secret-cli-output"),
  ]) {
    const manager = createAuthManager({ environment: () => ({}), run: async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    } });
    manager.begin(); await flush();
    assert.equal(manager.status().status, "error");
    assert.equal(manager.status().code, null);
    assert.doesNotMatch(JSON.stringify(manager.status()), /secret-cli-output/);
    if (outcome instanceof CodespacesError) assert.match(manager.status().message!, /Install gh/);
    manager.dispose();
  }
});

test("disposal and parent abort terminate login and prevent a new attempt", async () => {
  for (const preAborted of [false, true]) {
    const lifetime = new AbortController();
    if (preAborted) lifetime.abort();
    let runOptions: CommandOptions | undefined;
    const pending = deferred<CommandResult>();
    const manager = createAuthManager({ signal: lifetime.signal, environment: () => ({}), run: async (_argv, options) => { runOptions = options; return pending.promise; } });
    manager.begin(); await flush();
    if (!preAborted) { lifetime.abort(); assert.equal(runOptions?.signal?.aborted, true); }
    assert.equal(manager.begin().status, "error");
    pending.resolve(ok); await flush();
    assert.notEqual(manager.status().status, "success");
    manager.dispose(); manager.dispose();
  }
});

test("logout signs out through the GitHub CLI and covers failure, exception, and disposal", async t => {
  const calls: { argv: string[]; options?: CommandOptions }[] = [];
  const manager = createAuthManager({
    environment: () => ({}),
    run: async (argv, options) => { calls.push({ argv, options }); return { exitCode: 0, stdout: "", stderr: "" }; },
  });
  t.after(() => manager.dispose());
  assert.deepEqual(await manager.logout(), { status: "idle", code: null, url: null, message: "Signed out of GitHub on the BB server. Refresh the page to update the Codespaces sign-in state." });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, ["auth", "logout", "--hostname", "github.com"]);
  assert.equal(calls[0]!.options?.timeoutMs, 30_000);
  assert.equal(calls[0]!.options?.signal?.aborted, false);

  const failed = createAuthManager({
    environment: () => ({}),
    run: async () => ({ exitCode: 1, stdout: "secret", stderr: "secret" }),
  });
  const failState = await failed.logout();
  assert.equal(failState.status, "error");
  assert.doesNotMatch(JSON.stringify(failState), /secret/);

  const thrown = createAuthManager({
    environment: () => ({}),
    run: async () => { throw new Error("network crash"); },
  });
  const thrownState = await thrown.logout();
  assert.equal(thrownState.status, "error");
  assert.match(thrownState.message!, /could not finish/);

  manager.dispose();
  const disposedState = await manager.logout();
  assert.equal(disposedState.status, "error");
  assert.match(disposedState.message!, /reloaded/);
});

test("default environment and runner wiring fail safely", async t => {
  const oldToken = process.env.GH_TOKEN;
  const oldGithubToken = process.env.GITHUB_TOKEN;
  process.env.GH_TOKEN = "test-token";
  delete process.env.GITHUB_TOKEN;
  t.after(() => {
    if (oldToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = oldToken;
    if (oldGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = oldGithubToken;
  });
  const manager = createAuthManager();
  assert.match(manager.begin().message!, /environment token overrides/);
  manager.dispose();

  const oldPath = process.env.PATH;
  process.env.PATH = "/path/that/does/not/exist";
  t.after(() => { process.env.PATH = oldPath; });
  const missing = createAuthManager({ environment: () => ({}) });
  missing.begin();
  for (let attempt = 0; attempt < 20 && missing.status().status === "starting"; attempt++) {
    await flush();
  }
  assert.match(missing.status().message!, /Install gh/);
  missing.dispose();
});
