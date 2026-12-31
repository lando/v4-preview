import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import {
  PHP_STOCK_DEBIAN_SUITE,
  PHP_VIA_MODES,
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
  phpImageFor,
  phpStockDebianSuite,
} from "../src/services/default-images.ts";
import {
  PHP_FEATURE_ID,
  php81ServiceType,
  php82ServiceType,
  php83ServiceType,
  php84ServiceType,
  php85ServiceType,
  php86ServiceType,
  phpServiceFeature,
} from "../src/services/php.ts";
import { phpDbClientBuildStepsForSources } from "../src/services/php-db-client-sources.ts";
import { installablePhpExtensions, phpExtensionAptPackages } from "../src/services/php-extension-catalog.ts";
import { phpExtensionsBuildStep, resolvePhpExtensions } from "../src/services/php-extensions.ts";
import {
  PHP_IMAP_LIBC_CLIENT_PINS,
  phpImapLibcClientInstallCommand,
  phpImapLibcClientInstallSequence,
} from "../src/services/php-imap-libc-client.ts";
import { phpMysqlArmSource } from "../src/services/php-mysql-arm.ts";
import {
  PHP_PREREQUISITES_STEP_ID,
  phpPrerequisitesBuildKeyInputs,
  phpPrerequisitesCommand,
} from "../src/services/php-prerequisites.ts";
import type { PhpRuntimePolicy } from "../src/services/php-runtime-policy.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const PHP_SERVICE_TYPES: Readonly<Record<SupportedPhpVersion, ServiceType>> = {
  "8.1": php81ServiceType,
  "8.2": php82ServiceType,
  "8.3": php83ServiceType,
  "8.4": php84ServiceType,
  "8.5": php85ServiceType,
  "8.6": php86ServiceType,
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
});

const composeStockPhpPlan = (
  version: SupportedPhpVersion,
  via: (typeof PHP_VIA_MODES)[number],
): Promise<ServicePlan> => {
  const serviceType = PHP_SERVICE_TYPES[version];
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-stock-trixie-guard",
    services: { web: { type: serviceType.id, via } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/php-stock-trixie-guard",
    appName: "php-stock-trixie-guard",
    serviceName: "web",
    metadata: {
      resolvedAt: "2026-12-30T00:00:00Z",
      source: "/srv/apps/php-stock-trixie-guard/.lando.yml",
      runtime: 4,
    },
    featureOverrides: new Map([[PHP_FEATURE_ID, phpServiceFeature]]),
  });
};

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const runSh = async (script: string) => {
  const child = Bun.spawn(["sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
};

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
    expect(command).toContain("dpkg -i");
    expect(command).toContain("( dpkg -i");
    expect(command).not.toContain("sources.list.d");
    expect(command).not.toContain("deb.debian.org");
    expect(phpImapLibcClientInstallCommand()).toContain("( dpkg -i");
    expect(step?.buildKeyInputs).toMatchObject({
      extensions: { imapLibcClient: PHP_IMAP_LIBC_CLIENT_PINS },
    });
  });

  test("a failed download fails the step and does not run apt-get -f", async () => {
    const result = await runSh(
      phpImapLibcClientInstallSequence(["echo download-ran; false"], "echo checksum-ran", [
        "/tmp/lando-imap/0.deb",
      ]),
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("download-ran");
    expect(result.output).not.toContain("checksum-ran");
  });

  test("a bad checksum fails the step and does not run apt-get -f", async () => {
    const result = await runSh(
      phpImapLibcClientInstallSequence(["echo download-ran"], "echo checksum-ran; false", [
        "/tmp/lando-imap/0.deb",
      ]),
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("download-ran");
    expect(result.output).toContain("checksum-ran");
    expect(result.output).not.toMatch(/dpkg -i|apt-get /u);
  });
});

describe("stock PHP plans stay on bookworm", () => {
  test("stock image, prerequisite command, and build keys match the bookworm mapping", async () => {
    for (const version of SUPPORTED_PHP_VERSIONS) {
      expect(phpStockDebianSuite(version)).toBe("bookworm");
      expect(phpPrerequisitesCommand(version)).toBe(phpPrerequisitesCommand(version, "bookworm"));
      expect(phpPrerequisitesBuildKeyInputs(version)).toEqual(
        phpPrerequisitesBuildKeyInputs(version, "bookworm"),
      );
      expect(phpPrerequisitesBuildKeyInputs(version).aptPackages).toContain("libfreetype6-dev");
      expect(phpPrerequisitesBuildKeyInputs(version).aptPackages).not.toContain("libfreetype-dev");
      if (installablePhpExtensions(version, "bookworm").includes("imap")) {
        expect(phpExtensionsBuildStep(version, ["imap"])?.command).toBe(
          phpExtensionsBuildStep(version, ["imap"], "bookworm")?.command,
        );
      }
      for (const via of PHP_VIA_MODES) {
        const plan = await composeStockPhpPlan(version, via);
        expect(plan.artifact).toEqual({ kind: "ref", ref: `php:${version}-${via}-bookworm` });
        const encoded = JSON.stringify(buildStepsFor(plan));
        expect(encoded).not.toContain("trixie");
        expect(encoded).not.toContain("imapLibcClient");
        expect(encoded).not.toContain('"libfreetype-dev"');
        const prerequisites = buildStepsFor(plan).find((step) => step.id === PHP_PREREQUISITES_STEP_ID);
        expect(prerequisites?.buildKeyInputs).toEqual(phpPrerequisitesBuildKeyInputs(version, "bookworm"));
      }
    }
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

  test("limits a vendor bookworm source to one named install and then deletes it", () => {
    const [mysql80] = phpDbClientBuildStepsForSources([{ family: "mysql", version: "8.0" }], "debian-trixie");
    const [mariadb1011] = phpDbClientBuildStepsForSources(
      [{ family: "mariadb", version: "10.11" }],
      "debian-trixie",
    );
    const mysql = String(mysql80?.command).split(";; arm64)")[0] ?? "";
    const mariadb = String(mariadb1011?.command);
    for (const command of [mysql, mariadb]) {
      expect(command).toContain("/etc/apt/sources.list.d/");
      expect(command).toContain("rm -rf /var/lib/apt/lists/* /etc/apt/sources.list.d/");
      expect(command).not.toContain("deb.debian.org");
      expect(command).not.toContain("snapshot.debian.org");
    }
    expect(mysql).toContain("https://repo.mysql.com/apt/debian bookworm mysql-8.0");
    expect(mysql).toContain("install -y --no-install-recommends mysql-community-client");
    expect(mariadb).toContain("https://deb.mariadb.org/10.11/debian bookworm main");
    expect(mariadb).toContain("install -y --no-install-recommends 'mariadb-client=1:10.11.*'");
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
  const stock = (family: "debian-bookworm" | "debian-trixie"): PhpRuntimePolicy => ({
    artifactSource: "stock",
    processAuthority: "lando",
    baseFamily: { kind: "known", family, evidence: "stock" },
    reference: `php:8.6-apache-${family === "debian-trixie" ? "trixie" : "bookworm"}`,
    logMode: "apache-console",
  });

  test("keeps igbinary on PHP 8.6 bookworm and refuses it on trixie", () => {
    expect(installablePhpExtensions("8.6")).toContain("igbinary");
    expect(installablePhpExtensions("8.6", "bookworm")).toContain("igbinary");
    expect(installablePhpExtensions("8.6", "trixie")).not.toContain("igbinary");
    expect(installablePhpExtensions("8.5", "trixie")).toContain("igbinary");
    expect(
      resolvePhpExtensions({ extensions: ["igbinary"], version: "8.6", policy: stock("debian-bookworm") }),
    ).toEqual(["igbinary"]);
    expect(() =>
      resolvePhpExtensions({ extensions: ["igbinary"], version: "8.6", policy: stock("debian-trixie") }),
    ).toThrow(
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            path: ["extensions", 0],
            reason: "extensions.unsupported-version",
            message: 'The PHP extension "igbinary" is not available on PHP 8.6 with Debian trixie.',
            suggestion: expect.stringMatching(
              /^Remove "igbinary", or set type to a version that has it: php:8\.1, php:8\.2, php:8\.3, php:8\.4, php:8\.5\. .*GCC 14/,
            ),
          }),
        ],
      }),
    );
  });

  test.each(["uploadprogress", "yaml"] as const)(
    "keeps %s on PHP 8.6 bookworm and trixie",
    (name) => {
      expect(installablePhpExtensions("8.6")).toContain(name);
      expect(installablePhpExtensions("8.6", "bookworm")).toContain(name);
      expect(installablePhpExtensions("8.6", "trixie")).toContain(name);
      expect(
        resolvePhpExtensions({ extensions: [name], version: "8.6", policy: stock("debian-bookworm") }),
      ).toEqual([name]);
      expect(
        resolvePhpExtensions({ extensions: [name], version: "8.6", policy: stock("debian-trixie") }),
      ).toEqual([name]);
    },
  );
});
