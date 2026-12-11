import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect } from "effect";
import { runCli } from "../../src/cli/index.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

const appName = "library-applied-start";

const landofile = (serviceType: string, marker: string): string => `name: ${appName}
runtime: 4
provider: test
services:
  web:
    type: ${serviceType}
    image: alpine
events:
  pre-start:
    - service: ":host"
      cmd: echo started >> ${marker}
`;

const withAppRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-library-applied-start-")));
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const defaultLayers = (provider: ReturnType<typeof makeScenarioProvider>) => [
  provider.layer,
  provider.hostServices,
];

/** A start/stop pair leaves applied state whose record carries no event steps. */
const startAndStop = (root: string, provider: ReturnType<typeof makeScenarioProvider>) =>
  Effect.scoped(
    openLandoRuntime({
      cwd: root,
      plugins: { policy: "bundled-only", layers: defaultLayers(provider) },
    }).pipe(
      Effect.flatMap((runtime) => runtime.app()),
      Effect.flatMap((app) => app.start().pipe(Effect.andThen(app.stop()))),
    ),
  );

describe("app handle start from applied state", () => {
  test("runs the Landofile hooks restored after the applied-only handle was resolved", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const marker = join(root, "marker");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("compose", marker));

      const { first, resolved, started, hooks } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* openLandoRuntime({
              cwd: root,
              plugins: { policy: "bundled-only", layers: defaultLayers(provider) },
            });
            const app = yield* runtime.app();
            yield* app.start();
            const first = yield* Effect.promise(() => readFile(marker, "utf8"));
            yield* app.stop();
            // The handle resolves while the root holds no Landofile, so its plan is the record.
            yield* Effect.promise(() => rename(file, `${file}.saved`));
            const fallback = yield* runtime.app({ root: AbsolutePath.make(root) });
            const plan = yield* fallback.plan;
            yield* Effect.promise(() => rename(`${file}.saved`, file));
            const started = yield* fallback.start();
            const hooks = yield* Effect.promise(() => readFile(marker, "utf8"));
            return { first, resolved: plan, started, hooks };
          }),
        ),
      );

      // Then the applied record carries no event steps, and the start still runs the current hook.
      expect("events" in resolved).toBe(false);
      expect(String(resolved.id)).toBe(appName);
      expect(first).toBe("started\n");
      expect(started.servicesStarted.map((service) => service.name)).toEqual(["web"]);
      expect(hooks).toBe("started\nstarted\n");
    });
  }, 30_000);

  test("fails before mutation when the Landofile is gone, matching the CLI", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const marker = join(root, "marker");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("compose", marker));
      await Effect.runPromise(startAndStop(root, provider));
      await rename(file, `${file}.saved`);

      const failure = await Effect.runPromise(
        Effect.scoped(
          openLandoRuntime({
            cwd: root,
            plugins: { policy: "bundled-only", layers: defaultLayers(provider) },
          }).pipe(
            Effect.flatMap((runtime) => runtime.app({ root: AbsolutePath.make(root) })),
            Effect.flatMap((app) => Effect.flip(app.start())),
          ),
        ),
      );

      // Then the loader's own tag, no hook and no container mutation.
      expect(failure._tag).toBe("LandofileNotFoundError");
      expect(await readFile(marker, "utf8")).toBe("started\n");

      const io = createBufferedRendererIO({ stdin: "" });
      let exitCode = 0;
      await Effect.runPromise(
        Effect.promise(() =>
          runCli({
            argv: ["start", "--format=json"],
            rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
            context: {
              cwd: root,
              env: process.env,
              io,
              providerRegistry: provider.layer,
              serviceLayers: [provider.hostServices],
              setExitCode: (code) => {
                exitCode = code;
              },
            },
          }),
        ),
      );
      expect(exitCode).toBe(1);
      expect(io.stdout()).toContain("LandofileNotFoundError");
      expect(await readFile(marker, "utf8")).toBe("started\n");
    });
  }, 30_000);

  test("refuses to start when the Landofile renames the applied app", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const marker = join(root, "marker");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("compose", marker));
      await Effect.runPromise(startAndStop(root, provider));
      await rename(file, `${file}.saved`);

      const failure = await Effect.runPromise(
        Effect.scoped(
          openLandoRuntime({
            cwd: root,
            plugins: { policy: "bundled-only", layers: defaultLayers(provider) },
          }).pipe(
            Effect.flatMap((runtime) => runtime.app({ root: AbsolutePath.make(root) })),
            Effect.flatMap((app) =>
              Effect.gen(function* () {
                // The handle holds applied state now, and the restored Landofile describes another app.
                const applied = yield* app.plan;
                expect("events" in applied).toBe(false);
                yield* Effect.promise(() =>
                  Bun.write(
                    file,
                    landofile("compose", marker).replace(`name: ${appName}`, `name: ${appName}-renamed`),
                  ),
                );
                return yield* Effect.flip(app.start());
              }),
            ),
          ),
        ),
      );

      // Then a tagged app-resolution refusal, not a start under the new identity.
      expect(failure._tag).toBe("AppResolveError");
      expect(failure).toMatchObject({ reason: "mismatch" });
      expect(await readFile(marker, "utf8")).toBe("started\n");
    });
  }, 30_000);

  test("fails before mutation when the Landofile cannot plan", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const marker = join(root, "marker");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("compose", marker));
      await Effect.runPromise(startAndStop(root, provider));
      await rename(file, `${file}.saved`);
      await Bun.write(file, landofile("missing-service-type", marker));

      const failure = await Effect.runPromise(
        Effect.scoped(
          openLandoRuntime({
            cwd: root,
            plugins: { policy: "bundled-only", layers: defaultLayers(provider) },
          }).pipe(
            Effect.flatMap((runtime) => runtime.app({ root: AbsolutePath.make(root) })),
            Effect.flatMap((app) => Effect.flip(app.start())),
          ),
        ),
      );

      // Then the planner's tagged failure, with the previous run's marker untouched.
      expect(failure._tag).toBe("LandofileValidationError");
      expect(await readFile(marker, "utf8")).toBe("started\n");
    });
  }, 30_000);
});
