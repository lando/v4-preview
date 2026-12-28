import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveLandofileLoadExpressions } from "@lando/landofile/load-expression";

import { LandofileImportRefMisuseError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { PEM, discoverFailure, withApp } from "./landofile-load-expression-support.ts";

const resolveService = (appRoot: string, service: unknown) =>
  Effect.runPromise(
    Effect.result(
      resolveLandofileLoadExpressions({
        value: { services: { web: service } },
        source: {
          appRoot,
          sourcePath: join(appRoot, ".lando.yml"),
          sourceRoot: appRoot,
          layer: "canonical",
        },
        policy: {
          allowOutsideRoot: false,
          maxFileBytes: 1_048_576,
          maxFilesPerExpression: 16,
          maxRecursionDepth: 4,
        },
      }),
    ),
  );

test("accepts an ImportRef in the services tls.ca.certs list", async () => {
  await withApp(async (appRoot) => {
    await writeFile(join(appRoot, "corp.pem"), PEM);

    const resolved = Result.getOrThrow(
      await resolveService(appRoot, { tls: { ca: { certs: ["{{ import('./corp.pem') }}"] } } }),
    );

    expect(resolved.value).toMatchObject({
      services: { web: { tls: { ca: { certs: [{ _tag: "ImportRef", value: PEM }] } } } },
    });
  });
});

test.each([
  ["tls.ca.certs", { tls: { ca: { certs: "{{ import('./corp.pem') }}" } } }],
  ["tls.cert.file", { tls: { cert: { file: "{{ import('./corp.pem') }}", key: "./corp.key" } } }],
])("rejects an ImportRef at %s, which is not a CA list entry", async (path, service) => {
  await withApp(async (appRoot) => {
    await writeFile(join(appRoot, "corp.pem"), PEM);

    const resolved = await resolveService(appRoot, service);

    if (Result.isSuccess(resolved)) throw new Error("expected the import to be refused");
    expect(resolved.failure).toBeInstanceOf(LandofileImportRefMisuseError);
    expect(resolved.failure).toMatchObject({ configPath: `services.web.${path}` });
  });
});

test("rejects an ImportRef at a non-accepting key", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    environment:",
        "      BAD: \"{{ import('./corp.pem') }}\"",
        "",
      ].join("\n"),
    );

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileImportRefMisuseError);
  });
});

test("rejects a nested ImportRef produced at a non-accepting key", async () => {
  await withApp(async (appRoot) => {
    // Given
    await writeFile(join(appRoot, "corp.pem"), PEM);
    await writeFile(
      join(appRoot, ".lando.yml"),
      [
        "name: trust-app",
        "services:",
        "  web:",
        "    environment:",
        "      BAD: \"{{ { nested: import('./corp.pem') } }}\"",
        "",
      ].join("\n"),
    );

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileImportRefMisuseError);
    expect(failure).toMatchObject({ configPath: "services.web.environment.BAD.nested" });
  });
});

test("rejects a nested ImportRef after an accepted CA list item", async () => {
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
        "        certs: \"{{ [import('./corp.pem'), { nested: import('./corp.pem') }] }}\"",
        "",
      ].join("\n"),
    );

    // When
    const failure = await discoverFailure();

    // Then
    expect(failure).toBeInstanceOf(LandofileImportRefMisuseError);
    expect(failure).toMatchObject({ configPath: "services.web.tls.ca.certs.1.nested" });
  });
});
