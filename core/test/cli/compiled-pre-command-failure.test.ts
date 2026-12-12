import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { MalformedCliFlagValueError } from "@lando/sdk/errors";
import { Effect, Layer, Schema } from "effect";
import { logsSpec } from "../../src/cli/command-specs/app-exec.ts";
import { runCompiledCommand } from "../../src/cli/compiled-runtime.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { makeRecordingHarness } from "./pre-command-failure-fixture.ts";

const jsonSelections = {
  ...DEFAULT_CLI_OUTPUT_SELECTION,
  rendererMode: "json" as const,
  resultFormat: "json" as const,
};

beforeEach(() => {
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
});

describe("compiled pre-command failure surface", () => {
  test("preCommand flag failure omits lifecycle even when an invocation was staged", async () => {
    const harness = makeRecordingHarness();
    const io = createBufferedRendererIO();

    const error = new MalformedCliFlagValueError({
      message: "Flag --format expects a value.",
      flag: "--format",
      issue: "missing",
      remediation: "Pass text or json.",
    });

    await runCompiledCommand(Effect.fail(error), harness.layer, () => undefined, {
      commandId: "meta:version",
      selections: jsonSelections,
      invocation: {
        commandId: "meta:version",
        argv: ["--password=supersecret"],
        args: {},
        flags: {},
        cwd: process.cwd(),
      },
      failureExitCode: () => 2,
      io,
      preCommand: true,
      resultSchema: Schema.Struct({}),
    });

    expect(harness.events.map((event) => event._tag)).toEqual([]);
    expect(JSON.parse(io.stdout().trim())).toMatchObject({
      apiVersion: "v4",
      command: "meta:version",
      ok: false,
      error: { _tag: "MalformedCliFlagValueError" },
    });
  });

  test("preCommand failures suppress inherited streaming framing", async () => {
    const io = createBufferedRendererIO();

    await runCompiledCommand(
      Effect.fail(
        new MalformedCliFlagValueError({
          message: "--tail has a malformed value.",
          flag: "tail",
          issue: "invalid_integer",
          remediation: "Supply --tail with a whole integer.",
        }),
      ),
      Layer.empty,
      () => undefined,
      {
        commandId: "app:logs",
        spec: logsSpec,
        selections: jsonSelections,
        invocation: {
          commandId: "app:logs",
          argv: ["--tail=private-value"],
          args: {},
          flags: {},
          cwd: process.cwd(),
        },
        failureExitCode: () => 2,
        io,
        preCommand: true,
      },
    );

    const output = JSON.parse(io.stdout().trim());
    expect(output).not.toHaveProperty("_tag");
    expect(output).toMatchObject({
      apiVersion: "v4",
      command: "app:logs",
      ok: false,
      error: { _tag: "MalformedCliFlagValueError" },
    });
  });

  test("flag failure with staged invocation publishes lifecycle without preCommand", async () => {
    const harness = makeRecordingHarness();
    const io = createBufferedRendererIO();

    const error = new MalformedCliFlagValueError({
      message: "Flag --format expects a value.",
      flag: "--format",
      issue: "missing",
      remediation: "Pass text or json.",
    });

    await runCompiledCommand(Effect.fail(error), harness.layer, () => undefined, {
      commandId: "meta:version",
      selections: { ...DEFAULT_CLI_OUTPUT_SELECTION, resultFormat: "json" },
      invocation: { commandId: "meta:version", argv: ["--format"], args: {}, flags: {}, cwd: process.cwd() },
      failureExitCode: () => 2,
      io,
      resultSchema: Schema.Struct({}),
    });

    expect(harness.events.map((event) => event._tag)).toEqual([
      "cli-meta:version-init",
      "cli-meta:version-error",
    ]);
  });
});
