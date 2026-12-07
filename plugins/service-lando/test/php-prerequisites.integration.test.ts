import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { buildKeyForService } from "@lando/engine/services/build-key";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { buildArtifactWithSources } from "@lando/engine/testing/build-source-store";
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
import { PHP_COMPOSER } from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI } from "../src/services/php-wp-cli.ts";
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

describe.skipIf(socket === undefined)("stock PHP prerequisites — live provider", () => {
  let built: { readonly ref: string; readonly remove: () => Promise<string> } | undefined;

  // The built image runs without a network, so every tool it reports came from the host-acquired bytes.
  const runOffline = (command: readonly string[]) => {
    if (socket === undefined || built === undefined) throw new Error("stock PHP image was not built");
    return runBuiltImage(socket.socketPath, built.ref, command, { offline: true });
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
      services: { [serviceName]: { type: "php:8.2", framework: "wordpress", xdebug: true } },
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
    const artifact = await buildArtifactWithSources(provider, {
      labels: { "dev.lando.test": crypto.randomUUID() },
      app: appId,
      service: serviceName,
      plan,
      buildKey,
      ref: `lando-build-test-${crypto.randomUUID()}-php`,
    });
    built = {
      ref: artifact.ref,
      remove: async () =>
        (await Effect.runPromise(provider.removeArtifact({ ...artifact, pruneParents: true }))).kind,
    };
  }, 900_000);

  afterAll(async () => {
    if (built !== undefined) expect(await built.remove()).toBe("removed");
  }, 120_000);

  test("builds the stock image with the pinned Composer, unzip, and common extensions", async () => {
    // When
    const composer = await runOffline(["composer", "--version"]);
    const unzip = await runOffline(["unzip", "-v"]);
    const modules = await runOffline(["php", "-m"]);

    // Then
    expect(composer.exitCode, composer.stderr).toBe(0);
    expect(composer.stdout).toContain(`Composer version ${PHP_COMPOSER.version}`);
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

  test("installs the pinned WP-CLI for a WordPress service", async () => {
    // When
    const wp = await runOffline(["wp", "--allow-root", "--version"]);

    // Then
    expect(wp.exitCode, wp.stderr).toBe(0);
    expect(wp.stdout).toContain(`WP-CLI ${PHP_WP_CLI.version}`);
  }, 60_000);

  test("compiles Xdebug from the pinned source tarball and removes the tarball", async () => {
    // When
    const modules = await runOffline(["php", "-m"]);
    const leftovers = await runOffline(["sh", "-c", "ls /tmp/lando-xdebug-* 2>/dev/null | wc -l"]);

    // Then
    expect(modules.exitCode, modules.stderr).toBe(0);
    expect(modules.stdout.split("\n").map((module) => module.trim())).toContain("xdebug");
    expect(leftovers.stdout.trim()).toBe("0");
  }, 60_000);
});
