#!/usr/bin/env node
import { runInteractiveCli } from "./cli.js";
import { resolveApiBase } from "./config.js";
import { defaultConfigDir } from "./auth/store.js";
import { maybeStartBackgroundSync } from "./sync/background.js";

const argv = process.argv.slice(2);

runInteractiveCli(argv).then(
  async (code) => {
    process.exitCode = code;
    const [command, subcommand] = argv;
    const discoversRepos = command === "wrapped" ||
      (command === "connect" && subcommand === "git") ||
      (command === "repos" && subcommand === "add");
    if (code === 130 && discoversRepos) return;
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
