import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileLoadOutsideRootError, LandofileValidationError } from "@lando/sdk/errors";
import { GlobalConfig, ServiceName } from "@lando/sdk/schema";
import { ConfigService, LandofileService, Logger } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";

import * as TestLandofileServiceLayer from "./landofile-layer.ts";
import { PEM, discover, discoverFailure, withApp } from "./landofile-load-expression-support.ts";

test("discovers load and import CA expressions", async () => {
  await withApp(async (appRoot) => {
    // Given
    await mkdir(join(appRoot, "certs"));
    await writeFile(join(appRoot, "certs", "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    type: node:22",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ load('./certs/corp.pem') }}\"",
        "          - \"{{ import('./certs/corp.pem') }}\"",
        "",
      ].join("\n"),
    );

    // When
    const landofile = await discover();

    // Then
    const ca = landofile.services?.[ServiceName.make("web")]?.tls?.ca?.certs;
    expect(ca?.[0]).toBe(PEM);
    expect(ca?.[1]).toMatchObject({
      _tag: "ImportRef",
      value: PEM,
      path: "./certs/corp.pem",
      basename: "corp.pem",
      checksum: createHash("sha256").update(PEM).digest("hex"),
      layer: "canonical",
    });
  });
});

test("resolves an env expression against the host environment", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(
      join(appRoot, ".lando.yml"),
      "name: \"{{ default(env.LANDO_APP_NAME, 'fallback-app') }}\"\n",
    );

    // When
    const landofile = await discover();

    // Then
    expect(landofile.name).toBe("fallback-app");
  });
});

test("fails closed when an env expression names an unset variable", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, ".lando.yml"), 'name: "{{ env.LANDO_UNSET_FIXTURE }}"\n');

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toMatchObject({
      _tag: "ConfigExpressionError",
      filePath: join(appRoot, ".lando.yml"),
      path: ["name"],
      expression: "{{ env.LANDO_UNSET_FIXTURE }}",
    });
  });
});

test("keeps host-reaching Landofile expressions unsupported", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, ".lando.yml"), "name: \"{{ which('php') }}\"\n");

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileValidationError);
  });
});

test("keeps context paths deferred when combined with load", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ default(load('./corp.pem'), env.CA) }}\"",
        "",
      ].join("\n"),
    );

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileValidationError);
  });
});

test("resolves import relative to an include fragment and preserves its layer", async () => {
  await withApp(async (appRoot) => {
    // Given
    await mkdir(join(appRoot, "fragments", "certs"), { recursive: true });
    await writeFile(join(appRoot, "fragments", "certs", "corp.pem"), PEM);
    await writeFile(
      join(appRoot, "fragments", "service.yml"),
      [
        "services:",
        "  web:",
        "    type: node:22",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ import('./certs/corp.pem') }}\"",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(appRoot, ".lando.yml"),
      ["name: trust-app", "includes:", "  - ./fragments/service.yml", ""].join("\n"),
    );

    // When
    const landofile = await discover();

    // Then
    expect(landofile.services?.[ServiceName.make("web")]?.tls?.ca?.certs?.[0]).toMatchObject({
      _tag: "ImportRef",
      path: "./certs/corp.pem",
      basename: "corp.pem",
      layer: "canonical",
    });
  });
});

test("rejects a lexical outside-root load through discovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-load-outside-"));
  const appRoot = join(root, "app");
  const cwd = process.cwd();
  try {
    // Given
    await mkdir(appRoot);
    await writeFile(join(root, "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ load('../corp.pem') }}\"",
        "",
      ].join("\n"),
    );
    process.chdir(appRoot);

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileLoadOutsideRootError);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a symlink outside-root load through discovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-load-symlink-outside-"));
  const appRoot = join(root, "app");
  const cwd = process.cwd();
  try {
    // Given
    await mkdir(appRoot);
    await writeFile(join(root, "corp.pem"), PEM);
    await symlink(join(root, "corp.pem"), join(appRoot, "corp.pem"));
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ load('./corp.pem') }}\"",
        "",
      ].join("\n"),
    );
    process.chdir(appRoot);

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileLoadOutsideRootError);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("allows and logs an opted-in outside-root load", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-load-outside-opt-in-"));
  const appRoot = join(root, "app");
  const cwd = process.cwd();
  const messages: string[] = [];
  try {
    // Given
    await mkdir(appRoot);
    await writeFile(join(root, "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    tls:",
        "      ca:",
        "        certs:",
        "          - \"{{ load('../corp.pem') }}\"",
        "",
      ].join("\n"),
    );
    process.chdir(appRoot);
    const config = Schema.decodeUnknownSync(GlobalConfig)({ landofileLoad: { allowOutsideRoot: true } });
    const layer = Layer.mergeAll(
      TestLandofileServiceLayer.layer,
      Layer.succeed(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
        }),
      ),
      Layer.succeed(
        Logger,
        Logger.of({
          debug: () => Effect.void,
          info: (message) => Effect.sync(() => messages.push(message)),
          warn: () => Effect.void,
          error: () => Effect.void,
        }),
      ),
    );

    // When
    const landofile = await Effect.runPromise(
      Effect.flatMap(LandofileService, (service) => service.discover).pipe(
        Effect.map((compiled) => compiled.document),
        Effect.provide(layer),
      ),
    );

    // Then
    expect(landofile.services?.[ServiceName.make("web")]?.tls?.ca?.certs).toEqual([PEM]);
    expect(messages).toEqual(["Landofile load used outside-root policy override"]);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["landofile", "tooling"] as const)(
  "logs an opted-in outside-root load from a %s fragment",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "lando-load-include-outside-opt-in-"));
    const appRoot = join(root, "app");
    const cwd = process.cwd();
    const messages: string[] = [];
    try {
      // Given
      await mkdir(join(appRoot, "fragments"), { recursive: true });
      await writeFile(join(root, "corp.pem"), PEM);
      await writeFile(
        join(appRoot, "fragments", "service.yml"),
        kind === "tooling"
          ? "tooling:\n  probe:\n    cmd: \"{{ load('../../corp.pem') }}\"\n"
          : [
              "services:",
              "  web:",
              "    type: node:22",
              "    tls:",
              "      ca:",
              "        certs:",
              "          - \"{{ load('../../corp.pem') }}\"",
              "",
            ].join("\n"),
      );
      await writeFile(
        join(appRoot, ".lando.yml"),
        kind === "tooling"
          ? "name: trust-app\nincludes:\n  - source: ./fragments/service.yml\n    kind: tooling\n    namespace: qa\n"
          : ["name: trust-app", "includes:", "  - ./fragments/service.yml", ""].join("\n"),
      );
      process.chdir(appRoot);
      const config = Schema.decodeUnknownSync(GlobalConfig)({ landofileLoad: { allowOutsideRoot: true } });
      const layer = Layer.mergeAll(
        TestLandofileServiceLayer.layer,
        Layer.succeed(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed(config),
            get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
          }),
        ),
        Layer.succeed(
          Logger,
          Logger.of({
            debug: () => Effect.void,
            info: (message) => Effect.sync(() => messages.push(message)),
            warn: () => Effect.void,
            error: () => Effect.void,
          }),
        ),
      );

      // When
      const landofile = await Effect.runPromise(
        Effect.flatMap(LandofileService, (service) => service.discover).pipe(
          Effect.map((compiled) => compiled.document),
          Effect.provide(layer),
        ),
      );

      // Then
      if (kind === "tooling") expect(landofile.tooling?.["qa:probe"]?.cmd).toBe(PEM);
      else expect(landofile.services?.[ServiceName.make("web")]?.tls?.ca?.certs).toEqual([PEM]);
      expect(messages).toEqual(["Landofile load used outside-root policy override"]);
    } finally {
      process.chdir(cwd);
      await rm(root, { recursive: true, force: true });
    }
  },
);
