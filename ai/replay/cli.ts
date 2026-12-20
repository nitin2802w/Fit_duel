import { readFileSync } from "node:fs";
import { parseSuite, verifyCase } from "./replay.js";

function main(args: string[]) {
  if (args.includes("--help")) {
    console.log("Usage: npm run replay -- [suite.json] [--json]");
    return;
  }
  const files = args.filter(arg => arg !== "--json");
  if (files.length > 1 || files[0]?.startsWith("-")) throw new Error("Expected one optional suite file and --json");
  const file = files[0] ?? new URL("../../tests/fixtures/replay.v1.json", import.meta.url);
  const tests = parseSuite(JSON.parse(readFileSync(file, "utf8")));
  const reports = tests.map(test => {
    try {
      return { name: test.name, frames: test.frames.length, ...verifyCase(test) };
    } catch (error) {
      throw new Error(`Replay mismatch in ${test.name}\n${error instanceof Error ? error.message : error}`);
    }
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }
  for (const { name, frames, summary } of reports) {
    console.log(`PASS  ${name}  (${frames} frames, ${summary.valid} valid, ${summary.invalid} invalid)`);
  }
  console.log(`Verified ${reports.length} cases twice against expected traces.`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
