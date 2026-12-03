import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPLEXITY_BANDS,
  MARKER,
  SIZE_BANDS,
  bandOf,
  buildReport,
  parseFunctionMetrics,
  rangeLabel,
  regressions,
  riskProfile,
  sarifFindings,
  type FunctionMetrics,
} from "../scripts/code-insights-report.ts";

const ESC = String.fromCharCode(0x1b);
const fn = (name: string, cyclo: number, loc: number, file = "a.ts", cognitive = 0): FunctionMetrics => ({ file, name, cyclo, cognitive, loc });

test("qlty function metrics parse across files, ignoring colors, blanks, and separators", () => {
  const text = [
    "a.ts",
    "",
    `${ESC}[0m function ${ESC}[0m| fields | cyclo | cognitive | lines | loc `,
    "----------+--------+-------+-----------+-------+-----",
    " first    |      0 |     2 |         1 |     6 |   6 ",
    " second   |      0 |    12 |         9 |    40 |  38 ",
    "",
    "ui/b.tsx",
    "",
    " function | cyclo | loc | cognitive ",
    "----------+-------+-----+----------",
    " Page     |    20 |  86 |        11 ",
    "c.ts",
    " function | cyclo | loc ",
    " short    |     1 |   3 ",
  ].join("\n");
  assert.deepEqual(parseFunctionMetrics(text), [
    { file: "a.ts", name: "first", cyclo: 2, cognitive: 1, loc: 6 },
    { file: "a.ts", name: "second", cyclo: 12, cognitive: 9, loc: 38 },
    { file: "ui/b.tsx", name: "Page", cyclo: 20, cognitive: 11, loc: 86 },
    { file: "c.ts", name: "short", cyclo: 1, cognitive: 0, loc: 3 },
  ]);
  assert.deepEqual(parseFunctionMetrics(" a | b \n"), []);
});

test("risk bands and profiles follow the SIG unit thresholds", () => {
  assert.deepEqual([5, 6, 10, 11, 25, 26].map(value => bandOf(value, COMPLEXITY_BANDS)), [0, 1, 1, 2, 2, 3]);
  assert.deepEqual([15, 16, 30, 31, 60, 61].map(value => bandOf(value, SIZE_BANDS)), [0, 1, 1, 2, 2, 3]);
  assert.deepEqual(SIZE_BANDS.concat(0).map((_, index) => rangeLabel(SIZE_BANDS, index)), ["≤ 15", "16–30", "31–60", "> 60"]);
  assert.deepEqual(riskProfile([fn("a", 1, 10), fn("b", 30, 30)], "cyclo", COMPLEXITY_BANDS), [25, 0, 0, 75]);
  assert.deepEqual(riskProfile([], "loc", SIZE_BANDS), [0, 0, 0, 0]);
});

test("regressions list grown functions and new high-risk ones, worst first, matching duplicate names in order", () => {
  const before = [fn("same", 3, 10), fn("bigger", 3, 10), fn("harder", 3, 10), fn("dup", 2, 5), fn("dup", 2, 5)];
  const after = [
    fn("same", 3, 10),
    fn("bigger", 3, 12),
    fn("harder", 4, 10),
    fn("dup", 2, 5),
    fn("dup", 2, 9),
    fn("tinyNew", 1, 3),
    fn("riskyNew", 12, 20),
    fn("longNew", 1, 40),
  ];
  assert.deepEqual(regressions(before, after).map(change => [change.row.name, change.prev ? "changed" : "new"]), [
    ["riskyNew", "new"],
    ["harder", "changed"],
    ["bigger", "changed"],
    ["dup", "changed"],
    ["longNew", "new"],
  ]);
});

test("SARIF findings flatten results and tolerate missing fields", () => {
  const log = JSON.stringify({
    runs: [
      { results: [{ ruleId: "complexity", message: { text: "Too complex\nmore" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.ts" }, region: { startLine: 4 } } }] }] },
      { results: [{}] },
      {},
    ],
  });
  assert.deepEqual(sarifFindings(log), [
    { rule: "complexity", file: "a.ts", line: 4, message: "Too complex" },
    { rule: "issue", file: "?", line: 0, message: "" },
  ]);
  assert.deepEqual(sarifFindings("{}"), []);
});

test("report for a whole-codebase run omits the change section and says None when clean", () => {
  const report = buildReport({ after: [fn("a", 1, 10), fn("b", 1, 12)], before: null, lint: [], smells: [], compared: false });
  assert.ok(report.startsWith(MARKER));
  assert.match(report, /2 functions, 22 lines of function code/);
  assert.match(report, /\| Low \| 100% \(≤ 15\) \| 100% \(≤ 5\) \|/);
  assert.match(report, /### Lint issues in the codebase\n\nNone\./);
  assert.doesNotMatch(report, /made larger or more complex/);
});

test("report for a pull request shows deltas, new functions, and truncates long finding lists", () => {
  const findings = Array.from({ length: 17 }, (_, index) => ({ rule: "lint", file: "a.ts", line: index + 1, message: `issue ${index}` }));
  const before = [fn("grown", 3, 10, "a.ts", 2)];
  const after = [fn("grown", 7, 10, "a.ts", 2), fn("fresh", 12, 20, "b.ts", 5)];
  const report = buildReport({ after, before, lint: findings, smells: findings.slice(0, 1), compared: true });
  assert.match(report, /\| `fresh \(new\)` \| `b\.ts` \| 12 \| 5 \| 20 \|/);
  assert.match(report, /\| `grown` \| `a\.ts` \| 3 → 7 \| 2 \| 10 \|/);
  assert.match(report, /### Lint issues introduced by this change\n\n- `a\.ts:1` \*\*lint\*\*: issue 0/);
  assert.match(report, /…and 2 more\./);
  assert.match(report, /### Code smells introduced by this change\n\n- `a\.ts:1`/);

  const many = Array.from({ length: 16 }, (_, index) => fn(`f${index}`, 1, 10));
  const grown = many.map(row => ({ ...row, loc: 11 }));
  assert.match(buildReport({ after: grown, before: many, lint: [], smells: [], compared: true }), /…and 1 more\./);
  assert.match(buildReport({ after: many, before: many, lint: [], smells: [], compared: true }), /No function got larger or more complex in this change\./);
});
