// Pure report logic for scripts/code-insights.ts. Builds a Markdown maintainability
// report in the spirit of Sigrid's pull-request feedback: risk profiles for unit size
// and unit complexity, the functions a change made worse, and new lint issues and smells.

export const MARKER = "<!-- code-insights -->";

// Thresholds follow the SIG/TÜViT maintainability model's unit risk categories.
export const SIZE_BANDS = [15, 30, 60];
export const COMPLEXITY_BANDS = [5, 10, 25];
const BAND_LABELS = ["Low", "Moderate", "High", "Very high"];
const ANSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");
const MAX_LISTED = 15;
const FUNCTION_TABLE_HEADER = ["| Function | File | McCabe | Cognitive | LOC |", "| --- | --- | --- | --- | --- |"];

export interface FunctionMetrics {
  file: string;
  name: string;
  cyclo: number;
  cognitive: number;
  loc: number;
}

export interface Finding {
  rule: string;
  file: string;
  line: number;
  message: string;
}

export interface Regression {
  row: FunctionMetrics;
  prev?: FunctionMetrics;
}

export interface ReportInput {
  after: FunctionMetrics[];
  before: FunctionMetrics[] | null;
  lint: Finding[];
  smells: Finding[];
  compared: boolean;
}

interface SarifLog {
  runs?: {
    results?: {
      ruleId?: string;
      message?: { text?: string };
      locations?: { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number } } }[];
    }[];
  }[];
}

function cellsOf(line: string): string[] {
  return line.split("|").map(cell => cell.trim());
}

function toRow(file: string, header: string[], line: string): FunctionMetrics {
  const values = cellsOf(line);
  const cell = (name: string) => values[header.indexOf(name)] ?? "";
  return { file, name: cell("function"), cyclo: Number(cell("cyclo")), cognitive: Number(cell("cognitive")), loc: Number(cell("loc")) };
}

/** Parses `qlty metrics --functions` output: a file name line followed by a function table. */
export function parseFunctionMetrics(text: string): FunctionMetrics[] {
  const rows: FunctionMetrics[] = [];
  let file = "";
  let header: string[] | null = null;
  for (const line of text.replace(ANSI, "").split("\n").map(raw => raw.trim())) {
    if (!line || /^-+\+/.test(line)) {
      continue;
    }
    if (!line.includes("|")) {
      file = line;
      header = null;
    } else if (header) {
      rows.push(toRow(file, header, line));
    } else {
      header = cellsOf(line);
    }
  }
  return rows;
}

export function bandOf(value: number, bands: number[]): number {
  const index = bands.findIndex(limit => value <= limit);
  return index === -1 ? bands.length : index;
}

/** Percentage of function code (by LOC) in each risk band. */
export function riskProfile(rows: FunctionMetrics[], metric: "loc" | "cyclo", bands: number[]): number[] {
  const totals = BAND_LABELS.map(() => 0);
  for (const row of rows) {
    totals[bandOf(row[metric], bands)]! += row.loc;
  }
  const sum = totals.reduce((a, b) => a + b, 0) || 1;
  return totals.map(value => Math.round((value / sum) * 1000) / 10);
}

function keyed(rows: FunctionMetrics[]): Map<string, FunctionMetrics> {
  const seen = new Map<string, number>();
  const out = new Map<string, FunctionMetrics>();
  for (const row of rows) {
    const base = `${row.file}::${row.name}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    out.set(count === 1 ? base : `${base}#${count}`, row);
  }
  return out;
}

function isRisky(row: FunctionMetrics): boolean {
  return bandOf(row.cyclo, COMPLEXITY_BANDS) >= 2 || bandOf(row.loc, SIZE_BANDS) >= 2;
}

/** Existing functions that got larger or more complex, plus new high-risk functions; worst first. */
export function regressions(before: FunctionMetrics[], after: FunctionMetrics[]): Regression[] {
  const old = keyed(before);
  const changes: Regression[] = [];
  for (const [key, row] of keyed(after)) {
    const prev = old.get(key);
    const worse = prev ? row.cyclo > prev.cyclo || row.loc > prev.loc : isRisky(row);
    if (worse) {
      changes.push({ row, prev });
    }
  }
  return changes.sort((a, b) => b.row.cyclo - a.row.cyclo || b.row.loc - a.row.loc);
}

/** Flattens SARIF results into findings. */
export function sarifFindings(text: string): Finding[] {
  const log = JSON.parse(text) as SarifLog;
  return (log.runs ?? []).flatMap(run => (run.results ?? []).map(result => {
    const location = result.locations?.[0]?.physicalLocation;
    return {
      rule: result.ruleId ?? "issue",
      file: location?.artifactLocation?.uri ?? "?",
      line: location?.region?.startLine ?? 0,
      message: (result.message?.text ?? "").split("\n")[0]!,
    };
  }));
}

export function rangeLabel(bands: number[], index: number): string {
  if (index === 0) {
    return `≤ ${bands[0]}`;
  }
  return index === bands.length ? `> ${bands.at(-1)}` : `${bands[index - 1]! + 1}–${bands[index]}`;
}

function profileTable(rows: FunctionMetrics[]): string {
  const size = riskProfile(rows, "loc", SIZE_BANDS);
  const complexity = riskProfile(rows, "cyclo", COMPLEXITY_BANDS);
  const lines = BAND_LABELS.map((label, index) =>
    `| ${label} | ${size[index]}% (${rangeLabel(SIZE_BANDS, index)}) | ${complexity[index]}% (${rangeLabel(COMPLEXITY_BANDS, index)}) |`);
  return ["| Risk | Unit size (LOC) | Unit complexity (McCabe) |", "| --- | --- | --- |", ...lines].join("\n");
}

function delta(prev: number | undefined, next: number): string {
  return prev === undefined || prev === next ? `${next}` : `${prev} → ${next}`;
}

function overflow(count: number): string {
  return count > MAX_LISTED ? `\n\n…and ${count - MAX_LISTED} more.` : "";
}

function regressionSection(changes: Regression[]): string {
  if (!changes.length) {
    return "No function got larger or more complex in this change.";
  }
  const lines = changes.slice(0, MAX_LISTED).map(({ row, prev }) =>
    `| \`${prev ? row.name : `${row.name} (new)`}\` | \`${row.file}\` | ${delta(prev?.cyclo, row.cyclo)} | ${delta(prev?.cognitive, row.cognitive)} | ${delta(prev?.loc, row.loc)} |`);
  return [...FUNCTION_TABLE_HEADER, ...lines].join("\n") + overflow(changes.length);
}

function findingsSection(findings: Finding[]): string {
  if (!findings.length) {
    return "None.";
  }
  const lines = findings.slice(0, MAX_LISTED).map(f => `- \`${f.file}:${f.line}\` **${f.rule}**: ${f.message}`);
  return lines.join("\n") + overflow(findings.length);
}

function hotspots(rows: FunctionMetrics[]): string {
  const top = [...rows].sort((a, b) => b.cyclo - a.cyclo || b.loc - a.loc).slice(0, 5);
  const lines = top.map(row => `| \`${row.name}\` | \`${row.file}\` | ${row.cyclo} | ${row.cognitive} | ${row.loc} |`);
  return [...FUNCTION_TABLE_HEADER, ...lines].join("\n");
}

export function buildReport({ after, before, lint, smells, compared }: ReportInput): string {
  const loc = after.reduce((sum, row) => sum + row.loc, 0);
  const scope = compared ? "introduced by this change" : "in the codebase";
  const changeSection = before
    ? ["### Functions this change made larger or more complex", regressionSection(regressions(before, after))]
    : [];
  return [
    MARKER,
    "## Code insights",
    `${after.length} functions, ${loc} lines of function code (tests excluded). Measured with Qlty; risk bands follow the SIG maintainability model.`,
    "### Risk profile",
    "Share of function code in each risk band. Lower bands are easier to understand, test, and change.",
    profileTable(after),
    ...changeSection,
    "### Most complex functions",
    hotspots(after),
    `### Lint issues ${scope}`,
    findingsSection(lint),
    `### Code smells ${scope}`,
    findingsSection(smells),
  ].join("\n\n") + "\n";
}
