import { describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { serviceTypes } from "../src/index.ts";
import { PHP_COMMON_EXTENSIONS, SUPPORTED_PHP_VERSIONS } from "../src/services/php.ts";
import {
  PHP_EXTENSION_NAMES,
  phpExtensionSource,
  phpLoadedExtensions,
} from "../src/services/php-extension-catalog.ts";
import { buildServiceImage } from "./support/built-service-image.ts";
import { loadedPhpModules } from "./support/php-modules.ts";

const socket = resolveLiveProviderSocket();
const DEFAULT_PHP_VERSION = "8.3";
const builtInFull = SUPPORTED_PHP_VERSIONS.filter(
  (version, index, all) => index === 0 || index === all.length - 1 || version === DEFAULT_PHP_VERSION,
);
const cases = SUPPORTED_PHP_VERSIONS.map((version) => ({
  version,
  extensions: builtInFull.includes(version)
    ? PHP_EXTENSION_NAMES.filter(
        (name) => !phpLoadedExtensions(version).has(name) && phpExtensionSource(name, version) !== undefined,
      )
    : [],
}));

describe.skipIf(socket === undefined)("PHP extension catalog — live provider", () => {
  test.each(cases)(
    "PHP $version loads Lando's common extensions and $extensions.length more without a warning",
    async ({ version, extensions }) => {
      const serviceType = serviceTypes.get(`php:${version}`);
      if (socket === undefined || serviceType === undefined) throw new Error("no socket or PHP service type");
      // Given
      const built = await buildServiceImage({
        socketPath: socket.socketPath,
        serviceType,
        slug: `php-extension-catalog-${version.replace(".", "")}`,
        service: { type: `php:${version}`, extensions },
        source: "php-extension-catalog.integration.test",
      });
      try {
        // When
        const loaded = await loadedPhpModules(socket.socketPath, built.ref);
        // Then: exactly what the image had before plus what was asked for.
        expect(PHP_COMMON_EXTENSIONS.filter((name) => !loaded.has(name))).toEqual([]);
        expect([...loaded].sort()).toEqual([...phpLoadedExtensions(version), ...extensions].sort());
      } finally {
        expect(await built.remove()).toBe("removed");
      }
    },
    1_800_000,
  );
});
