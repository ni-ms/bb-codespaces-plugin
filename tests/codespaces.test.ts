import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, writeFile, chmod, rm, mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCodespacesClient, parseCodespaces, shellQuote, validateCodespaceName, validateMachineName, runGh,
  type CommandOptions,
} from "../codespaces.ts";

const apiItem = (name = "friendly-space-123") => ({
  name, display_name: "Development", state: "Available", repository: { full_name: "owner/repo" }, machine: { name: "basicLinux32gb" },
});
const apiPage = (items = [apiItem()]) => JSON.stringify({ codespaces: items });
const success = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });

// The remote scripts check this path to decide whether the Codespace runs systemd.
// Tests point it at a directory under their fake HOME so results do not depend on
// whether the machine running the tests (macOS, or GitHub's Ubuntu runners) has systemd.
const SYSTEMD_MARKER = "/run/systemd/system";
function withSystemdMarker(command: string, marker: string): string {
  assert.ok(command.includes(SYSTEMD_MARKER), "remote command no longer checks for systemd");
  return command.replaceAll(SYSTEMD_MARKER, marker);
}

async function executeShell(command: string, input: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", command], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Shell exited ${code}: ${stderr}`));
    });
    child.stdin.end(input);
  });
}

test("REST inventory normalizes machine fields and constructs only GitHub URLs", () => {
  assert.deepEqual(parseCodespaces(apiPage()), [{
    name: "friendly-space-123", displayName: "Development", state: "Available", repository: "owner/repo",
    machineName: "basicLinux32gb", url: "https://friendly-space-123.github.dev", hostId: null, hostStatus: null, hostPhase: null,
  }]);
  const [minimal] = parseCodespaces(JSON.stringify({ codespaces: [{ name: "abc", state: "Shutdown", repository: { full_name: "o/r" }, machine: null }] }));
  assert.equal(minimal?.displayName, "abc");
  assert.equal(minimal?.machineName, "Unknown");
});

test("malformed or hostile inventories fail closed", () => {
  for (const raw of ["not json", "[]", '{"codespaces":null}', '{"codespaces":[{"name":"bad"}]}', apiPage([apiItem("--all")])]) {
    assert.throws(() => parseCodespaces(raw));
  }
  assert.throws(() => parseCodespaces(apiPage(Array.from({ length: 101 }, (_, i) => apiItem(`space-${i}`)))));
});

test("inventory pagination reads later pages rather than silently hiding Codespaces", async () => {
  const calls: string[][] = [];
  const client = createCodespacesClient(async argv => {
    calls.push(argv);
    return success(calls.length === 1 ? apiPage(Array.from({ length: 100 }, (_, i) => apiItem(`space-${i}`))) : apiPage([apiItem("last-space")]));
  });
  const inventory = await client.list();
  assert.equal(inventory.length, 101);
  assert.equal(inventory.at(-1)?.name, "last-space");
  assert.deepEqual(calls.map(argv => argv.at(-1)), ["/user/codespaces?per_page=100&page=1", "/user/codespaces?per_page=100&page=2"]);
});

test("pagination has a hard bound and reports incomplete inventory", async () => {
  let calls = 0;
  const client = createCodespacesClient(async () => { calls++; return success(apiPage(Array.from({ length: 100 }, (_, i) => apiItem(`space-${i}`)))); });
  await assert.rejects(client.list(), /1,000|1000/);
  assert.equal(calls, 10);
});

test("auth, not-found, conflict, ssh, and generic CLI failures map cleanly", async () => {
  const secret = "gho_do_not_log_this_secret";
  const cases = [
    { stderr: `HTTP 403: missing codespace scope ${secret}`, match: /gh auth refresh -h github.com -s codespace/ },
    { stderr: `HTTP 404: Not Found ${secret}`, match: /not found or is inaccessible/i },
    { stderr: `HTTP 409: Conflict ${secret}`, match: /already changing/i },
    { stderr: `error editing codespace: codespace is disabled while it has a pending operation: Changing machine types... ${secret}`, match: /already changing/i },
    { stderr: `HTTP 422: spending limit reached ${secret}`, match: /billing limits/i },
    { stderr: `HTTP 422: Validation Failed ${secret}`, match: /rejected this Codespaces change/i },
    { stderr: `sshd handshake failed ${secret}`, match: /Could not SSH/i },
    { stderr: `unexpected server error ${secret}`, match: /GitHub could not complete/i },
  ];
  for (const entry of cases) {
    const client = createCodespacesClient(async () => ({ exitCode: 1, stdout: secret, stderr: entry.stderr }));
    await assert.rejects(client.list(), (error: Error) => {
      assert.match(error.message, entry.match);
      assert.doesNotMatch(error.message, /gho_do_not_log/);
      return true;
    });
  }
});

test("start, stop, and delete use explicit argv and reject injection before invoking gh", async () => {
  const calls: { argv: string[]; options?: CommandOptions }[] = [];
  const client = createCodespacesClient(async (argv, options) => { calls.push({ argv, options }); return success(); });
  const controller = new AbortController();
  await client.start("friendly-space", controller.signal);
  await client.stop("friendly-space", controller.signal);
  await client.delete("friendly-space", controller.signal);
  assert.deepEqual(calls.map(call => call.argv), [
    ["api", "--hostname", "github.com", "--method", "POST", "/user/codespaces/friendly-space/start"],
    ["codespace", "stop", "--codespace", "friendly-space"],
    ["codespace", "delete", "--codespace", "friendly-space", "--force"],
  ]);
  assert.equal(calls[0]?.options?.signal, controller.signal);
  assert.equal(calls[2]?.options?.signal, controller.signal);
  for (const name of ["--all", "abc/stop", "space;false", "space\nfalse"]) {
    await assert.rejects(client.start(name));
    await assert.rejects(client.stop(name));
    await assert.rejects(client.delete(name));
    assert.throws(() => client.executor(name));
    assert.throws(() => validateCodespaceName(name));
  }
  assert.equal(calls.length, 3);
});

test("machine listing and change use explicit argv and reject invalid machine names", async () => {
  const calls: string[][] = [];
  const client = createCodespacesClient(async argv => {
    calls.push(argv);
    return success(argv[0] === "api" ? JSON.stringify({ machines: [{ name: "standardLinux32gb", display_name: "4 cores", cpus: 4, memory_in_bytes: 17179869184 }] }) : "");
  });
  assert.deepEqual(await client.codespaceMachines("friendly-space"), [{ name: "standardLinux32gb", displayName: "4 cores", cpus: 4, memoryBytes: 17179869184 }]);
  await client.changeMachine("friendly-space", "standardLinux32gb");
  assert.deepEqual(calls, [
    ["api", "--hostname", "github.com", "/user/codespaces/friendly-space/machines"],
    ["codespace", "edit", "--codespace", "friendly-space", "--machine=standardLinux32gb"],
  ]);
  for (const machine of ["--all", "-x", "a b", "a;b", ""]) {
    await assert.rejects(client.changeMachine("friendly-space", machine), /Invalid machine type/);
    assert.throws(() => validateMachineName(machine));
  }
  await assert.rejects(client.codespaceMachines("--all"));
  assert.equal(calls.length, 2);
});

test("remote shell quoting preserves arbitrary arguments without evaluation", () => {
  const values = ["", "simple", "a'b", "$(printf injection)", "`printf injection`", "spaces and\nnewlines", "; exit 9 #", "💻"];
  const script = "printf '%s\\0' " + values.map(shellQuote).join(" ");
  const actual = execFileSync("/bin/sh", ["-c", script]).toString().split("\0").slice(0, -1);
  assert.deepEqual(actual, values);
  assert.throws(() => shellQuote("nul\0byte"), /NUL/);
});

test("bootstrap transport keeps enrollment secrets on stdin, rejects empty commands, and sanitizes diagnostics", async () => {
  const calls: { argv: string[]; options?: CommandOptions }[] = [];
  const client = createCodespacesClient(async (argv, options) => {
    calls.push({ argv, options });
    return { exitCode: 1, stdout: "secret-bootstrap-bundle", stderr: "secret-bootstrap-bundle" };
  });
  await assert.rejects(
    client.executor("friendly-space").exec({ command: [], stdin: "", timeoutMs: 1000, signal: new AbortController().signal, onOutput() {} }),
    /empty remote command/i,
  );
  const messages: string[] = [];
  const controller = new AbortController();
  const result = await client.executor("friendly-space").exec({
    command: ["sh", "-c", "printf '%s' \"$VALUE\""], stdin: "secret-bootstrap-bundle", timeoutMs: 30000, signal: controller.signal,
    onOutput: message => messages.push(message),
  });
  assert.deepEqual(result, { exitCode: 1 });
  assert.equal(calls[0]?.options?.stdin, "secret-bootstrap-bundle");
  assert.equal(calls[0]?.options?.signal, controller.signal);
  assert.equal(calls[0]?.options?.timeoutMs, 10 * 60_000);
  assert.equal(JSON.stringify(calls[0]?.argv).includes("secret-bootstrap-bundle"), false);
  assert.equal(messages.join("").includes("secret-bootstrap-bundle"), false);
  assert.deepEqual(calls[0]?.argv.slice(0, 8), ["codespace", "ssh", "--codespace", "friendly-space", "--", "-T", "-o", "BatchMode=yes"]);
  assert.equal(calls[0]?.argv[8]?.includes("BB_INSTALL_SKIP_SERVICE=1"), true);
  assert.equal(calls[0]?.argv[8]?.endsWith("exec 'sh' '-c' 'printf '\\''%s'\\'' \"$VALUE\"'"), true);
});

test("bootstrap executor sets BB_INSTALL_SKIP_SERVICE without systemd, cleans orphaned identity, and preserves live hosts and stdin", async t => {
  const fakeHome = await mkdtemp(join(tmpdir(), "bb-codespaces-home-"));
  t.after(async () => { await rm(fakeHome, { recursive: true, force: true }); });
  const dataDir = join(fakeHome, ".bb-machines", "example.getbb.app");
  const npmFile = join(dataDir, "npm", "bin", "bb-app");
  const serviceDir = join(fakeHome, ".config", "systemd", "user");
  const staleService = join(serviceDir, "bb-host-daemon-example-getbb-app-host_dead.service");
  await mkdir(join(dataDir, "npm", "bin"), { recursive: true });
  await mkdir(serviceDir, { recursive: true });
  await writeFile(npmFile, "cached-binary");
  await writeFile(join(dataDir, "host-artifact.sha256"), "abc123\n");
  await writeFile(join(dataDir, "host-id"), "host_dead\n");
  await writeFile(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_dead", hostKey: "old-key" }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://example.getbb.app" }));
  await writeFile(staleService, "[Service]\n");

  const bundle = JSON.stringify({
    hostId: "host_new",
    serverUrl: "https://example.getbb.app",
    headers: { "x-bb-connect-machine": "secret-header-token" },
    credential: "secret-enroll-credential",
    expiresAt: Date.now() + 60_000,
  });
  const noSystemd = join(fakeHome, "no-systemd");
  let capturedRemoteCommand = "";
  const client = createCodespacesClient(async (argv, options) => {
    capturedRemoteCommand = argv[8] ?? "";
    const out = execFileSync("/bin/sh", ["-c", withSystemdMarker(capturedRemoteCommand, noSystemd)], {
      input: options?.stdin ?? "",
      env: { ...process.env, HOME: fakeHome, BB_INSTALL_SKIP_SERVICE: "" },
    }).toString();
    return { exitCode: 0, stdout: out, stderr: "" };
  });
  const result = await client.executor("friendly-space", { liveHostIds: new Set(["host_live"]) }).exec({
    command: ["node", "-e", "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({skip:process.env.BB_INSTALL_SKIP_SERVICE,stdin:s})))"],
    stdin: bundle,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    onOutput() {},
  });
  assert.equal(result.exitCode, 0);
  assert.equal(capturedRemoteCommand.includes("secret-header-token"), false);
  assert.equal(capturedRemoteCommand.includes("secret-enroll-credential"), false);
  const parsedOut = JSON.parse(execFileSync("/bin/sh", ["-c", withSystemdMarker(capturedRemoteCommand, noSystemd)], {
    input: bundle,
    env: { ...process.env, HOME: fakeHome, BB_INSTALL_SKIP_SERVICE: "" },
  }).toString());
  assert.equal(parsedOut.skip, "1");
  assert.equal(parsedOut.stdin, bundle);
  await assert.rejects(stat(join(dataDir, "host-id")));
  await assert.rejects(stat(join(dataDir, "auth.json")));
  await assert.rejects(stat(join(dataDir, "config.json")));
  await assert.rejects(stat(staleService));
  assert.equal(await readFile(npmFile, "utf8"), "cached-binary");

  await writeFile(join(dataDir, "host-id"), "host_live\n");
  await writeFile(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_live", hostKey: "live-key" }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://example.getbb.app" }));
  await client.executor("friendly-space", { liveHostIds: new Set(["host_live"]) }).exec({
    command: ["true"], stdin: bundle, timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
  assert.equal((await readFile(join(dataDir, "host-id"), "utf8")).trim(), "host_live");

  await writeFile(join(dataDir, "host-id"), "host_other_server\n");
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://different.getbb.app" }));
  await client.executor("friendly-space", { liveHostIds: new Set(["host_live"]) }).exec({
    command: ["true"], stdin: bundle, timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
  assert.equal((await readFile(join(dataDir, "host-id"), "utf8")).trim(), "host_other_server");

  for (const badStdin of [
    "not-json",
    JSON.stringify({ hostId: "host_1", serverUrl: "ftp://example.com" }),
    JSON.stringify({ hostId: "host_1", serverUrl: "https://user:pass@example.com" }),
    JSON.stringify({ hostId: "host_1", serverUrl: "https://.../path" }),
    JSON.stringify({ hostId: "host_1", serverUrl: "https://./path" }),
    JSON.stringify({ hostId: "host_1", serverUrl: "https://../path" }),
    "{}",
  ]) {
    await client.executor("friendly-space", { liveHostIds: new Set() }).exec({
      command: ["true"], stdin: badStdin, timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
    });
  }
});

test("start preflight clears stale PID files and disconnected daemons, while preserving connected daemons", async t => {
  const fakeHome = await mkdtemp(join(tmpdir(), "bb-codespaces-start-"));
  t.after(async () => { await rm(fakeHome, { recursive: true, force: true }); });
  const dataDir = join(fakeHome, ".bb-machines", "example.getbb.app");
  const serviceDir = join(fakeHome, ".config", "systemd", "user");
  const staleService = join(serviceDir, "bb-host-daemon-example-getbb-app-host_resume.service");
  await mkdir(dataDir, { recursive: true });
  await mkdir(serviceDir, { recursive: true });
  await writeFile(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_resume", hostKey: "k" }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://example.getbb.app" }));
  await writeFile(join(dataDir, "install-daemon.pid"), `${process.pid}\n`);
  await writeFile(staleService, "[Service]\n");

  let observedStdin = "";
  const client = createCodespacesClient(async (argv, options) => {
    observedStdin = await executeShell(withSystemdMarker(argv[8] ?? "", join(fakeHome, "no-systemd")), options?.stdin ?? "", {
      ...process.env,
      HOME: fakeHome,
      BB_INSTALL_SKIP_SERVICE: "",
    });
    return { exitCode: 0, stdout: observedStdin, stderr: "" };
  });
  await client.executor("friendly-space").exec({
    command: ["sh", "-s", "--", "--start", "--host-id", "host_resume"],
    stdin: "printf '%s' \"$BB_INSTALL_SKIP_SERVICE:$*\"",
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    onOutput() {},
  });
  assert.equal(observedStdin, "1:--start --host-id host_resume");
  await assert.rejects(stat(join(dataDir, "install-daemon.pid")));
  await assert.rejects(stat(staleService));

  let connectedFlag = false;
  const statusServer = createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hostId: "host_resume", serverUrl: "https://example.getbb.app", connected: connectedFlag }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => statusServer.listen(0, "127.0.0.1", resolve));
  t.after(() => statusServer.close());
  const addr = statusServer.address() as { port: number };
  await writeFile(join(dataDir, "host-daemon-port"), `${addr.port}\n`);

  const spawnDummyDaemon = () => spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "host-daemon", dataDir], { stdio: "ignore" });

  const disconnectedDaemon = spawnDummyDaemon();
  t.after(() => { try { disconnectedDaemon.kill("SIGKILL"); } catch {} });
  await writeFile(join(dataDir, "install-daemon.pid"), `${disconnectedDaemon.pid}\n`);
  await client.executor("friendly-space").exec({
    command: ["sh", "-s", "--", "--start", "--host-id", "host_resume"],
    stdin: "true", timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
  await assert.rejects(stat(join(dataDir, "install-daemon.pid")));

  const unrelatedDaemon = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "host-daemon", "unrelated"], { stdio: "ignore" });
  t.after(() => { try { unrelatedDaemon.kill("SIGKILL"); } catch {} });
  await writeFile(join(dataDir, "install-daemon.pid"), `${unrelatedDaemon.pid}\n`);
  await client.executor("friendly-space").exec({
    command: ["sh", "-s", "--", "--start", "--host-id", "host_resume"],
    stdin: "true", timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
  assert.doesNotThrow(() => process.kill(unrelatedDaemon.pid!, 0));

  connectedFlag = true;
  const connectedDaemon = spawnDummyDaemon();
  t.after(() => { try { connectedDaemon.kill("SIGKILL"); } catch {} });
  await writeFile(join(dataDir, "install-daemon.pid"), `${connectedDaemon.pid}\n`);
  await client.executor("friendly-space").exec({
    command: ["sh", "-s", "--", "--start", "--host-id", "host_resume"],
    stdin: "true", timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
  assert.equal((await readFile(join(dataDir, "install-daemon.pid"), "utf8")).trim(), `${connectedDaemon.pid}`);

  await client.executor("friendly-space").exec({
    command: ["sh", "-s", "--", "--start"],
    stdin: "true", timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {},
  });
});

test("on systemd Codespaces, setup keeps BB's service and its unit files while still cleaning orphaned identity", async t => {
  const fakeHome = await mkdtemp(join(tmpdir(), "bb-codespaces-systemd-"));
  t.after(async () => { await rm(fakeHome, { recursive: true, force: true }); });
  const systemd = join(fakeHome, "run-systemd");
  await mkdir(systemd, { recursive: true });
  const dataDir = join(fakeHome, ".bb-machines", "example.getbb.app");
  const serviceDir = join(fakeHome, ".config", "systemd", "user");
  const orphanService = join(serviceDir, "bb-host-daemon-example-getbb-app-host_dead.service");
  const resumeService = join(serviceDir, "bb-host-daemon-example-getbb-app-host_resume.service");
  await mkdir(dataDir, { recursive: true });
  await mkdir(serviceDir, { recursive: true });
  await writeFile(orphanService, "[Service]\n");
  await writeFile(resumeService, "[Service]\n");
  await writeFile(join(dataDir, "host-id"), "host_dead\n");
  await writeFile(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_dead", hostKey: "old-key" }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://example.getbb.app" }));

  const run = (command: string[], stdin: string, liveHostIds?: Set<string>) => {
    let output = "";
    const runner = createCodespacesClient(async (argv, options) => {
      output = await executeShell(withSystemdMarker(argv[8] ?? "", systemd), options?.stdin ?? "", {
        ...process.env,
        HOME: fakeHome,
        BB_INSTALL_SKIP_SERVICE: "",
      });
      return { exitCode: 0, stdout: output, stderr: "" };
    });
    return runner.executor("friendly-space", liveHostIds ? { liveHostIds } : undefined)
      .exec({ command, stdin, timeoutMs: 30_000, signal: new AbortController().signal, onOutput() {} })
      .then(() => output);
  };

  const bundle = JSON.stringify({ hostId: "host_new", serverUrl: "https://example.getbb.app" });
  const enrollOut = await run(["sh", "-c", "printf '%s' \"$BB_INSTALL_SKIP_SERVICE\""], bundle, new Set(["host_live"]));
  assert.equal(enrollOut, "");
  await assert.rejects(stat(join(dataDir, "host-id")));
  await assert.rejects(stat(join(dataDir, "auth.json")));
  await stat(orphanService);

  await writeFile(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_resume", hostKey: "k" }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({ serverUrl: "https://example.getbb.app" }));
  await writeFile(join(dataDir, "install-daemon.pid"), `${process.pid}\n`);
  const startOut = await run(["sh", "-s", "--", "--start", "--host-id", "host_resume"], "printf '%s' \"$BB_INSTALL_SKIP_SERVICE:$*\"");
  assert.equal(startOut, ":--start --host-id host_resume");
  await assert.rejects(stat(join(dataDir, "install-daemon.pid")));
  await stat(resumeService);
});

test("bootstrap failure diagnostics map known errors to static hints without leaking remote output", async () => {
  const secret = "bbcm_very_secret_header_value";
  const cases = [
    { stderr: `getting full codespace details: HTTP 404: Not Found ${secret}`, match: /not found for the active GitHub account/i },
    { stderr: `HTTP 403: missing codespace scope ${secret}`, match: /GitHub CLI authentication/i },
    { stderr: `Machine installation was not found. ${secret}`, match: /container rebuild/i },
    { stderr: `/home/codespace/.bb-machines/a on this computer belongs to machine host_1, not host_2. ${secret}`, match: /live BB machine installation/ },
    { stderr: `Node.js 20.0.0 is too old ${secret}`, match: /Node\.js 22\.19/ },
    { stderr: `bb-app installation requires npm ${secret}`, match: /npm is required/ },
    { stderr: `bb-app installation requires curl ${secret}`, match: /curl is required/ },
    { stderr: `The bb host daemon did not connect to https://example.com ${secret}`, match: /reach or authenticate/ },
    { stderr: `sshd handshake failed ${secret}`, match: /SSH transport failed/ },
    { stderr: `generic unknown error ${secret}`, match: /Check Node\.js/ },
  ];
  for (const item of cases) {
    const client = createCodespacesClient(async () => ({ exitCode: 1, stdout: secret, stderr: item.stderr }));
    const messages: string[] = [];
    await client.executor("friendly-space").exec({
      command: ["true"], stdin: "", timeoutMs: 30_000, signal: new AbortController().signal, onOutput: m => messages.push(m),
    });
    const text = messages.join("");
    assert.match(text, /Remote BB setup command failed/);
    assert.match(text, item.match);
    assert.equal(text.includes(secret), false);
  }
});

async function fakeGh(t: TestContext, script: string) {
  const directory = await mkdtemp(join(tmpdir(), "bb-codespaces-test-"));
  const executable = join(directory, "gh");
  await writeFile(executable, `#!${process.execPath}\n${script}\n`);
  await chmod(executable, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => { process.env.PATH = oldPath; await rm(directory, { recursive: true, force: true }); });
}

test("runGh passes stdin and argv directly without a local shell", async t => {
  await fakeGh(t, `let input='';process.stdin.on('data', chunk=>input+=chunk);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({argv:process.argv.slice(2), input, prompt:process.env.GH_PROMPT_DISABLED})));`);
  const result = await runGh(["literal", "$(echo injected)", "semi;colon"], { stdin: "private-input", timeoutMs: 5000 });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { argv: ["literal", "$(echo injected)", "semi;colon"], input: "private-input", prompt: "1" });
});

test("runGh streams stderr chunks and forwards exit codes without stdin option", async t => {
  await fakeGh(t, `process.stderr.write("err-part");process.exit(7);`);
  const seen: string[] = [];
  const result = await runGh(["status"], { onOutput: chunk => seen.push(chunk), timeoutMs: 5000 });
  assert.equal(result.exitCode, 7);
  assert.equal(result.stderr, "err-part");
  assert.deepEqual(seen, ["err-part"]);
});

test("runGh handles missing gh with an installation hint", async t => {
  const oldPath = process.env.PATH;
  process.env.PATH = "/path/that/does/not/exist";
  t.after(() => { process.env.PATH = oldPath; });
  await assert.rejects(runGh(["api"], { timeoutMs: 5000 }), /not installed|PATH/);
});

test("runGh ignores stdin errors after the child exits", async t => {
  await fakeGh(t, "process.exit(0);");
  const result = await runGh(["status"], { stdin: "x".repeat(8 * 1024 * 1024), timeoutMs: 5000 });
  assert.equal(result.exitCode, 0);
});

test("runGh uses default options and maps signal exits to a nonzero result", async t => {
  await fakeGh(t, "process.kill(process.pid, 'SIGTERM');");
  const result = await runGh(["status"]);
  assert.equal(result.exitCode, 1);
});

test("runGh uses direct child signals when process groups are unavailable", async t => {
  await fakeGh(t, "process.stdin.resume();setInterval(()=>{},1000);");
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  t.after(() => {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  });
  await assert.rejects(runGh(["ssh"], { timeoutMs: 60 }), /timed out/);
});

test("runGh contains process-group signal failures", async t => {
  await fakeGh(t, "setTimeout(()=>process.exit(0),100);");
  const kill = process.kill;
  process.kill = (() => { throw new Error("process group unavailable"); }) as typeof process.kill;
  t.after(() => { process.kill = kill; });
  await assert.rejects(runGh(["ssh"], { timeoutMs: 10 }), /timed out/);
});

test("runGh handles non-ENOENT spawn error cleanly", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bb-codespaces-badperm-"));
  const executable = join(directory, "gh");
  await writeFile(executable, "#!/bin/sh\necho hi\n");
  await chmod(executable, 0o644);
  const oldPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => { process.env.PATH = oldPath; await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(runGh(["api"], { timeoutMs: 5000 }), /Could not launch GitHub CLI/);
});

test("runGh times out and terminates a stalled transport", async t => {
  await fakeGh(t, "process.stdin.resume();setInterval(()=>{},1000);");
  await assert.rejects(runGh(["ssh"], { timeoutMs: 60 }), /timed out/);
});

test("runGh escalates SIGKILL if child ignores SIGTERM", async t => {
  await fakeGh(t, "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);");
  await assert.rejects(runGh(["ssh"], { timeoutMs: 300 }), /timed out/);
});

test("runGh aborts active and pre-aborted operations", async t => {
  await fakeGh(t, "process.stdin.resume();setInterval(()=>{},1000);");
  const controller = new AbortController();
  const pending = runGh(["ssh"], { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(), 60);
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(runGh(["ssh"], { signal: controller.signal, timeoutMs: 5000 }), /cancelled/);
});

test("runGh bounds combined output instead of buffering indefinitely", async t => {
  await fakeGh(t, "process.stdout.write('x'.repeat(3*1024*1024));setInterval(()=>{},1000);");
  await assert.rejects(runGh(["api"], { timeoutMs: 5000 }), /2 MiB|limit/);
});

test("repository choices are bounded, deduplicated, and mark incomplete search", async () => {
  const client = createCodespacesClient(async () => success(JSON.stringify([{ full_name: "owner/repo" }, { full_name: "owner/repo" }])));
  assert.deepEqual(await client.repositories(), { repositories: ["owner/repo"], truncated: false });
  const truncated = createCodespacesClient(async () => success(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ full_name: `owner/repo-${i}` })))));
  assert.equal((await truncated.repositories()).truncated, true);
  const malformed = createCodespacesClient(async () => success('[{"full_name":"owner/repo/../../outside"}]'));
  await assert.rejects(malformed.repositories(), /unexpected repository/);
});

test("machine discovery uses the selected repository and validates returned machine data", async () => {
  const argvCalls: string[][] = [];
  const client = createCodespacesClient(async argv => {
    argvCalls.push(argv);
    return success(JSON.stringify({ machines: [{ name: "basicLinux32gb", display_name: "2 cores", cpus: 2, memory_in_bytes: 8589934592 }] }));
  });
  assert.deepEqual(await client.machines("owner/repo"), [{ name: "basicLinux32gb", displayName: "2 cores", cpus: 2, memoryBytes: 8589934592 }]);
  assert.equal(argvCalls[0]?.at(-1), "/repos/owner/repo/codespaces/machines");
  await assert.rejects(client.machines("owner/.."), /valid GitHub repository/);
  assert.equal(argvCalls.length, 1);
  const malformed = createCodespacesClient(async () => success('{"machines":[{"name":"x","display_name":"x","cpus":-2,"memory_in_bytes":1}]}'));
  await assert.rejects(malformed.machines("owner/repo"), /unexpected.*machine/);
});

const creationInput = {
  requestId: "1ab516ce-ccad-4f6d-9d0f-e0f5e1d23e55", repository: "owner/repo", machine: "basicLinux32gb",
  ref: "feature/ship-it", displayName: "My workspace", idleTimeoutMinutes: 45,
};

test("creation resolves repository identity and machine availability before sending a private JSON request", async () => {
  const calls: { argv: string[]; options?: CommandOptions }[] = [];
  const controller = new AbortController();
  const client = createCodespacesClient(async (argv, options) => {
    calls.push({ argv, options });
    if (argv.at(-1) === "/repos/owner/repo") return success('{"id":1234}');
    if (argv.at(-1) === "/repos/owner/repo/codespaces/machines") return success('{"machines":[{"name":"basicLinux32gb","display_name":"2 cores","cpus":2,"memory_in_bytes":8589934592}]}');
    assert.deepEqual(argv, ["api", "--hostname", "github.com", "--method", "POST", "/user/codespaces", "--input", "-"]);
    return success(JSON.stringify(apiItem()));
  });
  const created = await client.create(creationInput, controller.signal);
  assert.equal(created.name, "friendly-space-123");
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(calls[2]!.options!.stdin!), {
    repository_id: 1234, machine: "basicLinux32gb", ref: "feature/ship-it", display_name: "My workspace",
    idle_timeout_minutes: 45, multi_repo_permissions_opt_out: true,
  });
  assert.equal(calls[2]!.options!.signal, controller.signal);
  assert.equal(calls[2]!.options!.timeoutMs, 120000);
  assert.equal(calls[2]!.argv.includes(creationInput.requestId), false);

  await client.create({
    requestId: creationInput.requestId,
    repository: creationInput.repository,
    machine: creationInput.machine,
    idleTimeoutMinutes: 30,
  });
  assert.deepEqual(JSON.parse(calls[5]!.options!.stdin!), {
    repository_id: 1234,
    machine: "basicLinux32gb",
    idle_timeout_minutes: 30,
    multi_repo_permissions_opt_out: true,
  });

  const badRepoIdClient = createCodespacesClient(async argv => argv.at(-1) === "/repos/owner/repo" ? success("{}") : success("{}"));
  await assert.rejects(badRepoIdClient.create(creationInput), /unexpected repository identity/);

  const badCreateRespClient = createCodespacesClient(async argv => {
    if (argv.at(-1) === "/repos/owner/repo") return success('{"id":1234}');
    if (argv.at(-1) === "/repos/owner/repo/codespaces/machines") return success('{"machines":[{"name":"basicLinux32gb","display_name":"2 cores","cpus":2,"memory_in_bytes":8589934592}]}');
    return success("{bad");
  });
  await assert.rejects(badCreateRespClient.create(creationInput), /unexpected Codespace response/);
});

test("creation rejects stale machine selections and invalid settings before allocating compute", async () => {
  const calls: string[][] = [];
  const client = createCodespacesClient(async argv => {
    calls.push(argv);
    if (argv.at(-1) === "/repos/owner/repo") return success('{"id":1234}');
    return success('{"machines":[]}');
  });
  await assert.rejects(client.create(creationInput), /machine.*no longer available/);
  assert.equal(calls.some(argv => argv.includes("POST")), false);
  await assert.rejects(client.create({ ...creationInput, idleTimeoutMinutes: 999 }), /settings.*invalid/);
  assert.equal(calls.length, 2);
});

test("creation does not automatically retry an uncertain vendor POST", async () => {
  let posts = 0;
  const client = createCodespacesClient(async argv => {
    if (argv.at(-1) === "/repos/owner/repo") return success('{"id":1234}');
    if (argv.at(-1) === "/repos/owner/repo/codespaces/machines") return success('{"machines":[{"name":"basicLinux32gb","display_name":"2 cores","cpus":2,"memory_in_bytes":8589934592}]}');
    posts++;
    throw new Error("transport disconnected after sending request");
  });
  await assert.rejects(client.create(creationInput), /transport disconnected/);
  assert.equal(posts, 1);
});
