import { describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { php83ServiceType } from "../src/services/php.ts";
import { buildServiceImage } from "./support/built-service-image.ts";
import { loadedPhpModules } from "./support/php-modules.ts";

const socket = resolveLiveProviderSocket();

describe.skipIf(socket === undefined)("PHP extensions — live provider", () => {
  test.each(["fpm", "cli"])(
    "loads soap, redis and imagick on %s without a warning",
    async (via) => {
      if (socket === undefined) throw new Error("a live provider socket is required");
      // Given
      const built = await buildServiceImage({
        socketPath: socket.socketPath,
        serviceType: php83ServiceType,
        slug: `php-extensions-${via}`,
        service: { type: "php:8.3", via, extensions: ["soap", "redis", "imagick"] },
        source: "php-extensions.integration.test",
      });
      try {
        // When
        const loaded = await loadedPhpModules(socket.socketPath, built.ref);
        // Then
        expect([...loaded]).toEqual(expect.arrayContaining(["soap", "redis", "imagick"]));
      } finally {
        expect(await built.remove()).toBe("removed");
      }
    },
    900_000,
  );
});
