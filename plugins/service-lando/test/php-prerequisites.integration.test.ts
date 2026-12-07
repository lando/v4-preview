import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { buildKeyForService } from "@lando/engine/services/build-key";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makePodmanApiClient, layer as makeProviderLayer } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";

import { PHP_COMMON_EXTENSIONS, php82ServiceType, phpServiceFeature } from "../src/services/php.ts";
import { composerCommandFor } from "../src/services/php-prerequisites.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { runBuiltImage } from "./support/run-built-image.ts";

const appId = AppId.make("php-prerequisites-smoke");
const serviceName = ServiceName.make("web");
const providerId = ProviderId.make("lando");
const appRoot = AbsolutePath.make("/tmp/php-prerequisites-smoke");
const metadata = {
  resolvedAt: "2026-07-23T00:00:00Z",
  source: "php-prerequisites.integration.test",
  runtime: 4 as const,
};
const planMetadata = {
  ...metadata,
  resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt),
};

const socket = resolveLiveProviderSocket();

const FIXTURE_PORT = 8099;
const FIXTURE_PAYLOAD = "lando composer fixture\n";
const fixtureDigest = new Bun.CryptoHasher("sha256").update(FIXTURE_PAYLOAD).digest("hex");

// Serves the fixture gzip-encoded only to a client that asks for it, and stalls after one byte
// on /stall so the test can count curl's attempts.
const FIXTURE_ROUTER = `<?php
$path = parse_url($_SERVER["REQUEST_URI"], PHP_URL_PATH);
if ($path === "/stall") {
  file_put_contents("/tmp/stall-attempts", "attempt\\n", FILE_APPEND);
  echo "x";
  flush();
  sleep(600);
  exit;
}
if (!str_contains($_SERVER["HTTP_ACCEPT_ENCODING"] ?? "", "gzip")) {
  http_response_code(406);
  exit;
}
header("Content-Encoding: gzip");
echo gzencode(${JSON.stringify(FIXTURE_PAYLOAD)});
`;

/**
 * Runs the stock Composer step against the in-container fixture server, with no network, and
 * reports the installed binary's digest, or `not-installed`.
 */
const composerStepScript = (path: string, sha256: string): string =>
  [
    "cat > /tmp/router.php <<'PHP'",
    FIXTURE_ROUTER,
    "PHP",
    `PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:${FIXTURE_PORT} /tmp/router.php >/dev/null 2>&1 &`,
    `i=0; until php -r 'exit(@fsockopen("127.0.0.1", ${FIXTURE_PORT}) ? 0 : 1);'; do i=$((i + 1)); [ "$i" -lt 100 ] || exit 97; sleep 0.1; done`,
    "rm -f /usr/local/bin/composer",
    `( ${composerCommandFor({ url: `http://127.0.0.1:${FIXTURE_PORT}${path}`, sha256 })} )`,
    "status=$?",
    "if [ -e /usr/local/bin/composer ]; then sha256sum /usr/local/bin/composer; else echo not-installed; fi",
    'if [ -e /tmp/stall-attempts ]; then echo "attempts=$(wc -l < /tmp/stall-attempts)"; fi',
    'exit "$status"',
  ].join("\n");

describe.skipIf(socket === undefined)("stock PHP prerequisites — live provider", () => {
  let built: { readonly ref: string; readonly remove: () => Promise<string> } | undefined;

  const builtImage = (): { readonly socketPath: string; readonly ref: string } => {
    if (socket === undefined || built === undefined) throw new Error("stock PHP image was not built");
    return { socketPath: socket.socketPath, ref: built.ref };
  };

  const runComposerStep = (path: string, sha256: string) => {
    const { socketPath, ref } = builtImage();
    return runBuiltImage(socketPath, ref, [], {
      asRoot: true,
      offline: true,
      script: composerStepScript(path, sha256),
    });
  };

  beforeAll(async () => {
    if (socket === undefined) return;
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "linux",
            podmanApi: makePodmanApiClient(socket.socketPath),
            sanitizeAppliedPlan: stripHostProxyRunLando,
          }),
        ),
      ),
    );
    const configuredService = Schema.decodeUnknownSync(LandofileShape)({
      name: String(appId),
      services: { [serviceName]: { type: "php:8.2" } },
    }).services?.[serviceName];
    if (configuredService === undefined) throw new Error("php:8.2 service did not decode");
    const service = await composeServicePlan({
      serviceType: php82ServiceType,
      service: configuredService,
      appRoot,
      appName: String(appId),
      serviceName: String(serviceName),
      metadata,
      featureOverrides: new Map([[phpServiceFeature.id, phpServiceFeature]]),
    });
    const plan: AppPlan = {
      id: appId,
      name: String(appId),
      slug: String(appId),
      root: appRoot,
      provider: providerId,
      services: { [serviceName]: service },
      routes: [],
      stores: [],
      fileSync: [],
      metadata: planMetadata,
      extensions: {},
    };
    const buildKey = await Effect.runPromise(buildKeyForService(provider, service));
    const artifact = await Effect.runPromise(
      Effect.scoped(
        provider.buildArtifact({
          labels: { "dev.lando.test": crypto.randomUUID() },
          app: appId,
          service: serviceName,
          plan,
          buildKey,
          ref: `lando-build-test-${crypto.randomUUID()}-php`,
        }),
      ),
    );
    built = {
      ref: artifact.ref,
      remove: async () =>
        (await Effect.runPromise(provider.removeArtifact({ ...artifact, pruneParents: true }))).kind,
    };
  }, 600_000);

  afterAll(async () => {
    if (built !== undefined) expect(await built.remove()).toBe("removed");
  }, 120_000);

  test("builds the stock image with verified Composer, unzip, and common extensions", async () => {
    // Given
    const { socketPath, ref } = builtImage();

    // When
    const composer = await runBuiltImage(socketPath, ref, ["composer", "--version"]);
    const unzip = await runBuiltImage(socketPath, ref, ["unzip", "-v"]);
    const modules = await runBuiltImage(socketPath, ref, ["php", "-m"]);

    // Then
    expect(composer.exitCode, composer.stderr).toBe(0);
    expect(composer.stdout).toContain("Composer version 2.10.2");
    expect(unzip.exitCode, unzip.stderr).toBe(0);
    expect(unzip.stdout).toContain("UnZip 6.00");
    expect(modules.exitCode, modules.stderr).toBe(0);
    const loaded = new Set(
      modules.stdout
        .split("\n")
        .map((module) => module.trim().toLowerCase())
        .map((module) => (module === "zend opcache" ? "opcache" : module)),
    );
    for (const extension of PHP_COMMON_EXTENSIONS) expect(loaded.has(extension)).toBe(true);
  }, 60_000);

  test("asks for a compressed Composer download and installs the decoded bytes", async () => {
    // Given: a server that refuses clients that do not accept gzip.
    // When
    const result = await runComposerStep("/composer.phar", fixtureDigest);

    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`${fixtureDigest}  /usr/local/bin/composer`);
  }, 60_000);

  test("refuses to install a Composer download whose checksum does not match", async () => {
    // Given: the pinned digest of different bytes.
    // When
    const result = await runComposerStep("/composer.phar", "0".repeat(64));

    // Then
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Composer checksum mismatch");
    expect(result.stdout).toContain("not-installed");
  }, 60_000);

  test("retries a stalled Composer download, then fails the step", async () => {
    // Given: a server that sends one byte and then stops.
    // When
    const result = await runComposerStep("/stall", fixtureDigest);

    // Then: each attempt aborts once it stays under the speed floor, and all retries are spent.
    expect(result.exitCode, result.stderr).toBe(28);
    expect(result.stdout).toContain("attempts=4");
    expect(result.stdout).toContain("not-installed");
  }, 300_000);
});
