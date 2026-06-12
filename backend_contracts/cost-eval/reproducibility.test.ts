import { readFileSync } from "node:fs";

import { expect } from "chai";

// Point the report at the committed baseline and skip its auto-run, then import it.
// (env must be set before the dynamic import so the module reads it.)
process.env.COST_EVAL_NO_AUTORUN = "1";
process.env.COST_EVAL_RESULTS_DIR = "cost-eval/eval-results";
process.env.PRICES_FILE = "cost-eval/prices.eval.json";
const { generateReportString } = await import("./report.js");

// Drop the only volatile line (generation date) so we compare the numbers.
function numbersOnly(report: string): string {
  return report
    .split("\n")
    .filter((line) => !line.startsWith("Generated "))
    .join("\n")
    .trim();
}

describe("cost-eval reproducibility", () => {
  it("reproduces the committed baseline report from the same prices.json + results", () => {
    const regenerated = generateReportString("1970-01-01");
    const committed = readFileSync("cost-eval/eval-results/report.md", "utf8");
    expect(numbersOnly(regenerated)).to.equal(numbersOnly(committed));
  });

  it("reproduces the committed focused report", () => {
    const regenerated = generateReportString("1970-01-01", "focused");
    const committed = readFileSync("cost-eval/eval-results/report-focused.md", "utf8");
    expect(numbersOnly(regenerated)).to.equal(numbersOnly(committed));
  });
});
