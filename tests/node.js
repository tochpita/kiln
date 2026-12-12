#!/usr/bin/env node
// Run the Kiln test suite in Node: `node tests/node.js`
const Kiln = require("../kiln.js");
const examples = require("../examples.js");
const tests = require("./cases.js");
const run = require("./runner.js");

const results = run(Kiln, tests, examples);
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? "✓" : "✖"} ${r.name}${r.ok ? "" : "  — " + r.detail}`);
}
console.log(`\n${results.length - failed} / ${results.length} passed`);
process.exit(failed ? 1 : 0);
