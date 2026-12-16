import { expect, it, vi } from "vitest";
import { runInteractiveCli } from "../src/cli.js";
import { defaultDeps } from "../src/deps.js";
import { notifyAboutUpdate } from "../src/update.js";
import { startFakeApi } from "./helpers/fakeApi.js";

const day = 24 * 60 * 60_000;
const registryRoute = "GET /@saltusco%2Fcli/latest";

function terminal(interactive = true) {
  return { interactive, out: vi.fn<(text: string) => void>(), err: vi.fn<(text: string) => void>() };
}

it("prints a preview before running an interactive command and keeps help and piped output clean", async () => {
  const deps = { ...defaultDeps(), env: { SALTUS_NO_UPDATE_NOTICE: "1" } };
  const io = terminal();
  await runInteractiveCli(["wrapped", "--invalid"], io, deps);
  expect(io.out.mock.calls[0]?.[0]).toBe(
    "Choose folders, repositories and commit emails. See a local preview, then choose whether to upload a shareable card.",
  );
  expect(io.err).toHaveBeenCalledOnce();
  expect(io.out.mock.invocationCallOrder[0]).toBeLessThan(io.err.mock.invocationCallOrder[0] ?? 0);
  const help = terminal();
  await runInteractiveCli(["wrapped", "--help"], help, deps);
  expect(help.out).toHaveBeenCalledTimes(1);
  const piped = terminal(false);
  await runInteractiveCli(["wrapped", "--invalid"], piped, deps);
  expect(piped.out).not.toHaveBeenCalled();
});

it("shares a daily check across concurrent commands, and checks again after 24 hours", async () => {
  const api = await startFakeApi({ [registryRoute]: { status: 200, body: { version: "3.0.0" } } });
  const io = terminal();
  let now = Date.UTC(2026, 11, 16);
  const deps = { ...defaultDeps(), env: {}, registryUrl: api.url, now: () => now };
  try {
    await Promise.all([notifyAboutUpdate(io, deps, "1.0.1"), notifyAboutUpdate(io, deps, "1.0.1")]);
    expect(api.requests).toHaveLength(1);
    expect(io.out).toHaveBeenCalledWith("Update with: npm install -g @saltusco/cli@3.0.0");
    now += day - 1;
    await notifyAboutUpdate(io, deps, "1.0.1");
    expect(api.requests).toHaveLength(1);
    now++;
    await notifyAboutUpdate(io, deps, "1.0.1");
    expect(api.requests).toHaveLength(2);
  } finally {
    await api.close();
  }
});

it("skips piped and opted-out commands and caches a silent registry failure", async () => {
  const api = await startFakeApi({ [registryRoute]: { status: 503, body: {} } });
  const io = terminal();
  const deps = { ...defaultDeps(), env: {}, registryUrl: api.url, now: () => Date.UTC(2026, 11, 18) };
  try {
    await notifyAboutUpdate(terminal(false), deps, "1.0.1");
    await notifyAboutUpdate(io, { ...deps, env: { SALTUS_NO_UPDATE_NOTICE: "1" } }, "1.0.1");
    expect(api.requests).toHaveLength(0);
    await notifyAboutUpdate(io, deps, "1.0.1");
    await notifyAboutUpdate(io, deps, "1.0.1");
    expect(api.requests).toHaveLength(1);
    expect(io.out).not.toHaveBeenCalled();
    expect(io.err).not.toHaveBeenCalled();
  } finally {
    await api.close();
  }
});
