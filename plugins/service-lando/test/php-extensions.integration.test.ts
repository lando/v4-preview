import { describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { php83ServiceType, php86ServiceType } from "../src/services/php.ts";
import { buildServiceImage } from "./support/built-service-image.ts";
import { loadedPhpModules } from "./support/php-modules.ts";
import { runBuiltImage } from "./support/run-built-image.ts";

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

  test("PHP 8.6 survives extension code that calls what it renamed or retyped", async () => {
    if (socket === undefined) throw new Error("a live provider socket is required");
    // Given
    const built = await buildServiceImage({
      socketPath: socket.socketPath,
      serviceType: php86ServiceType,
      slug: "php-extensions-86",
      service: { type: "php:8.6", via: "cli", extensions: ["igbinary", "memcached", "yaml"] },
      source: "php-extensions.integration.test",
    });
    try {
      // When
      const script = `
try {
  $session = session_start(["save_handler" => "memcached", "save_path" => "127.0.0.1:1", "use_cookies" => 0]);
} catch (Error $error) {
  $session = $error->getMessage();
}
echo json_encode([
  "truncated" => @igbinary_unserialize(substr(igbinary_serialize([1, 2, 3]), 0, 10)),
  "unknown class" => get_class(igbinary_unserialize(str_replace("stdClass", "NoClass1", igbinary_serialize(new stdClass)))),
  "timestamp" => yaml_parse("when: 2024-01-15T12:00:00Z")["when"],
  "session" => $session,
]);`;
      const result = await runBuiltImage(socket.socketPath, built.ref, ["php", "-r", script], {
        offline: true,
      });
      // Then
      expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        truncated: null,
        "unknown class": "__PHP_Incomplete_Class",
        timestamp: "2024-01-15T12:00:00Z",
        // No server listens there, so the handler has to fail. It must not take PHP down with it.
        session: "Failed to create session ID: memcached (path: 127.0.0.1:1)",
      });
    } finally {
      expect(await built.remove()).toBe("removed");
    }
  }, 900_000);
});
