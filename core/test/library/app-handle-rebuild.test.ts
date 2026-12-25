import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { ProviderId, ServiceName } from "@lando/core/schema";
import {
  EventService,
  LandofileService,
  RouterService,
  RuntimeProvider,
  RuntimeProviderRegistry,
} from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { admitProjectHostCode } from "@lando/engine/project-approval/host-code";
import { TestRouterService, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";

const providerLayers = [
  Layer.succeed(RuntimeProvider, RuntimeProvider.of(TestRuntimeProvider)),
  Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
    }),
  ),
  Layer.succeed(RouterService, RouterService.of(TestRouterService)),
];

test("App.rebuild delegates to the rebuild lifecycle and runs pre/post rebuild events", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-app-handle-rebuild-"));
  const marker = join(root, "rebuild-events.txt");
  const originalCwd = process.cwd();
  await Bun.write(
    join(root, ".lando.yml"),
    `name: embedded-rebuild
runtime: 4
provider: ${TestRuntimeProvider.id}
primary: cache
services:
  cache:
    type: redis
  queue:
    type: redis
events:
  pre-rebuild:
    - cmd: printf pre-rebuild >> ${marker}
      service: :host
  post-rebuild:
    - cmd: printf post-rebuild >> ${marker}
      service: :host
`,
  );
  process.chdir(root);

  try {
    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        openLandoRuntime({ plugins: { policy: "bundled-only", layers: providerLayers } }).pipe(
          Effect.tap((runtime) =>
            runtime.run(
              Effect.flatMap(LandofileService, (service) => service.discover).pipe(
                Effect.flatMap(admitProjectHostCode),
              ),
            ),
          ),
          Effect.flatMap((runtime) => runtime.app()),
          Effect.flatMap((app) => app.rebuild({ services: [ServiceName.make("cache")] })),
        ),
      ),
    );

    // Then
    expect(await readFile(marker, "utf8")).toBe("pre-rebuildpost-rebuild");
    expect(result.servicesRebuilt).toEqual(["cache"]);
  } finally {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("App.rebuild executes built-in command events from a fresh embedded runtime", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-app-handle-command-events-"));
  const originalCwd = process.cwd();
  await Bun.write(
    join(root, ".lando.yml"),
    `name: embedded-command-events
runtime: 4
provider: ${TestRuntimeProvider.id}
primary: cache
services:
  cache:
    type: redis
events:
  pre-rebuild:
    - command: app:config
      silent: true
    - command: apps:list
      silent: true
    - command: meta:version
      silent: true
`,
  );
  process.chdir(root);

  try {
    // When
    const commandEvents = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* openLandoRuntime({
            plugins: { policy: "bundled-only", layers: providerLayers },
          });
          const app = yield* runtime.app();
          yield* app.rebuild();
          const events = yield* runtime.run(EventService);
          return yield* runtime.run(events.query("*"));
        }),
      ),
    );

    // Then
    expect(commandEvents.map((event) => event._tag).filter((tag) => tag.startsWith("cli-"))).toEqual([
      "cli-app:config-init",
      "cli-app:config-run",
      "cli-apps:list-init",
      "cli-apps:list-run",
      "cli-meta:version-init",
      "cli-meta:version-run",
    ]);
  } finally {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("App.start runs initialization events through the captured runtime", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-app-handle-start-init-"));
  const marker = join(root, "init-events.txt");
  const originalCwd = process.cwd();
  await Bun.write(
    join(root, ".lando.yml"),
    `name: embedded-start
runtime: 4
provider: ${TestRuntimeProvider.id}
primary: cache
services:
  cache:
    type: redis
events:
  pre-init:
    - cmd: printf pre-init >> ${marker}
      service: :host
`,
  );
  process.chdir(root);

  try {
    // When
    await Effect.runPromise(
      Effect.scoped(
        openLandoRuntime({ plugins: { policy: "bundled-only", layers: providerLayers } }).pipe(
          Effect.tap((runtime) =>
            runtime.run(
              Effect.flatMap(LandofileService, (service) => service.discover).pipe(
                Effect.flatMap(admitProjectHostCode),
              ),
            ),
          ),
          Effect.flatMap((runtime) => runtime.app()),
          Effect.flatMap((app) => app.start()),
        ),
      ),
    );

    // Then
    expect(await readFile(marker, "utf8")).toBe("pre-init");
  } finally {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
});
