import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { PHP_VIA_MODES, SUPPORTED_PHP_VERSIONS } from "../src/services/default-images.ts";
import { phpDbClientBuildSteps } from "../src/services/php-db-client.ts";
import { phpExtensionsBuildStep } from "../src/services/php-extensions.ts";
import { phpPrerequisiteBuildSteps } from "../src/services/php-prerequisites.ts";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";

const BuildSteps = Schema.Struct({ buildSteps: Schema.Array(Schema.Struct({ command: Schema.Unknown })) });

/** What a command asks apt to install, over all of its installs. */
const aptPackages = (command: unknown): ReadonlyArray<string> =>
  [...String(command).matchAll(/apt-get [^&]*\binstall ([^&]*)/gu)].flatMap(([, packages = ""]) =>
    packages.split(" ").filter((word) => word !== "" && !word.startsWith("-")),
  );

describe("Lando's own PHP images", () => {
  test.each(SUPPORTED_PHP_VERSIONS.flatMap((version) => PHP_VIA_MODES.map((via) => [version, via] as const)))(
    "run and build on bookworm for PHP %s on %s",
    async (version, via) => {
      // Given / When: a service that uses every build step that differs between Debian suites.
      const web = ServiceName.make("web");
      const plan = await planApp({
        [web]: Schema.decodeUnknownSync(ServiceConfig)({ type: `php:${version}`, via, extensions: ["imap"] }),
        [ServiceName.make("db")]: { type: "mysql:8.4" },
      });
      // Then
      expect(plan.services[web]?.artifact).toEqual({ kind: "ref", ref: `php:${version}-${via}-bookworm` });
      const { buildSteps } = Schema.decodeUnknownSync(BuildSteps)(
        plan.services[web]?.extensions["@lando/core/service-features"],
      );
      const commands = buildSteps.map(({ command }) => String(command)).join("\n");
      expect(aptPackages(commands)).toEqual(
        expect.arrayContaining(["libfreetype6-dev", "libc-client2007e-dev", "libaio1", "libssl3"]),
      );
      expect(commands).toContain("https://repo.mysql.com/apt/debian bookworm mysql-8.4-lts");
      expect(commands).not.toMatch(/trixie|t64|libfreetype-dev|snapshot\.debian\.org/u);
    },
  );
});

describe("PHP build steps on trixie", () => {
  test("install the freetype package trixie ships, and key the build on it", () => {
    // Given / When
    const [step] = phpPrerequisiteBuildSteps("8.3", false, "trixie");
    // Then
    const packages = aptPackages(step?.command);
    expect(packages).toContain("libfreetype-dev");
    expect(packages).not.toContain("libfreetype6-dev");
    expect(step?.buildKeyInputs?.aptPackages).toEqual(packages);
  });

  test("key the build on the libc-client files that only imap installs", () => {
    // Given / When
    const keyed = (names: Parameters<typeof phpExtensionsBuildStep>[1]) =>
      JSON.stringify(phpExtensionsBuildStep("8.3", names, "trixie")?.buildKeyInputs);
    // Then
    expect(keyed(["imap"])).toContain("46bd59ac3b824f0e31d313d395b076b6072cb03747b9db377e2f4b452fc148be");
    expect(keyed(["soap"])).not.toContain("46bd59ac3b824f0e31d313d395b076b6072cb03747b9db377e2f4b452fc148be");
  });

  describe.skipIf(process.platform === "win32")("installing imap", () => {
    /** Runs the step with the image's tools replaced, and returns the apt-get calls it made. */
    const install = async (architecture: string, tools: Readonly<Record<string, string>>) => {
      const root = await mkdtemp(join(tmpdir(), "lando-php-imap-"));
      try {
        const scripts = {
          dpkg: `echo ${architecture}`,
          "apt-get": 'echo "$*" >> "$TRACE"',
          curl: "exit 0",
          sha256sum: "exit 0",
          "docker-php-source": "exit 0",
          "docker-php-ext-configure": "exit 0",
          "docker-php-ext-install": "exit 0",
          ...tools,
        };
        for (const [name, script] of Object.entries(scripts)) {
          await Bun.write(join(root, name), `#!/bin/sh\n${script}\n`);
          await chmod(join(root, name), 0o700);
        }
        const command = String(phpExtensionsBuildStep("8.3", ["imap"], "trixie")?.command)
          .replaceAll("/tmp/lando-imap", join(root, "imap"))
          .replaceAll("/var/lib/apt", join(root, "apt"));
        const child = Bun.spawn(["/bin/sh", "-c", command], {
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            TRACE: join(root, "trace"),
            TMPDIR: root,
          },
          stdout: "ignore",
          stderr: "pipe",
        });
        const [exit, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        const calls = (await Bun.file(join(root, "trace")).text()).trimEnd().split("\n");
        return {
          exit,
          output,
          installed: calls
            .filter((call) => call.includes(" install "))
            .flatMap((call) =>
              call.split(" ").filter((word) => word.startsWith("lib") || word.startsWith("/")),
            )
            .map((word) => word.replace(`${root}/`, "")),
        };
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    test.each(["amd64", "arm64"])("takes the pinned %s files and leaves the rest to apt", async (arch) => {
      // Given / When: curl accepts only files for this architecture.
      const { exit, output, installed } = await install(arch, {
        curl: `for url; do :; done; case "$url" in *_${arch}.deb) exit 0 ;; *) exit 22 ;; esac`,
      });
      // Then
      expect(exit, output).toBe(0);
      expect(installed).toEqual([
        "imap/mlock.deb",
        "imap/libc-client2007e.deb",
        "imap/libc-client2007e-dev.deb",
        "libkrb5-dev",
      ]);
    });

    test.each([
      { failure: "a download fails", architecture: "amd64", tools: { curl: "exit 22" } },
      { failure: "a file has the wrong checksum", architecture: "amd64", tools: { sha256sum: "exit 1" } },
      { failure: "no files are pinned for the architecture", architecture: "s390x", tools: {} },
    ])("installs nothing when $failure", async ({ architecture, tools }) => {
      // Given / When
      const { exit, output, installed } = await install(architecture, tools);
      // Then
      expect(exit).not.toBe(0);
      expect(installed).toEqual([]);
      expect(output).toContain("Lando could not install the Debian packages for these PHP extensions: imap.");
    });
  });

  test.each([
    ["mysql", "8.0", "https://repo.mysql.com/apt/debian bookworm mysql-8.0"],
    ["mysql", "8.4", "https://repo.mysql.com/apt/debian trixie mysql-8.4-lts"],
    ["mysql", "9.7", "https://repo.mysql.com/apt/debian trixie mysql-9.7-lts"],
    ["mariadb", "10.11", "https://deb.mariadb.org/10.11/debian bookworm main"],
    ["mariadb", "11.4", "https://deb.mariadb.org/11.4/debian bookworm main"],
    ["mariadb", "11.8", "https://deb.mariadb.org/11.8/debian trixie main"],
    ["postgres", "18", "https://apt.postgresql.org/pub/repos/apt trixie-pgdg main"],
  ] as const)("take the %s:%s client from a vendor suite that has it", (family, version, repository) => {
    // Given / When
    const [step] = phpDbClientBuildSteps([{ family, version }], "trixie");
    // Then
    expect(String(step?.command)).toContain(repository);
    expect(step?.buildKeyInputs).toMatchObject({ dbClient: { source: { repository } } });
  });

  test.each(["8.0", "8.4", "9.7"])("install trixie's library names for MySQL %s on arm64", (version) => {
    // Given / When: MySQL 8.0 has no trixie packages on amd64, but arm64 never uses that repository.
    const [step] = phpDbClientBuildSteps([{ family: "mysql", version }], "trixie");
    // Then
    const packages = aptPackages(step?.command);
    expect(packages).toEqual(expect.arrayContaining(["libaio1t64", "libssl3t64"]));
    expect(packages).not.toContain("libaio1");
    expect(packages).not.toContain("libssl3");
  });
});
