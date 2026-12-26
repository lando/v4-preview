import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveLandofileLoadExpressions } from "@lando/landofile/load-expression";

import { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService, LandofileService } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import * as TestLandofileServiceLayer from "./landofile-layer.ts";
import { IMPORTED_PEM, PEM, withApp } from "./landofile-load-expression-support.ts";

test("refuses load calls nested deeper than the fixed limit", async () => {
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
        "          - \"{{ load(load(load(load(load('./corp.pem'))))) }}\"",
        "",
      ].join("\n"),
    );
    const config = Schema.decodeUnknownSync(GlobalConfig)({});
    const layer = Layer.merge(
      TestLandofileServiceLayer.layer,
      Layer.succeed(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
        }),
      ),
    );

    // When
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(LandofileService, (service) => service.discover).pipe(Effect.provide(layer)),
    );

    // Then
    if (Exit.isSuccess(exit)) throw new Error("expected limit failure");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
      _tag: "LandofileLoadLimitError",
      kind: "recursion-depth",
      limit: 4,
      observed: 5,
    });
  });
});

test("enforces the file-byte limit", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "one.pem"), PEM);
    const source = {
      appRoot,
      sourcePath: join(appRoot, ".lando.yml"),
      sourceRoot: appRoot,
      layer: "canonical" as const,
    };

    // When
    const exit = await Effect.runPromiseExit(
      resolveLandofileLoadExpressions({
        value: "{{ load('./one.pem') }}",
        source,
        policy: {
          allowOutsideRoot: false,
          maxFileBytes: 1,
          maxFilesPerExpression: 16,
          maxRecursionDepth: 4,
        },
      }),
    );

    // Then
    if (Exit.isSuccess(exit)) throw new Error("expected load limit");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({ kind: "file-bytes" });
  });
});

test("reports binary FileRef encoding for invalid UTF-8 bytes", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "binary.dat"), new Uint8Array([0xff, 0xfe]));
    const source = {
      appRoot,
      sourcePath: join(appRoot, ".lando.yml"),
      sourceRoot: appRoot,
      layer: "canonical" as const,
    };

    // When
    const resolved = await Effect.runPromise(
      resolveLandofileLoadExpressions({
        value: "{{ load('./binary.dat').encoding }}",
        source,
        policy: {
          allowOutsideRoot: false,
          maxFileBytes: 1_048_576,
          maxFilesPerExpression: 16,
          maxRecursionDepth: 4,
        },
      }),
    );

    // Then
    expect(resolved.value).toBe("binary");
  });
});

test("enforces the per-expression file-count limit", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "one.pem"), PEM);
    await writeFile(join(appRoot, "two.pem"), IMPORTED_PEM);
    const source = {
      appRoot,
      sourcePath: join(appRoot, ".lando.yml"),
      sourceRoot: appRoot,
      layer: "canonical" as const,
    };

    // When
    const exit = await Effect.runPromiseExit(
      resolveLandofileLoadExpressions({
        value: "{{ [load('./one.pem'), load('./two.pem')] }}",
        source,
        policy: {
          allowOutsideRoot: false,
          maxFileBytes: 1_048_576,
          maxFilesPerExpression: 1,
          maxRecursionDepth: 4,
        },
      }),
    );

    // Then
    if (Exit.isSuccess(exit)) throw new Error("expected load limit");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
      kind: "files-per-expression",
    });
  });
});
