import { expect, test } from "bun:test";
import {
  activeLogLevel,
  activeRendererMode,
  withCliOutputSelections,
} from "@lando/engine/runtime/cli-options";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { runCli } from "../../src/cli/index.ts";

test("overlapping invocations keep their own selections and leave the caller unchanged on out-of-order exit", async () => {
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const observed: {
    first?: { rendererMode: string; logLevel: string };
    second?: { rendererMode: string; logLevel: string };
  } = {};
  const original = { rendererMode: activeRendererMode(), logLevel: activeLogLevel() };

  const first = withCliOutputSelections(
    async () => {
      await releaseFirst.promise;
      observed.first = { rendererMode: activeRendererMode(), logLevel: activeLogLevel() };
    },
    { rendererMode: "json", logLevel: "debug" },
  );
  const second = withCliOutputSelections(
    async () => {
      await releaseSecond.promise;
      observed.second = { rendererMode: activeRendererMode(), logLevel: activeLogLevel() };
    },
    { rendererMode: "plain", logLevel: "warn" },
  );

  releaseFirst.resolve();
  await first;
  releaseSecond.resolve();
  await second;

  expect({
    ...observed,
    caller: { rendererMode: activeRendererMode(), logLevel: activeLogLevel() },
  }).toEqual({
    first: { rendererMode: "json", logLevel: "debug" },
    second: { rendererMode: "plain", logLevel: "warn" },
    caller: original,
  });
});

test("a nested CLI call's routing failure does not use its caller's output selections", async () => {
  const io = createBufferedRendererIO();
  const statuses: number[] = [];
  const cwd = process.cwd();
  await withCliOutputSelections(
    async () => {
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
      expect(activeLogLevel()).toBe("debug");
      expect(activeRendererMode()).toBe("json");
    },
    { logLevel: "debug", rendererMode: "json" },
  );

  expect(statuses).toEqual([1]);
  expect(Bun.YAML.parse(io.stdout())).toMatchObject({
    command: "cli:unknown",
    ok: false,
    error: { _tag: "LandoInternalError" },
  });
  expect(io.stderr()).toBe("");
});
