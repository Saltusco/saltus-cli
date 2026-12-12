#!/usr/bin/env node
import { run } from "./cli.js";
import { resolveApiBase } from "./config.js";
import { defaultConfigDir } from "./auth/store.js";
import { maybeStartBackgroundSync } from "./sync/background.js";

const argv = process.argv.slice(2);

run(argv).then(
  async (code) => {
    process.exitCode = code;
    // After the command has finished: start a quiet, detached sync if one is due. Never prints.
    const api = resolveApiBase(process.env);
    if (api.ok) {
      await maybeStartBackgroundSync({
        argv,
        configDir: defaultConfigDir(),
        apiOrigin: api.url,
        env: process.env,
        now: Date.now(),
        script: process.argv[1],
      });
    }
  },
  (error: unknown) => {
    // Print a short message, never a stack trace. Our errors carry no paths, emails or commit text.
    process.stderr.write(`saltus: ${error instanceof Error ? error.message : "unexpected error"}\n`);
    process.exitCode = 1;
  },
);
