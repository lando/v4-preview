import { describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { serviceTypes } from "../src/index.ts";
import { SUPPORTED_PHP_VERSIONS } from "../src/services/php.ts";
import { installablePhpExtensions, phpLoadedExtensions } from "../src/services/php-extension-catalog.ts";
import { buildServiceImage } from "./support/built-service-image.ts";
import { loadedPhpModules } from "./support/php-modules.ts";
import { runBuiltImage } from "./support/run-built-image.ts";

const socket = resolveLiveProviderSocket();
const DEFAULT_PHP_VERSION = "8.3";
const builtInFull = SUPPORTED_PHP_VERSIONS.filter(
  (version, index, all) => index === 0 || index === all.length - 1 || version === DEFAULT_PHP_VERSION,
);
const cases = SUPPORTED_PHP_VERSIONS.map((version) => ({
  version,
  extensions: builtInFull.includes(version) ? installablePhpExtensions(version) : [],
}));

/** Lines of `php --ri` for parts an extension silently compiles without when configured wrong. */
const OPTIONAL_PARTS: Readonly<Record<string, string>> = {
  brotli: "APCu serializer => brotli",
  event: "OpenSSL support => enabled",
  ftp: "FTPS support => enabled",
  imap: "SSL Support => enabled",
  memcached: "SASL support => yes",
  mongodb: "libmongoc SSL => enabled",
};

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
        expect([...loaded].sort()).toEqual([...phpLoadedExtensions(version), ...extensions].sort());
        const parts = Object.entries(OPTIONAL_PARTS).filter(([name]) => loaded.has(name));
        const info = await runBuiltImage(socket.socketPath, built.ref, [], {
          offline: true,
          script: `for name in ${parts.map(([name]) => name).join(" ")}; do php --ri $name; done`,
        });
        expect(parts.filter(([, line]) => !info.stdout.includes(line))).toEqual([]);
      } finally {
        expect(await built.remove()).toBe("removed");
      }
    },
    1_800_000,
  );
});
