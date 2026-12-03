#!/usr/bin/env node
// Runs Qlty and prints the code-insights Markdown report (see code-insights-report.ts).
//
// Usage: node scripts/code-insights.ts
// Compares HEAD with its first parent: the base branch for a pull-request merge
// commit, or the previous commit on a push. Without a parent it reports on the
// whole codebase. Takes no arguments, so nothing external reaches the commands it runs.
// Requires git, the Qlty CLI, and Node.js 22.18+ (built-in TypeScript type stripping).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, parseFunctionMetrics, sarifFindings, type Finding } from "./code-insights-report.ts";

// Tools run from fixed install locations rather than a PATH lookup.
const TOOL_DIRS = ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".qlty", "bin")];
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const METRICS = ["metrics", "--all", "--exclude-tests", "--functions", "--quiet"];

function tool(name: "git" | "qlty"): string {
  const found = TOOL_DIRS.map(dir => join(dir, name)).find(path => existsSync(path));
  if (!found) {
    throw new Error(`${name} was not found in ${TOOL_DIRS.join(", ")}`);
  }
  return found;
}

function run(name: "git" | "qlty", args: string[], cwd?: string): string {
  try {
    return execFileSync(tool(name), args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    // `qlty check` exits non-zero when it finds issues; its report is still on stdout.
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim()) {
      return stdout;
    }
    throw error;
  }
}

function parentCommit(): string | null {
  try {
    const sha = run("git", ["rev-parse", "--verify", "--quiet", "HEAD^1"]).trim();
    return COMMIT_SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function qlty(args: string[], cwd?: string): string {
  return run("qlty", [...args, "--no-upgrade-check"], cwd);
}

function findings(command: string[], base: string | null): Finding[] {
  return sarifFindings(qlty(base ? [...command, "--upstream", base] : [...command, "--all"]));
}

function baseMetrics(base: string) {
  const dir = mkdtempSync(join(tmpdir(), "code-insights-base-"));
  try {
    run("git", ["worktree", "add", "--detach", dir, base]);
    return parseFunctionMetrics(qlty(METRICS, dir));
  } finally {
    try {
      run("git", ["worktree", "remove", "--force", dir]);
    } catch {
      // The worktree was never added; the directory cleanup below is enough.
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  const base = parentCommit();
  process.stdout.write(buildReport({
    after: parseFunctionMetrics(qlty(METRICS)),
    before: base ? baseMetrics(base) : null,
    lint: findings(["check", "--sarif", "--no-fail", "--no-progress"], base),
    smells: findings(["smells", "--sarif", "--quiet"], base),
    compared: Boolean(base),
  }));
}

main();
