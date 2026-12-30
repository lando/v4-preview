import { describe, expect, test } from "bun:test";

import {
  PHP_STOCK_DEBIAN_SUITE,
  PHP_VIA_MODES,
  SUPPORTED_PHP_VERSIONS,
  phpImageFor,
  phpStockDebianSuite,
} from "../src/services/default-images.ts";
import { phpDbClientBuildStepsForSources } from "../src/services/php-db-client-sources.ts";
import { installablePhpExtensions, phpExtensionAptPackages } from "../src/services/php-extension-catalog.ts";
import { phpExtensionsBuildStep, resolvePhpExtensions } from "../src/services/php-extensions.ts";
import { PHP_IMAP_LIBC_CLIENT_PINS } from "../src/services/php-imap-libc-client.ts";
import { phpMysqlArmSource } from "../src/services/php-mysql-arm.ts";
import { phpPrerequisitesCommand } from "../src/services/php-prerequisites.ts";
import type { PhpRuntimePolicy } from "../src/services/php-runtime-policy.ts";

describe("stock Debian suite mapping", () => {
  test("keeps every catalog PHP version on bookworm", () => {
    expect(PHP_STOCK_DEBIAN_SUITE).toEqual({
      "8.1": "bookworm",
      "8.2": "bookworm",
      "8.3": "bookworm",
      "8.4": "bookworm",
      "8.5": "bookworm",
      "8.6": "bookworm",
    });
    for (const version of SUPPORTED_PHP_VERSIONS) {
      expect(phpStockDebianSuite(version)).toBe("bookworm");
      for (const via of PHP_VIA_MODES) {
        expect(phpImageFor(version, via)).toBe(`php:${version}-${via}-bookworm`);
        expect(phpImageFor(version, via, "trixie")).toBe(`php:${version}-${via}-trixie`);
      }
    }
  });
});

describe("PHP prerequisites on Debian trixie", () => {
  test("keeps the bookworm freetype package name and order", () => {
    expect(phpPrerequisitesCommand("8.3")).toBe(phpPrerequisitesCommand("8.3", "bookworm"));
    expect(phpPrerequisitesCommand("8.3")).toContain("libfreetype6-dev");
    expect(phpPrerequisitesCommand("8.3")).not.toContain("libfreetype-dev ");
  });

  test("installs libfreetype-dev on trixie so gd can still configure", () => {
    const command = phpPrerequisitesCommand("8.3", "trixie");
    expect(command).toContain("libfreetype-dev");
    expect(command).not.toContain("libfreetype6-dev");
    expect(command).toContain("docker-php-ext-configure gd --with-freetype --with-jpeg");
  });
});

describe("PHP imap on Debian trixie", () => {
  test("keeps the bookworm libc-client apt packages", () => {
    expect(phpExtensionAptPackages("imap", "bookworm")).toEqual(["libc-client2007e-dev", "libkrb5-dev"]);
    const bookworm = phpExtensionsBuildStep("8.3", ["imap"]);
    expect(bookworm?.command).toBe(phpExtensionsBuildStep("8.3", ["imap"], "bookworm")?.command);
    expect(String(bookworm?.command)).toContain("libc-client2007e-dev");
    expect(String(bookworm?.command)).not.toContain("/tmp/lando-imap");
    expect(
      (bookworm?.buildKeyInputs as { extensions?: { imapLibcClient?: unknown } } | undefined)?.extensions
        ?.imapLibcClient,
    ).toBeUndefined();
  });

  test("installs pinned bookworm uw-imap debs on trixie", () => {
    expect(phpExtensionAptPackages("imap", "trixie")).toEqual(["libkrb5-dev", "libpam0g-dev", "libssl-dev"]);
    const step = phpExtensionsBuildStep("8.3", ["imap"], "trixie");
    const command = String(step?.command);
    expect(command).toContain("libkrb5-dev");
    expect(command).toContain("libpam0g-dev");
    expect(command).toContain("libssl-dev");
    expect(command).not.toContain(
      "apt-get -o Acquire::Retries=3 install -y --no-install-recommends libc-client2007e-dev",
    );
    expect(command).toContain("/tmp/lando-imap");
    expect(command).toContain(PHP_IMAP_LIBC_CLIENT_PINS.amd64.artifacts[0]?.url ?? "");
    expect(command).toContain(PHP_IMAP_LIBC_CLIENT_PINS.arm64.artifacts[0]?.url ?? "");
    expect(command).toContain("sha256sum -c");
    expect(step?.buildKeyInputs).toMatchObject({
      extensions: { imapLibcClient: PHP_IMAP_LIBC_CLIENT_PINS },
    });
  });
});

describe("PHP database clients on Debian trixie", () => {
  test("keeps bookworm vendor URLs on the default family", () => {
    const [mysql] = phpDbClientBuildStepsForSources([{ family: "mysql", version: "8.4" }]);
    const [mariadb] = phpDbClientBuildStepsForSources([{ family: "mariadb", version: "11.4" }]);
    const [postgres] = phpDbClientBuildStepsForSources([{ family: "postgres", version: "18" }]);
    expect(String(mysql?.command)).toContain("https://repo.mysql.com/apt/debian bookworm mysql-8.4-lts");
    expect(String(mariadb?.command)).toContain("https://deb.mariadb.org/11.4/debian bookworm main");
    expect(String(postgres?.command)).toContain(
      "https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main",
    );
    expect(phpMysqlArmSource("8.4").command).toContain("libaio1 ");
    expect(phpMysqlArmSource("8.4").command).not.toContain("libaio1t64");
  });

  test("uses trixie vendor dists when they exist and bookworm fallbacks when they do not", () => {
    const [mysql80] = phpDbClientBuildStepsForSources([{ family: "mysql", version: "8.0" }], "debian-trixie");
    const [mysql84] = phpDbClientBuildStepsForSources([{ family: "mysql", version: "8.4" }], "debian-trixie");
    const [mysql97] = phpDbClientBuildStepsForSources([{ family: "mysql", version: "9.7" }], "debian-trixie");
    const [mariadb1011] = phpDbClientBuildStepsForSources(
      [{ family: "mariadb", version: "10.11" }],
      "debian-trixie",
    );
    const [mariadb114] = phpDbClientBuildStepsForSources(
      [{ family: "mariadb", version: "11.4" }],
      "debian-trixie",
    );
    const [mariadb118] = phpDbClientBuildStepsForSources(
      [{ family: "mariadb", version: "11.8" }],
      "debian-trixie",
    );
    const [postgres] = phpDbClientBuildStepsForSources(
      [{ family: "postgres", version: "18" }],
      "debian-trixie",
    );
    expect(String(mysql80?.command).split(";; arm64)")[0]).toContain(
      "https://repo.mysql.com/apt/debian bookworm mysql-8.0",
    );
    expect(String(mysql84?.command).split(";; arm64)")[0]).toContain(
      "https://repo.mysql.com/apt/debian trixie mysql-8.4-lts",
    );
    expect(String(mysql97?.command).split(";; arm64)")[0]).toContain(
      "https://repo.mysql.com/apt/debian trixie mysql-9.7-lts",
    );
    expect(String(mariadb1011?.command)).toContain("https://deb.mariadb.org/10.11/debian bookworm main");
    expect(String(mariadb114?.command)).toContain("https://deb.mariadb.org/11.4/debian bookworm main");
    expect(String(mariadb118?.command)).toContain("https://deb.mariadb.org/11.8/debian trixie main");
    expect(String(postgres?.command)).toContain("https://apt.postgresql.org/pub/repos/apt trixie-pgdg main");
    expect(String(mysql84?.command)).toContain("libaio1t64");
    expect(String(mysql84?.command)).toContain("libssl3t64");
    expect(phpMysqlArmSource("8.4", "debian-trixie").command).toContain("libaio1t64");
  });
});

describe("PHP PECL pins that GCC 14 rejects on PHP 8.6", () => {
  test.each(["igbinary", "uploadprogress", "yaml"] as const)(
    "keeps %s on PHP 8.6 bookworm and refuses it on trixie",
    (name) => {
      expect(installablePhpExtensions("8.6")).toContain(name);
      expect(installablePhpExtensions("8.6", "bookworm")).toContain(name);
      expect(installablePhpExtensions("8.6", "trixie")).not.toContain(name);
      expect(installablePhpExtensions("8.5", "trixie")).toContain(name);
      const stock = (family: "debian-bookworm" | "debian-trixie"): PhpRuntimePolicy => ({
        artifactSource: "stock",
        processAuthority: "lando",
        baseFamily: { kind: "known", family, evidence: "stock" },
        reference: `php:8.6-apache-${family === "debian-trixie" ? "trixie" : "bookworm"}`,
        logMode: "apache-console",
      });
      expect(
        resolvePhpExtensions({ extensions: [name], version: "8.6", policy: stock("debian-bookworm") }),
      ).toEqual([name]);
      expect(() =>
        resolvePhpExtensions({ extensions: [name], version: "8.6", policy: stock("debian-trixie") }),
      ).toThrow(
        expect.objectContaining({
          issues: [
            expect.objectContaining({
              path: ["extensions", 0],
              reason: "extensions.unsupported-version",
              message: `The PHP extension "${name}" is not available on PHP 8.6 with Debian trixie.`,
            }),
          ],
        }),
      );
    },
  );
});
