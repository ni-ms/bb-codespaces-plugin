#!/usr/bin/env node
// Runs Qlty and prints the code-insights Markdown report (see code-insights-report.ts).
//
// Usage: node scripts/code-insights.ts [--base-dir <dir>] [--base-ref <sha>]
//   --base-dir  checkout of the comparison commit (enables before/after deltas)
//   --base-ref  commit to compare against for new lint issues and smells
// Requires the Qlty CLI on PATH and Node.js 22.18+ (built-in TypeScript type stripping).

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildReport, parseFunctionMetrics, sarifFindings, type Finding } from "./code-insights-report.ts";

function qlty(args: string[], cwd?: string): string {
  try {
    return execFileSync("qlty", [...args, "--no-upgrade-check"], {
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

function newFindings(command: string[], baseRef?: string): Finding[] {
  const args = baseRef ? [...command, "--upstream", baseRef] : [...command, "--all"];
  return sarifFindings(qlty(args));
}

function main(): void {
  const { values } = parseArgs({ options: { "base-dir": { type: "string" }, "base-ref": { type: "string" } } });
  const metrics = ["metrics", "--all", "--exclude-tests", "--functions", "--quiet"];
  const baseDir = values["base-dir"];
  const baseRef = values["base-ref"];
  process.stdout.write(buildReport({
    after: parseFunctionMetrics(qlty(metrics)),
    before: baseDir ? parseFunctionMetrics(qlty(metrics, baseDir)) : null,
    lint: newFindings(["check", "--sarif", "--no-fail", "--no-progress"], baseRef),
    smells: newFindings(["smells", "--sarif", "--quiet"], baseRef),
    compared: Boolean(baseRef),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
