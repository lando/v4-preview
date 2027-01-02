import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import * as Events from "@lando/engine/services/event-service";
import { Effect } from "effect";
import { appConfigSet } from "../../../src/cli/commands/app-config.ts";
import { globalConfigSet } from "../../../src/cli/commands/meta/global-config.ts";
import { globalConfigLayer } from "../../_support/global-config-layer.ts";

test.each(["app", "global"] as const)(
  "%s config set repairs a key while warning about unrelated problems",
  async (surface) => {
    // Given an invalid Landofile with a comment and two bad keys.
    const root = await mkdtemp(join(tmpdir(), "lando-write-repair-"));
    const file = join(root, ".lando.yml");
    try {
      await writeFile(file, "# my comment\nname: demo\nprovider: 3\nrouter:\n  httpPort: invalid\n");
      const warnings = makeCommandWarnings();
      // When repairing only the HTTP port through either public command adapter.
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          return surface === "app"
            ? yield* appConfigSet({ key: "router.httpPort", value: "8080", cwd: root })
            : yield* globalConfigSet({ key: "router.httpPort", value: "8080" }, file);
        }).pipe(
          Effect.provide(globalConfigLayer(root)),
          Effect.provideService(CommandWarnings, warnings),
          Effect.provide(Events.layerRuntime),
        ),
      );
      // Then the write succeeds with one warning naming the remaining issue and its fix.
      expect(outcome.changed).toBe(true);
      expect(outcome).not.toHaveProperty("value");
      const recorded = await Effect.runPromise(warnings.list);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.code).toBe("LANDO_CONFIG_PREEXISTING_ISSUES");
      expect(recorded[0]?.issues).toEqual([
        expect.objectContaining({
          path: ["provider"],
          suggestion: expect.stringContaining("Fix or unset provider"),
        }),
      ]);
      expect(await readFile(file, "utf8")).toBe(
        "# my comment\nname: demo\nprovider: 3\nrouter:\n  httpPort: 8080\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
