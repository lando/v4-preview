import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Lando3LandofileDetected, LandofileDialectMixError } from "@lando/sdk/errors";
import { Effect, Layer } from "effect";
import { buildBugReport, renderPlainBugReport } from "../../src/cli/bug-report.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { lastEnvelope, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const failures = [
  new Lando3LandofileDetected({
    appRoot: "/app",
    sourceFile: "/app/.lando.yml",
    message: "Legacy canonical .lando.yml",
    remediation: "Run `lando app:config:translate --from lando3 --write`.",
  }),
  new LandofileDialectMixError({
    appRoot: "/app",
    canonicalFile: "/app/.lando.yml",
    conflictingLayer: "/app/.lando.local.yml",
    message: "Legacy layer .lando.local.yml",
    remediation: "Run `lando app:config:translate --from lando3 --file .lando.local.yml --write`.",
  }),
];

for (const error of failures) {
  test(`renders ${error._tag} with remediation and failure exit status`, async () => {
    // Given
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    // When
    await runWithRendererHandling(Effect.fail(error), {
      runtime: Layer.empty,
      rendererMode: "plain",
      io,
      command: "app:config",
      setExitCode: (code) => codes.push(code),
      formatError: (failure) =>
        renderPlainBugReport(
          buildBugReport({
            ...failure,
            context: { commandId: "app:config", cacheRoot: "/cache" },
          }),
        ),
    });
    // Then
    expect(codes).toEqual([1]);
    expect(io.stderr()).toContain(error._tag);
    expect(io.stderr()).toContain(error.remediation);
  });

  test(`preserves ${error._tag} remediation in the machine envelope`, async () => {
    // Given
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    // When
    await runWithRendererHandling(Effect.fail(error), {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      io,
      command: "app:config",
      setExitCode: (code) => codes.push(code),
      formatError: () => "unused",
    });
    // Then
    expect(codes).toEqual([1]);
    expect(JSON.parse(io.stdout())).toMatchObject({
      ok: false,
      error: { _tag: error._tag, remediation: error.remediation },
    });
  });
}

test.each([
  "services:\n  appserver:\n    overrides:\n      environment:\n        A: local\n",
  "services:\n  appserver: {xdebug: true, overrides: {environment: {A: b}}}\n",
  "config: {xdebug: true}\n",
  "config:\n  xdebug: true\n",
])(
  "start, config, and lint diagnose the same legacy layer in text and JSON (%#)",
  async (content) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-dialect-cli-")));
    try {
      const canonicalFile = join(root, ".lando.yml");
      const conflictingLayer = join(root, ".lando.local.yml");
      await writeFile(canonicalFile, "name: mixed\nrecipe: drupal\n");
      await writeFile(conflictingLayer, content);
      const tag = "LandofileDialectMixError";
      const message = `Lando 3 layer .lando.local.yml conflicts with v4 canonical Landofile ${canonicalFile}.`;
      const remediation = "Run `lando app:config:translate --from lando3 --file .lando.local.yml --write`.";

      for (const command of ["start", "app:config", "app:config:lint"]) {
        const [text, json] = await Promise.all([
          runSource({ root }, [command]),
          runSource({ root }, [command, "--format=json"]),
        ]);
        const output = text.stdout + text.stderr;
        expect(text.exitCode, output).toBe(1);
        expect(output).toContain(tag);
        expect(output).toContain(message);
        expect(output).toContain(remediation);
        expect(json.exitCode, json.stdout + json.stderr).toBe(1);
        const envelope = lastEnvelope(json.stdout);
        if (command === "app:config:lint") {
          expect(envelope).toMatchObject({
            ok: true,
            result: {
              valid: false,
              violations: [
                {
                  reason: tag,
                  message,
                  suggestion: remediation,
                  source: { file: conflictingLayer },
                },
              ],
            },
          });
        } else {
          expect(envelope).toMatchObject({
            ok: false,
            error: { _tag: tag, canonicalFile, conflictingLayer, message, remediation },
          });
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  sourceCliTestTimeout(6),
);
