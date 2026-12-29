#!/usr/bin/env node
// Read declared contract and handoffs; do not infer implementation agreement.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MAX_BYTES = 64 * 1024;

function load(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length > MAX_BYTES) {
    throw new Error(`${filePath}: exceeds ${MAX_BYTES} bytes`);
  }
  const obj = JSON.parse(buf.toString("utf8"));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error(`${filePath}: expected an object`);
  }
  const revision = obj.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    throw new Error(`${filePath}: revision must be a positive integer`);
  }
  return obj;
}

function stringMap(obj, field) {
  const result = obj[field] ?? {};
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`${field}: expected an object with string values`);
  }
  for (const val of Object.values(result)) {
    if (typeof val !== "string") {
      throw new Error(`${field}: expected an object with string values`);
    }
  }
  return result;
}

function inspect(brief, handoffs) {
  const fixed = stringMap(brief, "fixed");
  const provisional = stringMap(brief, "provisional");
  for (const k of Object.keys(fixed)) {
    if (Object.prototype.hasOwnProperty.call(provisional, k)) {
      throw new Error("a key cannot be both fixed and provisional");
    }
  }
  const report = {
    fixed_mismatches: [],
    open_differences: [],
    stale: [],
    undeclared: [],
    verification: "not assessed: compare the real implementations with independent tests",
  };
  const assumptions = {};
  for (const [name, handoff] of handoffs) {
    if (handoff.revision !== brief.revision) {
      report.stale.push(name);
      // Older declarations are useful for diagnosis, but not current votes.
      continue;
    }
    for (const [key, value] of Object.entries(stringMap(handoff, "assumptions"))) {
      if (Object.prototype.hasOwnProperty.call(fixed, key)) {
        if (value !== fixed[key]) {
          report.fixed_mismatches.push({ key, handoff: name, expected: fixed[key], declared: value });
        }
      } else if (Object.prototype.hasOwnProperty.call(provisional, key)) {
        if (!assumptions[key]) assumptions[key] = {};
        assumptions[key][name] = value;
      } else {
        report.undeclared.push({ key, handoff: name });
      }
    }
  }
  for (const [key, values] of Object.entries(assumptions)) {
    if (new Set(Object.values(values)).size > 1) {
      report.open_differences.push({ key, declared: values });
    }
  }
  return report;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    process.stderr.write("usage: review.mjs brief handoff [handoff ...]\n");
    process.exit(2);
  }
  const briefPath = args[0];
  const handoffPaths = args.slice(1);
  const resolvedSet = new Set(handoffPaths.map((p) => resolve(p)));
  if (handoffPaths.length > 16 || resolvedSet.size !== handoffPaths.length) {
    process.stderr.write("error: pass up to 16 distinct handoffs\n");
    process.exit(2);
  }
  try {
    const result = inspect(
      load(briefPath),
      handoffPaths.map((p) => [p, load(p)]),
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}

main();
