import { expect, test } from "bun:test";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { compiledCommandInputFromArgv } from "../../src/cli/compiled-input.ts";
import {
  clearActiveCommandInvocation,
  getActiveCommandInvocation,
  resetActiveCommandInvocation,
  setActiveCommandId,
  setActiveJq,
  setActiveRendererMode,
  setActiveResultFormat,
} from "../../src/cli/compiled-session.ts";
import { runCli } from "../../src/cli/index.ts";
import { currentInvocationSession, withInvocationSession } from "../../src/cli/invocation-session-state.ts";
import { setActiveLogLevel } from "../../src/cli/renderer-mode-state.ts";

test("overlapping invocations keep their own selections and leave the caller unchanged on out-of-order exit", async () => {
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const observed: Record<string, unknown> = {};
  const original = getActiveCommandInvocation();
  setActiveResultFormat("text");
  setActiveRendererMode("lando");

  try {
    const first = withInvocationSession(async () => {
      setActiveResultFormat("json");
      setActiveRendererMode("json");
      resetActiveCommandInvocation("meta:bun", []);
      await releaseFirst.promise;
      observed.first = compiledCommandInputFromArgv("meta:bun", []);
    });
    const second = withInvocationSession(async () => {
      setActiveResultFormat("yaml");
      setActiveRendererMode("plain");
      resetActiveCommandInvocation("meta:x", []);
      await releaseSecond.promise;
      observed.second = compiledCommandInputFromArgv("meta:x", []);
    });

    releaseFirst.resolve();
    await first;
    releaseSecond.resolve();
    await second;

    const callerInvocation = getActiveCommandInvocation();
    const caller = compiledCommandInputFromArgv("meta:bun", []);
    expect({ ...observed, caller, callerInvocation }).toMatchObject({
      first: { resultFormat: "json", rendererMode: "json" },
      second: { resultFormat: "yaml", rendererMode: "plain" },
      caller: { resultFormat: "text", rendererMode: "lando" },
      callerInvocation: original,
    });
  } finally {
    clearActiveCommandInvocation();
    setActiveResultFormat("text");
    setActiveRendererMode("lando");
  }
});

test("a nested CLI call's routing failure does not use its caller's output selections", async () => {
  const io = createBufferedRendererIO();
  const statuses: number[] = [];
  const cwd = process.cwd();
  await withInvocationSession(async () => {
    setActiveCommandId("meta:version");
    setActiveJq(".command");
    setActiveLogLevel("debug");
    const parent = { globals: ["--format=json"], configRenderer: undefined, payloadStdout: true };
    currentInvocationSession().failureOutput = parent;
    await runCli({
      argv: ["custom-tool", "--format=yaml"],
      rootUrl: "",
      discovery: {
        cwd,
        resolver: {
          resolve: async () => {
            throw new Error("test discovery defect");
          },
        },
      },
      context: { cwd, env: {}, io, setExitCode: (code) => statuses.push(code) },
    });
    expect(currentInvocationSession().failureOutput).toEqual(parent);
  });

  expect(statuses).toEqual([1]);
  expect(Bun.YAML.parse(io.stdout())).toMatchObject({
    command: "cli:unknown",
    ok: false,
    error: { _tag: "LandoInternalError" },
  });
  expect(io.stderr()).toBe("");
});
