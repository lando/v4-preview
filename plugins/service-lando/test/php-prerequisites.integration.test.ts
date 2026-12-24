import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { PHP_COMMON_EXTENSIONS, php82ServiceType } from "../src/services/php.ts";
import { PHP_COMPOSER } from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI } from "../src/services/php-wp-cli.ts";
import { type BuiltServiceImage, buildServiceImage } from "./support/built-service-image.ts";
import { runBuiltImage } from "./support/run-built-image.ts";

const socket = resolveLiveProviderSocket();

describe.skipIf(socket === undefined)("stock PHP prerequisites — live provider", () => {
  let built: BuiltServiceImage | undefined;

  // The built image runs without a network, so every tool it reports came from the host-acquired bytes.
  const runOffline = (command: readonly string[]) => {
    if (socket === undefined || built === undefined) throw new Error("stock PHP image was not built");
    return runBuiltImage(socket.socketPath, built.ref, command, { offline: true });
  };

  beforeAll(async () => {
    if (socket === undefined) return;
    built = await buildServiceImage({
      socketPath: socket.socketPath,
      serviceType: php82ServiceType,
      slug: "php-prerequisites-smoke",
      service: { type: "php:8.2", framework: "wordpress", xdebug: true },
      source: "php-prerequisites.integration.test",
    });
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
