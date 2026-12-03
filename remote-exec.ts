import { z } from "zod";
import { CodespacesError, type CommandResult } from "./gh-runner";

export interface ExecutorOptions {
  liveHostIds?: ReadonlySet<string> | null;
}

const HOST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const bootstrapTargetSchema = z.object({
  hostId: z.string().regex(HOST_ID_PATTERN),
  serverUrl: z.string().url(),
});

const NODE_PATH_SCRIPT = [
  "if ! command -v node >/dev/null 2>&1 || ! node -e 'const [M,m]=process.versions.node.split(\".\").map(Number);process.exit(M>22||(M===22&&m>=19)?0:1)' >/dev/null 2>&1; then",
  "for d in /usr/local/bin \"$HOME/.local/bin\" \"$HOME/.volta/bin\" /usr/local/share/nvm/current/bin /usr/local/share/nvm/versions/node/*/bin \"$HOME/.nvm/versions/node/\"*/bin \"$HOME/.local/share/fnm/node-versions/\"*/installation/bin; do",
  "[ -x \"$d/node\" ] && PATH=\"$d:$PATH\";",
  "done; export PATH;",
  "fi",
].join(" ");

const START_PREFLIGHT_SCRIPT = [
  "(async () => {",
  "const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), cp = require('node:child_process');",
  "const targetId = process.argv[1];",
  "const root = path.join(os.homedir(), '.bb-machines');",
  "let dirs = [];",
  "if (process.env.BB_DATA_DIR) dirs = [path.resolve(process.env.BB_DATA_DIR)];",
  "else { try { dirs = fs.readdirSync(root).map(n => path.join(root, n)); } catch {} }",
  "const norm = v => { const u = new URL(String(v)); if (u.hostname === 'localhost') u.hostname = '127.0.0.1'; return u.href.replace(/\\/+$/u, ''); };",
  "const isConnected = async (port, serverUrl) => {",
  "  try {",
  "    const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(750) });",
  "    if (!res.ok) return false;",
  "    const st = await res.json();",
  "    return st && st.hostId === targetId && norm(st.serverUrl) === norm(serverUrl) && st.connected === true;",
  "  } catch { return false; }",
  "};",
  "for (const dir of dirs) {",
  "  let hostId = '', serverUrl = '';",
  "  try { hostId = String(JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8')).hostId || '').trim(); } catch {}",
  "  if (hostId !== targetId) continue;",
  "  try { serverUrl = String(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).serverUrl || '').trim(); } catch {}",
  "  if (!fs.existsSync('/run/systemd/system') && serverUrl) {",
  "    try {",
  "      const sh = new URL(serverUrl).host.replace(/[^a-zA-Z0-9.-]/g, '-');",
  "      const slug = `${sh}-${targetId.replace(/[^a-zA-Z0-9_.-]/g, '-')}`.replace(/\\./g, '-');",
  "      fs.rmSync(path.join(os.homedir(), '.config', 'systemd', 'user', `bb-host-daemon-${slug}.service`), { force: true });",
  "    } catch {}",
  "  }",
  "  const port = (() => { try { return fs.readFileSync(path.join(dir, 'host-daemon-port'), 'utf8').trim(); } catch { return ''; } })();",
  "  if (/^[0-9]+$/.test(port) && serverUrl && await isConnected(port, serverUrl)) continue;",
  "  const pidFile = path.join(dir, 'install-daemon.pid');",
  "  try {",
  "    const pid = fs.readFileSync(pidFile, 'utf8').trim();",
  "    if (/^[1-9][0-9]*$/.test(pid) && pid !== '1') {",
  "      const cmd = cp.execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' });",
  "      if (cmd.includes('host-daemon') && (cmd.includes(dir) || cmd.includes(serverUrl))) {",
  "        process.kill(Number(pid), 'SIGTERM');",
  "        const end = Date.now() + 3000;",
  "        while (Date.now() < end) { try { process.kill(Number(pid), 0); } catch { break; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }",
  "      }",
  "    }",
  "  } catch {}",
  "  fs.rmSync(pidFile, { force: true });",
  "}",
  "})().catch(() => {});",
].join(" ");

const ORPHAN_CLEANUP_SCRIPT = [
  "const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), cp = require('node:child_process');",
  "const [serverHost, serverOrigin, targetId, liveCsv] = process.argv.slice(1);",
  "const live = new Set(liveCsv ? liveCsv.split(',') : []);",
  "const norm = v => { const u = new URL(String(v)); if (u.hostname === 'localhost') u.hostname = '127.0.0.1'; return u.href.replace(/\\/+$/u, ''); };",
  "const dataDir = process.env.BB_DATA_DIR || path.join(os.homedir(), '.bb-machines', serverHost);",
  "const read = f => { try { return fs.readFileSync(path.join(dataDir, f), 'utf8'); } catch { return ''; } };",
  "let installedId = read('host-id').trim();",
  "if (!installedId) { try { installedId = String(JSON.parse(read('auth.json')).hostId || '').trim(); } catch {} }",
  "if (!installedId || installedId === targetId || live.has(installedId)) process.exit(0);",
  "try { const cfg = JSON.parse(read('config.json') || '{}'); if (cfg.serverUrl && norm(cfg.serverUrl) !== norm(serverOrigin)) process.exit(0); } catch {}",
  "try {",
  "  const pid = read('install-daemon.pid').trim();",
  "  if (/^[1-9][0-9]*$/.test(pid) && pid !== '1') {",
  "    const cmd = cp.execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' });",
  "    if (cmd.includes('host-daemon') && (cmd.includes(dataDir) || cmd.includes(serverOrigin))) {",
  "      process.kill(Number(pid), 'SIGTERM');",
  "      const end = Date.now() + 3000;",
  "      while (Date.now() < end) { try { process.kill(Number(pid), 0); } catch { break; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }",
  "    }",
  "  }",
  "} catch {}",
  "for (const f of ['auth.json', 'config.json', 'host-id', 'install-daemon.pid', 'machine-suspended', '.config.json.lock']) fs.rmSync(path.join(dataDir, f), { force: true });",
  "if (!fs.existsSync('/run/systemd/system')) {",
  "  const slug = `${serverHost}-${installedId.replace(/[^a-zA-Z0-9_.-]/g, '-')}`.replace(/\\./g, '-');",
  "  fs.rmSync(path.join(os.homedir(), '.config', 'systemd', 'user', `bb-host-daemon-${slug}.service`), { force: true });",
  "}",
].join(" ");

const DIAGNOSTIC_RULES: readonly { pattern: RegExp; hint: string }[] = [
  {
    pattern: /codespace.{0,30}scope|scope.{0,30}codespace|HTTP 40[13]|authentication|not logged|gh auth|bad credentials|requires authentication/i,
    hint: "Reason: GitHub CLI authentication or codespace scope is unavailable for this Codespace.",
  },
  {
    pattern: /Machine installation was not found/i,
    hint: "Reason: The BB daemon installation on this Codespace is missing (for example after a container rebuild). Remove the machine in Settings → Machines and reconnect it.",
  },
  {
    pattern: /HTTP 404|not found/i,
    hint: "Reason: This Codespace was not found for the active GitHub account (it may have been deleted or belong to another GitHub login).",
  },
  {
    pattern: /belongs to machine .+ not /i,
    hint: "Reason: This Codespace already holds a live BB machine installation for this server.",
  },
  {
    pattern: /Node\.js .+ is too old|node is not on PATH/i,
    hint: "Reason: Node.js 22.19 or newer is required in the Codespace.",
  },
  {
    pattern: /requires npm/i,
    hint: "Reason: npm is required in the Codespace.",
  },
  {
    pattern: /requires curl/i,
    hint: "Reason: curl is required in the Codespace.",
  },
  {
    pattern: /did not connect to|Could not exchange machine enrollment credential|Could not download the server's bb-app package/i,
    hint: "Reason: The Codespace could not reach or authenticate back to the BB server.",
  },
  {
    pattern: /SSH|sshd|handshake|connection refused|Could not resolve/i,
    hint: "Reason: GitHub Codespaces SSH transport failed.",
  },
];

export function shellQuote(value: string): string {
  if (value.includes("\0")) {
    throw new CodespacesError("Remote command arguments cannot contain NUL bytes.");
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isPlainHttpOrigin(url: URL): boolean {
  const allowedProtocol = url.protocol === "http:" || url.protocol === "https:";
  const hasCredentialsOrQuery = Boolean(url.username || url.password || url.search || url.hash);
  return allowedProtocol && !hasCredentialsOrQuery;
}

function parseBootstrapTarget(stdin: string): { hostId: string; serverHost: string; serverOrigin: string } | null {
  try {
    const parsed = bootstrapTargetSchema.safeParse(JSON.parse(stdin));
    if (!parsed.success) {
      return null;
    }
    const url = new URL(parsed.data.serverUrl);
    if (!isPlainHttpOrigin(url)) {
      return null;
    }
    const serverHost = url.host.replace(/[^a-zA-Z0-9.-]/gu, "-");
    if (serverHost === "." || serverHost === "..") {
      return null;
    }
    return { hostId: parsed.data.hostId, serverHost, serverOrigin: url.href.replace(/\/+$/u, "") };
  } catch {
    return null;
  }
}

function extractStartHostId(command: string[]): string | null {
  if (!command.includes("--start")) {
    return null;
  }
  const flagIndex = command.indexOf("--host-id");
  const hostId = flagIndex >= 0 ? command[flagIndex + 1] : undefined;
  return hostId && HOST_ID_PATTERN.test(hostId) ? hostId : null;
}

export function buildRemoteExecCommand(command: string[], stdin: string, options?: ExecutorOptions): string {
  const parts: string[] = [
    NODE_PATH_SCRIPT,
    "if [ ! -d /run/systemd/system ]; then export BB_INSTALL_SKIP_SERVICE=1; fi",
  ];
  const target = options?.liveHostIds ? parseBootstrapTarget(stdin) : null;
  if (target && options?.liveHostIds) {
    const liveCsv = [...options.liveHostIds].filter(id => HOST_ID_PATTERN.test(id)).join(",");
    const cleanupArgs = [target.serverHost, target.serverOrigin, target.hostId, liveCsv].map(shellQuote).join(" ");
    parts.push(`if command -v node >/dev/null 2>&1; then node -e ${shellQuote(ORPHAN_CLEANUP_SCRIPT)} ${cleanupArgs} </dev/null >/dev/null 2>&1 || true; fi`);
  } else {
    const startHostId = extractStartHostId(command);
    if (startHostId) {
      parts.push(`if command -v node >/dev/null 2>&1; then node -e ${shellQuote(START_PREFLIGHT_SCRIPT)} ${shellQuote(startHostId)} </dev/null >/dev/null 2>&1 || true; fi`);
    }
  }
  parts.push(`exec ${command.map(shellQuote).join(" ")}`);
  return parts.join("; ");
}

export function bootstrapFailureDiagnostics(result: CommandResult): string {
  const text = `${result.stderr}\n${result.stdout}`;
  const lines = ["Remote BB setup command failed. Check Node.js, npm, curl, SSH, and server reachability."];
  const matched = DIAGNOSTIC_RULES.find(rule => rule.pattern.test(text));
  if (matched) {
    lines.push(matched.hint);
  }
  return `${lines.join("\n")}\n`;
}
