import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RendererIO, createBufferedRendererIO } from "@lando/renderer/io";
import { Effect, Result } from "effect";
import { builtInMeta } from "../../../src/cli/built-in-command-meta.ts";
import { resolveConfigWriteOptions, validateConfigInput } from "../../../src/cli/command-specs/shared.ts";
import { presentConfigBatch } from "../../../src/cli/commands/config-write-render.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";

const mapping = "x-flag: true\nx-note: secret-note";
const resolveBatch = (
  flags: Record<string, string>,
  args: { key?: string; value?: string; path?: string; subcommand?: string },
  io: RendererIO,
  cwd = process.cwd(),
) =>
  Effect.runPromise(
    resolveConfigWriteOptions(
      { flags },
      { subcommand: "set", local: true, dryRun: true, ...args },
      { command: "app:config:set", label: "app:config" },
    ).pipe(Effect.provideService(CliInvocation, { cwd, env: {}, io, setExitCode: () => {} }), Effect.result),
  );

test("only app config set exposes --from-file, with no required positional arguments", () => {
  for (const id of ["app:config", "app:config:set"] as const) {
    const { args, flags } = builtInMeta(id);
    expect(flags?.["from-file"]).toBeDefined();
    expect(args?.key?.required).toBe(false);
    expect(args?.value?.required).toBe(false);
  }
  for (const id of [
    "meta:config",
    "meta:global:config",
    "meta:global:config:set",
    "app:config:unset",
  ] as const)
    expect(builtInMeta(id).flags?.["from-file"]).toBeUndefined();
  expect(
    validateConfigInput("app:config", { args: { subcommand: "get" }, flags: { "from-file": "-" } }),
  ).toMatchObject({ field: "from-file", reason: "unsupported" });
});

test.each([
  ["key", { key: "x-flag" }, {}],
  ["value", { value: "false" }, {}],
  ["path", { path: "x-flag" }, {}],
  ["type", {}, { type: "yaml" }],
  ["value file", {}, { "value-file": "-" }],
] as const)("refuses %s before consuming a batch", async (_name, args, flags) => {
  const io = createBufferedRendererIO({ stdin: mapping });
  const result = await resolveBatch({ "from-file": "-", ...flags }, args, io);
  expect(result).toMatchObject({ _tag: "Failure", failure: { field: "from-file", reason: "conflict" } });
  expect(await new Response(io.stdin).text()).toBe(mapping);
});

test("file and piped input share framing and preserve local preview options", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-batch-"));
  try {
    const text = `\uFEFF${mapping}\r\n`;
    await writeFile(join(dir, "batch.yml"), text);
    for (const path of ["batch.yml", "-"]) {
      const io = createBufferedRendererIO({ stdin: text });
      const result = await resolveBatch({ "from-file": path }, {}, io, dir);
      expect(result).toMatchObject({
        _tag: "Success",
        success: { batchSource: mapping, local: true, dryRun: true },
      });
      expect(Result.isSuccess(result) && result.success).not.toHaveProperty("value");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("batch stdin cannot use a terminal or exceed the byte limit", async () => {
  const tty = await resolveBatch({ "from-file": "-" }, {}, createBufferedRendererIO({ stdinIsTTY: true }));
  expect(tty).toMatchObject({ _tag: "Failure", failure: { reason: "terminal" } });
  if (Result.isFailure(tty)) expect(tty.failure.remediation).toContain("app:config set --from-file -");
  const oversized = await resolveBatch(
    { "from-file": "-" },
    {},
    createBufferedRendererIO({ stdin: "x".repeat(1_048_577) }),
  );
  expect(oversized).toMatchObject({ _tag: "Failure", failure: { field: "from-file", reason: "too-large" } });
});

test("errors opening batch input identify the right flag without leaking stream errors", async () => {
  const io = {
    ...createBufferedRendererIO(),
    get stdin(): ReadableStream<Uint8Array> {
      throw new Error("canary");
    },
  };
  const result = await resolveBatch({ "from-file": "-" }, {}, io);
  expect(result).toMatchObject({ _tag: "Failure", failure: { field: "from-file", reason: "unreadable" } });
  expect(JSON.stringify(result)).not.toContain("canary");
  const missing = await resolveBatch({ "from-file": "missing/batch.yml" }, {}, io);
  expect(missing).toMatchObject({ _tag: "Failure", failure: { field: "from-file", reason: "missing" } });
  if (Result.isFailure(missing)) expect(missing.failure.remediation).toContain("--from-file");
});

test.each([
  [false, ["entry[2]"], "changed entry[2]"],
  [true, ["entry[0]", "entry[2]"], "would change entry[0], entry[2] (dry run)"],
  [false, [], "no changes"],
] as const)(
  "batch presentation reports indexes only, dryRun=%s, entries=%j",
  (dryRun, affectedPaths, expected) => {
    const result = {
      subcommand: "set" as const,
      key: "[redacted]",
      value: "[redacted]",
      filePath: "/f",
      changed: affectedPaths.length > 0,
      affectedPaths,
      dryRun,
    };
    const panel = presentConfigBatch(result);
    const redact = (value: string) => value;
    expect(panel.serialize(result, redact)).toBe(`/f: ${expected}.`);
    const doc = JSON.stringify(panel.doc?.(result, redact));
    expect(doc).not.toContain("[redacted]");
    for (const path of affectedPaths) expect(doc).toContain(path);
  },
);
