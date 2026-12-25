import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBunShellTooling } from "@lando/engine/operations/tooling-bun-script";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { renderRunToolingResult } from "../../src/cli/commands/tooling.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { approvedScriptFixtureLayer } from "../_support/project-approval.ts";
import * as BunShellRunner from "../_support/shell-runner.ts";
import { environmentResolverLayer } from "../_support/value-contracts.ts";

test.each(["alpha\nbeta\n", "no-newline"])(
  "script tooling preserves %j through the default renderer boundary",
  async (payload) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-clean-stdout-"));
    const io = createBufferedRendererIO({ isTTY: false });
    try {
      await mkdir(join(root, ".lando/scripts"), { recursive: true });
      await writeFile(
        join(root, ".lando/scripts/gen.bun.sh"),
        `# ---\n# desc: Generate output\n# ---\nprintf '${payload}'\n`,
      );

      // When
      await runWithRendererHandling(
        runBunShellTooling({ name: "gen" }, root).pipe(
          Effect.map((result) => {
            if (result === undefined) throw new Error("fixture script missing");
            return result;
          }),
        ),
        {
          runtime: Layer.mergeAll(
            approvedScriptFixtureLayer(root),
            BunProcessRunner.layer,
            BunShellRunner.layer(() => {
              throw new TypeError("Interactive host tooling is unavailable in tests.");
            }),
            PrivateFileAccessService.layer,
            environmentResolverLayer(),
          ),
          rendererMode: "lando",
          streamingMode: "live",
          io,
          render: renderRunToolingResult,
          formatError: ({ error }) => String(error),
          setExitCode: (code) => expect(code).toBe(0),
        },
      );

      // Then
      expect(io.stdout()).toBe(payload);
      expect(io.stderr()).toContain("▼");
      expect(io.stderr()).toContain("complete");
      expect(io.stdout()).not.toContain("▼");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
