#!/usr/bin/env node
import { run } from "./cli.js";

run(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Print a short message, never a stack trace. Our errors carry no paths, emails or commit text.
    process.stderr.write(`saltus: ${error instanceof Error ? error.message : "unexpected error"}\n`);
    process.exitCode = 1;
  },
);
