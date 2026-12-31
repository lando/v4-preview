import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";
import {
  DEFAULT_PHP_VERSION,
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
} from "../src/services/default-images.ts";
import {
  PHP_COMMON_EXTENSIONS,
  php81ServiceType,
  php82ServiceType,
  php83ServiceType,
  php84ServiceType,
  php85ServiceType,
  php86ServiceType,
} from "../src/services/php.ts";
import { PHP_COMPOSER_PHAR } from "../src/services/php-composer-cache.ts";
import { phpExtensionListFile } from "../src/services/php-composer-extension-hint.ts";
import { PHP_COMPOSER, PHP_COMPOSER_RELEASES } from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI } from "../src/services/php-wp-cli.ts";
import { type BuiltServiceImage, buildServiceImage } from "./support/built-service-image.ts";
import { loadedPhpModules } from "./support/php-modules.ts";
import { runBuiltImage } from "./support/run-built-image.ts";

const socket = resolveLiveProviderSocket();

const PHP_DIAGNOSTIC_NOISE = /(?:Deprecated|Warning|Notice|Fatal error):/iu;

const PHP_SERVICE_TYPES: Readonly<Record<SupportedPhpVersion, ServiceType>> = {
  "8.1": php81ServiceType,
  "8.2": php82ServiceType,
  "8.3": php83ServiceType,
  "8.4": php84ServiceType,
  "8.5": php85ServiceType,
  "8.6": php86ServiceType,
};

const LATEST_PHP_VERSION: SupportedPhpVersion =
  SUPPORTED_PHP_VERSIONS[SUPPORTED_PHP_VERSIONS.length - 1] ?? DEFAULT_PHP_VERSION;
const TOOL_COMPAT_PHP_VERSIONS: readonly SupportedPhpVersion[] = [
  ...new Set([DEFAULT_PHP_VERSION, LATEST_PHP_VERSION]),
];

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
    if (socket === undefined || built === undefined) throw new Error("stock PHP image was not built");
    // When
    const composer = await runOffline(["composer", "--version"]);
    const unzip = await runOffline(["unzip", "-v"]);
    const loaded = await loadedPhpModules(socket.socketPath, built.ref);

    // Then
    expect(composer.exitCode, composer.stderr).toBe(0);
    expect(composer.stdout).toContain(`Composer version ${PHP_COMPOSER.version}`);
    expect(unzip.exitCode, unzip.stderr).toBe(0);
    expect(unzip.stdout).toContain("UnZip 6.00");
    for (const extension of PHP_COMMON_EXTENSIONS) expect(loaded.has(extension)).toBe(true);
  }, 60_000);

  test.each(Object.values(PHP_COMPOSER_RELEASES))(
    "Composer $version: a missing extension prints how to add it, and nothing else changes",
    async ({ url, sha256 }) => {
      if (socket === undefined || built === undefined) throw new Error("stock PHP image was not built");
      // `web/kit` 1.0 needs mongodb; `web/plain` needs nothing. No case reads a remote repository.
      const repositories = [
        { "packagist.org": false },
        {
          type: "package",
          package: [
            { name: "web/kit", version: "1.0.0", type: "metapackage", require: { "ext-mongodb": "*" } },
            { name: "web/plain", version: "1.0.0", type: "metapackage" },
          ],
        },
      ];
      const project = (fields: Record<string, unknown>) => JSON.stringify({ repositories, ...fields });
      const kit = { "web/kit": "1.0.0" };
      // Lando mounts this file into the running container; an image build has neither it nor a service name.
      const list = phpExtensionListFile("8.2");
      const buildStep = `rm ${list.target}; env -u LANDO_SERVICE_NAME -u LANDO_SERVICE_FROM `;
      const mountedOver = `rm ${list.target}; `;
      const futurePhp = {
        type: "package",
        package: { name: "web/future", version: "1.0.0", type: "metapackage", require: { php: ">=99" } },
      };
      const cases: Readonly<Record<string, readonly [json: string, args: string, prefix?: string]>> = {
        spellings: [
          project({
            require: { "ext-REDIS": "*", "ext-zend-opcache": "*", "ext-ast": "*", "ext-soap": "*" },
          }),
          "install",
        ],
        ownKey: [project({ require: { "ext-soap": "*", "ext-xhprof": "*" } }), "install"],
        package: [project({ require: kit }), "install"],
        requireAnyVersion: [project({}), "require web/kit"],
        requireOneVersion: [project({}), "require web/kit:1.0.0"],
        createProject: [
          "{}",
          `create-project web/kit made --add-repository --repository '${JSON.stringify(repositories[1])}'`,
        ],
        createProjectOtherPhp: [
          "{}",
          `create-project web/future made --add-repository --repository '${JSON.stringify(futurePhp)}'`,
        ],
        imageBuild: [
          project({ require: { "ext-ast": "*", "ext-redis": "*", "ext-soap": "*", "ext-xhprof": "*" } }),
          "install",
          buildStep,
        ],
        listMountedOver: [project({ require: { "ext-soap": "*" } }), "install", mountedOver],
        succeeds: [project({ require: { "web/plain": "*" } }), "update"],
        polyfilled: [project({ require: kit, provide: { "ext-mongodb": "*" } }), "update"],
        platformConfig: [
          project({ require: kit, config: { platform: { "ext-mongodb": "2.0.0" } } }),
          "update",
        ],
        ignored: [project({ require: kit }), "update --ignore-platform-req=ext-mongodb"],
        otherFailure: [project({ require: { "web/plain": "^9" } }), "update"],
        wrongVersion: [project({ require: { "ext-pdo": "^99" } }), "update"],
        unknownPackage: [project({}), "require web/absent"],
      };
      const names = Object.keys(cases);
      // Each case runs the bare phar and then the launcher on the same project.
      const script = [
        `set -e; curl -fsSL '${url}' -o ${PHP_COMPOSER_PHAR}; echo '${sha256}  ${PHP_COMPOSER_PHAR}' | sha256sum -c - >/dev/null`,
        'cd "$(mktemp -d)"',
        ...Object.values(cases).map(([json, args, prefix = ""]) =>
          [
            `for composer in ${PHP_COMPOSER_PHAR} /usr/local/bin/composer; do rm -rf ./*`,
            `echo '${json}' > composer.json`,
            `echo '${list.content}' > ${list.target}`,
            `code=0; ${prefix}$composer ${args} >/tmp/out 2>/tmp/err || code=$?`,
            `php -r 'echo json_encode(["code" => (int) $argv[1], "stdout" => file_get_contents("/tmp/out"), "stderr" => file_get_contents("/tmp/err")]), PHP_EOL;' $code`,
            "done",
          ].join("; "),
        ),
      ].join("\n");

      // When
      const result = await runBuiltImage(socket.socketPath, built.ref, [], {
        asRoot: true,
        script,
        env: { COMPOSER_ALLOW_SUPERUSER: "1", LANDO_SERVICE_NAME: "worker", LANDO_SERVICE_FROM: "web" },
      });

      // Then
      expect(result.exitCode, result.stderr).toBe(0);
      const Run = Schema.Struct({ code: Schema.Number, stdout: Schema.String, stderr: Schema.String });
      const runs = result.stdout
        .trim()
        .split("\n")
        .map((line) => Schema.decodeUnknownSync(Run)(JSON.parse(line)));
      expect(runs).toHaveLength(names.length * 2);
      const hints = Object.fromEntries(
        names.map((name, index) => {
          const [bare, launched] = runs.slice(index * 2, index * 2 + 2);
          if (bare === undefined || launched === undefined) throw new Error(`no output for ${name}`);
          expect({ name, code: launched.code, stdout: launched.stdout }).toEqual({
            name,
            code: bare.code,
            stdout: bare.stdout,
          });
          expect(launched.stderr.slice(0, bare.stderr.length), name).toBe(bare.stderr);
          return [
            name,
            [
              ...(launched.stderr
                .slice(bare.stderr.length)
                .match(
                  /^Lando: if Composer says|^ {2}lando .+$|^Add .+$|^If Lando does not know a name|https:\S+/gmu,
                ) ?? []),
            ],
          ];
        }),
      );
      const add = (name: string) => `  lando app:config:set 'services.web.extensions[+]' ${name}`;
      const buildStepGuide = expect.stringMatching(
        /php-customization\/#install-an-extension-lando-doesnt-list$/u,
      );
      const xhprofGuide = expect.stringMatching(/tooling\/xhprof-xhgui\/$/u);
      // Composer does not say which requirement a create-project missed, so this advice is conditional.
      const unnamed = ["Lando: if Composer says", add("<extension>"), "  lando start"];
      const mongodb = [add("mongodb"), "  lando start"];
      expect(hints).toEqual({
        spellings: [buildStepGuide, add("redis"), add("soap"), "  lando start"],
        ownKey: [
          xhprofGuide,
          add("soap"),
          "  lando app:config:set 'services.web.xhprof' true",
          "  lando start",
        ],
        package: mongodb,
        requireAnyVersion: mongodb,
        requireOneVersion: mongodb,
        createProject: unnamed,
        createProjectOtherPhp: unnamed,
        imageBuild: [
          xhprofGuide,
          "Add ast, redis, soap to this service's extensions: and set xhprof: true on this service in your Landofile, then run lando start.",
          "If Lando does not know a name",
          buildStepGuide,
        ],
        listMountedOver: [add("soap"), "  lando start", "If Lando does not know a name", buildStepGuide],
        succeeds: [],
        polyfilled: [],
        platformConfig: [],
        ignored: [],
        otherFailure: [],
        wrongVersion: [],
        unknownPackage: [],
      });
      expect(runs.filter(({ code }) => code === 0)).toHaveLength(8);
    },
    180_000,
  );

  test("installs the pinned WP-CLI for a WordPress service", async () => {
    // When
    const wp = await runOffline(["wp", "--allow-root", "--version"]);

    // Then
    expect(wp.exitCode, wp.stderr).toBe(0);
    expect(wp.stdout.trim()).toBe(`WP-CLI ${PHP_WP_CLI.version}`);
    expect(wp.stderr).toBe("");
    expect(wp.stdout).not.toMatch(PHP_DIAGNOSTIC_NOISE);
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

describe.skipIf(socket === undefined)(
  "WordPress WP-CLI and Composer on default and latest PHP — live provider",
  () => {
    test.each(TOOL_COMPAT_PHP_VERSIONS)(
      "php:%s runs pinned WP-CLI and Composer without PHP deprecation or warning noise",
      async (version) => {
        if (socket === undefined) return;
        const built = await buildServiceImage({
          socketPath: socket.socketPath,
          serviceType: PHP_SERVICE_TYPES[version],
          slug: `php-wp-cli-${version.replace(".", "")}`,
          service: { type: `php:${version}`, framework: "wordpress" },
          source: "php-prerequisites.integration.test",
        });
        try {
          const [wpVersion, wpInfo, composer] = await Promise.all([
            runBuiltImage(socket.socketPath, built.ref, ["wp", "--allow-root", "--version"], {
              offline: true,
            }),
            runBuiltImage(socket.socketPath, built.ref, ["wp", "--allow-root", "cli", "info"], {
              offline: true,
            }),
            runBuiltImage(socket.socketPath, built.ref, ["composer", "--version"], { offline: true }),
          ]);

          expect(wpVersion.exitCode, wpVersion.stderr).toBe(0);
          expect(wpVersion.stdout.trim()).toBe(`WP-CLI ${PHP_WP_CLI.version}`);
          expect(wpVersion.stderr).toBe("");
          expect(wpVersion.stdout).not.toMatch(PHP_DIAGNOSTIC_NOISE);

          expect(wpInfo.exitCode, wpInfo.stderr).toBe(0);
          expect(wpInfo.stdout).toContain(`WP-CLI version:\t${PHP_WP_CLI.version}`);
          expect(wpInfo.stdout).not.toMatch(PHP_DIAGNOSTIC_NOISE);
          expect(wpInfo.stderr).not.toMatch(PHP_DIAGNOSTIC_NOISE);

          expect(composer.exitCode, composer.stderr).toBe(0);
          expect(composer.stdout).toContain(`Composer version ${PHP_COMPOSER.version}`);
          expect(composer.stdout).not.toMatch(PHP_DIAGNOSTIC_NOISE);
          expect(composer.stderr).not.toMatch(PHP_DIAGNOSTIC_NOISE);
        } finally {
          expect(await built.remove()).toBe("removed");
        }
      },
      300_000,
    );
  },
);
