import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime, resolveApp } from "@lando/core";
import { AbsolutePath, ProviderId } from "@lando/core/schema";
import { Renderer, RuntimeProvider, RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { withEnvVar } from "../_support/temp-cwd.ts";

test("App handle exec passes provider stderr through the captured library Renderer", async () => {
  // Given
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-exec-handle-")));
  await writeFile(
    join(dir, ".lando.yml"),
    `name: exec-handle\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nprimary: web\nservices:\n  web:\n    type: node:lts\n`,
  );
  const stderr: string[] = [];
  const provider = RuntimeProvider.of({
    ...TestRuntimeProvider,
    exec: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "library boom\n" }),
    execStream: () =>
      Stream.fromIterable([
        { kind: "stderr" as const, chunk: new TextEncoder().encode("library boom\n") },
        { exitCode: 1 },
      ]),
  });
  try {
    // When
    // The runtime captures its environment when it is built, so build it under the test provider.
    const result = await withEnvVar("LANDO_PROVIDER", provider.id, () => {
      const runtime = Layer.merge(
        makeLandoRuntime({
          bootstrap: "app",
          cwd: dir,
          plugins: {
            policy: "bundled-only",
            layers: [
              Layer.succeed(RuntimeProvider, provider),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  list: Effect.succeed([ProviderId.make(provider.id)]),
                  capabilities: Effect.succeed(provider.capabilities),
                  select: () => Effect.succeed(provider),
                }),
              ),
            ],
          },
        }),
        Layer.succeed(
          Renderer,
          Renderer.of({
            id: "exec-handle-test",
            capabilities: { color: false, interactive: false, animation: false, notifications: false },
            message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
            output: {
              stdout: () => Effect.void,
              stderr: (chunk) =>
                Effect.sync(
                  () => void stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
                ),
            },
          }),
        ),
      );

      return Effect.runPromise(
        resolveApp({ root: AbsolutePath.make(dir) }).pipe(
          Effect.flatMap((app) => app.exec({ command: ["false"] })),
          Effect.scoped,
          Effect.provide(runtime),
        ),
      );
    });

    // Then
    expect(result.stderr).toBe("library boom\n");
    expect(stderr).toEqual(["library boom\n"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
