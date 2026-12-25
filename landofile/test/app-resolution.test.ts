import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeUserAppResolution } from "@lando/landofile/app-resolution";
import { discoveryCwd } from "@lando/landofile/operation-discovery";

import { AbsolutePath, type LandofileShape, LoadScopedLandofile } from "@lando/sdk/schema";
import type { LandofileService } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

const makeResolution = () =>
  makeUserAppResolution({
    assertVersionConstraint: () => Effect.void,
  });

const compiled = (document: LandofileShape) =>
  LoadScopedLandofile.make({
    stage: "load-scoped",
    document,
    pendingSites: [],
    context: { appRoot: AbsolutePath.make(process.cwd()), env: {} },
  });
const serviceFor = (shape: LandofileShape): Context.Service.Shape<typeof LandofileService> => ({
  discover: Effect.succeed(compiled(shape)),
});

describe("user app resolution seam", () => {
  test.each([
    ["global", "global"],
    ["Global", "global"],
    ["global!", "global"],
    ["--GLOBAL--", "global"],
    ["Global ABCDEF0123456789", "global-abcdef0123456789"],
    ["scratch-shop-a1b2c3", "scratch-shop-a1b2c3"],
    ["Scratch Old Facade", "scratch-old-facade"],
    [`scratch-${"x".repeat(42)}-a1b2c3-cut-at-57`, `scratch-${"x".repeat(42)}-a1b2c3`],
  ])("refuses the reserved normalized app slug for %s", async (name, reserved) => {
    await expect(
      Effect.runPromise(makeResolution().loadUserLandofile(serviceFor({ name }))),
    ).rejects.toMatchObject({
      _tag: "AppIdReservedError",
      reserved,
    });
  });

  test.each([
    ["scratch-old-facade", "old-facade"],
    ["scratch-scratch-shop-a1b2c3", "shop-a1b2c3"],
    ["scratch-7-a1b2c3", "app-7-a1b2c3"],
  ])("suggests a usable name instead of %s", async (name, suggested) => {
    const load = (candidate: string) =>
      Effect.runPromise(makeResolution().loadUserLandofile(serviceFor({ name: candidate })));

    await expect(load(name)).rejects.toMatchObject({
      suggested,
      remediation: expect.stringContaining(`name: ${suggested}`),
    });
    expect((await load(suggested)).document.name).toBe(suggested);
  });

  test.each(["scratch", "scratch-a1b2c3", "scratch-shop", "scratch-shop-a1b2c", "my-scratch-shop-a1b2c3"])(
    "allows %s, which no scratch id can match",
    async (name) => {
      const result = await Effect.runPromise(makeResolution().loadUserLandofile(serviceFor({ name })));
      expect(result.document.name).toBe(name);
    },
  );

  test("a scratch app's rendered file may carry only that scratch app's id", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-resolution-scratch-"));
    const filePath = join(root, ".lando.yml");
    try {
      await writeFile(filePath, "name: scratch-shop-a1b2c3\n");
      const load = (id: string) => Effect.runPromise(makeResolution().loadScratchLandofileFile(filePath, id));
      expect((await load("scratch-shop-a1b2c3")).document.name).toBe("scratch-shop-a1b2c3");
      await expect(load("scratch-other-a1b2c3")).rejects.toMatchObject({ _tag: "AppIdReservedError" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("materializes recipe expressions when loading a non-layer file", async () => {
    // Given
    const resolution = makeResolution();
    const appRoot = await mkdtemp(join(tmpdir(), "lando-resolution-file-"));
    const filePath = join(appRoot, "custom.yml");
    await writeFile(
      filePath,
      [
        "name: direct",
        "recipe:",
        '  id: "lamp"',
        '  version: "0.1.0"',
        "  producer:",
        '    sourceKind: "bundled"',
        '    packageName: "@lando/recipe-lamp"',
        '    recipeId: "lamp"',
        '    manifestVersion: "0.1.0"',
        `    contentDigest: "sha256:${"0".repeat(64)}"`,
        "  options:",
        '    php: "8.4"',
        "services:",
        "  appserver:",
        '    type: "php:{{ recipe.php }}"',
        "",
      ].join("\n"),
    );

    try {
      // When
      const result = await Effect.runPromise(resolution.loadUserLandofileFile(filePath));

      // Then
      const appserver = Object.values(result.document.services ?? {})[0];
      expect(appserver?.type).toBe("php:8.4");
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("loadUserLandofile returns the discovered Landofile for a normal app", async () => {
    // Given
    const resolution = makeResolution();
    const service = serviceFor({ name: "myapp" });

    // When
    const result = await Effect.runPromise(resolution.loadUserLandofile(service));

    // Then
    expect(result.document.name).toBe("myapp");
  });

  test("loadUserLandofileAt scopes concurrent discovery without changing process cwd", async () => {
    // Given
    const firstResolution = makeResolution();
    const secondResolution = makeResolution();
    const left = await realpath(await mkdtemp(join(tmpdir(), "lando-resolution-left-")));
    const right = await realpath(await mkdtemp(join(tmpdir(), "lando-resolution-right-")));
    const previous = process.cwd();
    const firstCanRestore = Promise.withResolvers<void>();
    const firstInDiscover = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const secondMayObserve = Promise.withResolvers<void>();

    try {
      let secondObserved = "";
      const firstService = {
        discover: Effect.promise(async () => {
          firstInDiscover.resolve();
          await firstCanRestore.promise;
          return compiled({ name: "first" });
        }),
      } satisfies Context.Service.Shape<typeof LandofileService>;
      const secondService = {
        discover: Effect.flatMap(discoveryCwd(), (cwd) =>
          Effect.promise(async () => {
            await secondMayObserve.promise;
            secondObserved = cwd;
            return compiled({ name: "second" });
          }),
        ),
      } satisfies Context.Service.Shape<typeof LandofileService>;

      // When
      const first = Effect.runPromise(firstResolution.loadUserLandofileAt(firstService, right));
      await firstInDiscover.promise;
      const second = Effect.runPromise(
        Effect.sync(() => secondStarted.resolve()).pipe(
          Effect.andThen(secondResolution.loadUserLandofileAt(secondService, right)),
          Effect.timeout("1 second"),
        ),
      );
      await secondStarted.promise;
      firstCanRestore.resolve();
      await first;
      secondMayObserve.resolve();
      const secondResult = await second;

      // Then
      expect(secondResult.document.name).toBe("second");
      expect(secondObserved).toBe(right);
      expect(process.cwd()).toBe(previous);
    } finally {
      firstCanRestore.resolve();
      secondMayObserve.resolve();
      await rm(left, { recursive: true, force: true });
      await rm(right, { recursive: true, force: true });
    }
  });
});
