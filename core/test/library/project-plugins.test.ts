import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { Effect } from "effect";
import { withInteractionServiceOverride } from "../../src/interaction/testing-override.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

test("a host without projectHostApproval is refused, and its terminal is never asked", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-library-plugins-")));
  try {
    const plugin = join(root, "app", ".lando", "plugins", "demo");
    await Bun.write(join(root, "app", ".lando.yml"), "name: demo\n");
    await Bun.write(
      join(plugin, "package.json"),
      JSON.stringify({ landoPlugin: { name: "@example/demo", version: "1.0.0", api: 4, entry: "index.ts" } }),
    );
    await Bun.write(join(plugin, "index.ts"), "export {};\n");
    await Bun.write(
      join(plugin, "..", "registry.json"),
      JSON.stringify({
        "@example/demo": { name: "@example/demo", version: "1.0.0", path: "./.lando/plugins/demo" },
      }),
    );
    let questions = 0;
    const terminal = {
      ...makeTestInteractionService().service,
      isInteractive: Effect.succeed(true),
      confirm: () => Effect.sync(() => ++questions > 0),
    };
    const failure = await withInteractionServiceOverride(terminal, () =>
      Effect.runPromise(
        Effect.flip(
          Effect.scoped(
            openLandoRuntime({
              bootstrap: "plugins",
              cwd: join(root, "app"),
              renderer: "plain",
              config: {
                userDataRoot: join(root, "data"),
                userConfRoot: join(root, "conf"),
                userCacheRoot: join(root, "cache"),
              },
              plugins: { policy: "discovery", discovery: { system: false, user: false } },
            }),
          ),
        ),
      ),
    );
    expect(failure).toMatchObject({ _tag: "HostApprovalRequiredError" });
    expect(questions).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
