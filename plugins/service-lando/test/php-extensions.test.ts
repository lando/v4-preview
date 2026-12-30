import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKeyForService } from "@lando/engine/services/build-key";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { ServiceBuildAcquisition } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import type { SupportedPhpVersion } from "../src/services/default-images.ts";
import {
  PHP_COMMON_EXTENSIONS,
  PHP_EXTENSIONS_STEP_ID,
  SUPPORTED_PHP_VERSIONS,
} from "../src/services/php.ts";
import {
  PHP_EXTENSION_RECIPES,
  installablePhpExtensions,
  isPhpExtensionName,
} from "../src/services/php-extension-catalog.ts";
import pins from "../src/services/php-extension-pins.json" with { type: "json" };
import { phpExtensionsBuildStep, resolvePhpExtensions } from "../src/services/php-extensions.ts";
import { resolvePhpRuntimePolicy } from "../src/services/php-runtime-policy.ts";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";

const web = ServiceName.make("web");
const worker = ServiceName.make("worker");

const phpConfig = (input: Readonly<Record<string, unknown>>) =>
  Schema.decodeUnknownSync(ServiceConfig)({ type: "php:8.3", home: false, ...input });

const planWeb = async (input: Readonly<Record<string, unknown>>): Promise<ServicePlan> => {
  const service = (await planApp({ [web]: phpConfig(input) })).services[web];
  if (service === undefined) throw new Error("planned PHP service missing");
  return service;
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.Array(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      command: Schema.Unknown,
      user: Schema.optionalKey(Schema.String),
      acquisitions: Schema.optionalKey(Schema.Array(ServiceBuildAcquisition)),
    }),
  ),
});

const buildSteps = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps;

const extensionsStep = (plan: ServicePlan) =>
  buildSteps(plan).find(({ id }) => id === PHP_EXTENSIONS_STEP_ID);

const extensionsCommand = async (input: Readonly<Record<string, unknown>>): Promise<string> =>
  String(extensionsStep(await planWeb(input))?.command);

const buildKey = async (input: Readonly<Record<string, unknown>>): Promise<string> =>
  Effect.runPromise(buildKeyForService(TestRuntimeProvider, await planWeb(input)));

const refusal = async (input: Readonly<Record<string, unknown>>) => {
  const error: unknown = await planWeb(input).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return error.issues.map(
    (issue: { path: ReadonlyArray<unknown>; reason?: unknown; message: unknown; suggestion?: unknown }) => ({
      path: issue.path.slice(2),
      reason: issue.reason,
      message: issue.message,
      suggestion: String(issue.suggestion),
    }),
  );
};

/** Where each text first appears, so a test can assert one comes before another. */
const positions = (command: string, ...texts: ReadonlyArray<string>) =>
  texts.map((text) => {
    const index = command.indexOf(text);
    if (index === -1) throw new Error(`${text} is not in ${command}`);
    return index;
  });
const ascending = (values: ReadonlyArray<number>) => [...values].sort((left, right) => left - right);

describe("PHP extensions", () => {
  test.each(["apache", "fpm", "cli"])("install core and PECL extensions in one step on %s", async (via) => {
    // Given / When
    const step = extensionsStep(await planWeb({ via, extensions: ["soap", "redis", "imagick"] }));
    // Then
    const command = String(step?.command);
    expect(step?.user).toBe("root");
    expect(command).toContain('docker-php-ext-install -j"$(nproc)" soap');
    expect(command).toContain("docker-php-ext-enable redis");
    expect(command).toContain("docker-php-ext-enable imagick");
    expect(command.match(/apt-get [^&]*install/gu)).toHaveLength(1);
    expect(step?.acquisitions?.map((file) => file.kind === "file" && file.url)).toEqual([
      expect.stringContaining("https://pecl.php.net/get/imagick-"),
      expect.stringContaining("https://pecl.php.net/get/redis-"),
    ]);
  });

  test("run before every step that can rely on them", async () => {
    // Given / When
    const ids = buildSteps(
      await planWeb({
        extensions: ["soap"],
        xdebug: true,
        composer: { packages: { "phpstan/phpstan": "^1.11" } },
        build: { artifact: ["php -m"] },
      }),
    ).map(({ id }) => id);
    // Then
    const step = ids.indexOf(PHP_EXTENSIONS_STEP_ID);
    expect(step).toBeGreaterThan(ids.indexOf("service-lando.php:composer"));
    expect(step).toBeLessThan(ids.indexOf("service-lando.php:xdebug"));
    expect(step).toBeLessThan(ids.indexOf("service-lando.php:composer-packages"));
    // The authored step is the last one.
    expect(step).toBeLessThan(ids.length - 1);
    expect(ids.at(-1)).not.toStartWith("service-lando.php:");
  });

  test("reuse the image for the same set in another order or with repeats, and not for another set", async () => {
    // Given / When
    const key = await buildKey({ extensions: ["soap", "redis"] });
    // Then
    expect(await buildKey({ extensions: ["redis", "soap", "redis"] })).toBe(key);
    expect(await buildKey({ extensions: ["redis", "soap", "bcmath"] })).toBe(key);
    expect(await buildKey({ extensions: ["redis"] })).not.toBe(key);
  });

  test.each([{}, { extensions: [] }, { extensions: ["curl", "bcmath", "opcache"] }])(
    "add no step for %j",
    async (input) => {
      expect(extensionsStep(await planWeb(input))).toBeUndefined();
    },
  );

  test.each([...SUPPORTED_PHP_VERSIONS])(
    "count Lando's common extensions as loaded on PHP %s",
    async (version) => {
      const plan = await planWeb({ type: `php:${version}`, extensions: [...PHP_COMMON_EXTENSIONS] });
      expect(extensionsStep(plan)).toBeUndefined();
    },
  );

  test("build against the serializers chosen beside them and load after them", async () => {
    // Given / When
    const both = await extensionsCommand({ extensions: ["memcached", "redis", "igbinary", "msgpack"] });
    const alone = await extensionsCommand({ extensions: ["memcached", "redis"] });
    // Then
    const built = positions(both, "/tmp/igbinary-", "/tmp/msgpack-", "--enable-memcached-igbinary");
    expect(built).toEqual(ascending(built));
    expect(both).toContain("--enable-memcached-msgpack");
    expect(both).toContain("--enable-redis-igbinary --enable-redis-msgpack");
    // PHP reads its ini files by name, and "memcached" would sort before "msgpack".
    expect(both).toContain("--ini-name docker-php-ext-zz-memcached.ini memcached");
    expect(alone).not.toContain("igbinary");
    expect(alone).not.toContain("--ini-name");
  });

  test("install what an extension needs to load", async () => {
    // Given / When
    const command = await extensionsCommand({ extensions: ["event"] });
    // Then
    const built = positions(command, "docker-php-ext-install", "docker-php-ext-enable");
    expect(built).toEqual(ascending(built));
    expect(command).toContain('docker-php-ext-install -j"$(nproc)" sockets');
    expect(command).toContain("--ini-name docker-php-ext-zz-event.ini event");
  });

  test("take an extension from PHP's source or from PECL, depending on the version", async () => {
    expect(await extensionsCommand({ type: "php:8.3", extensions: ["imap"] })).toContain(
      'docker-php-ext-install -j"$(nproc)" imap',
    );
    const pecl = extensionsStep(await planWeb({ type: "php:8.4", extensions: ["imap"] }));
    expect(pecl?.acquisitions).toHaveLength(1);
    expect(String(pecl?.command)).not.toContain("docker-php-ext-install");
  });

  test.skipIf(process.platform === "win32")(
    "name the extension in the last line of a failed build",
    async () => {
      // Given: the planned command, with the image's build tools replaced and one extension failing.
      const command = await extensionsCommand({ extensions: ["soap", "sockets"] });
      const bin = await mkdtemp(join(tmpdir(), "lando-php-extensions-"));
      const tools = {
        "apt-get": "exit 0",
        rm: "exit 0",
        "docker-php-source": "exit 0",
        "docker-php-ext-install": 'case "$*" in *sockets*) exit 3 ;; esac',
      };
      for (const [name, script] of Object.entries(tools)) {
        await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      }
      // When
      const result = Bun.spawnSync(["sh", "-c", command], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        stderr: "pipe",
      });
      await rm(bin, { recursive: true });
      // Then
      expect(result.exitCode).toBe(3);
      expect(result.stderr.toString().trimEnd().split("\n").at(-1)).toBe(
        "Lando could not build the PHP extension sockets for PHP 8.3. The output above shows why.",
      );
    },
  );

  test("give a service that copies the PHP service the same extensions", async () => {
    // Given / When
    const plan = await planApp({
      [web]: phpConfig({ extensions: ["soap"] }),
      [worker]: Schema.decodeUnknownSync(ServiceConfig)({ from: "web", command: "php worker.php" }),
    });
    const [original, copy] = [plan.services[web], plan.services[worker]];
    if (original === undefined || copy === undefined) throw new Error("planned service missing");
    // Then
    expect(extensionsStep(copy)?.command).toBe(extensionsStep(original)?.command);
  });

  test("the PHP 8.6 yaml pin notes that GitHub archives are not checksum-stable", () => {
    const pin = pins.extensions.yaml?.find((release) => release.php.includes("8.6"));
    expect(pin?.comment).toContain("GitHub generated archives are not checksum-stable");
    expect(pin?.comment).toContain("a7a3b868");
  });

  test("compile yaml on PHP 8.6 from the GitHub commit that replaces zval_dtor", async () => {
    const step = extensionsStep(await planWeb({ type: "php:8.6", extensions: ["yaml"] }));
    const acquisition = step?.acquisitions?.[0];
    expect(acquisition?.kind === "file" && acquisition.url).toBe(
      "https://github.com/php/pecl-file_formats-yaml/archive/a7a3b8680b8fbf0895fd63371a0ffc1305b1a5b8.tar.gz",
    );
    expect(acquisition?.kind === "file" && acquisition.sha256).toBe(
      "1c7ebc548f8de820a86893f13b8d7890756f6e4a552234e545362237e3bbead8",
    );
    expect(String(step?.command)).toContain(
      "mkdir -p /tmp/yaml-2.3.0 && tar -xzf /tmp/lando-yaml-2.3.0.tgz -C /tmp/yaml-2.3.0 --strip-components=1",
    );
  });

  const peclYamlPin = {
    name: "yaml",
    source: "pecl",
    version: "2.3.0",
    sha256: "bc8404807a3a4dc896b310af21a7f8063aa238424ff77f27eb6ffa88b5874b8a",
  } as const;

  test.each(["8.1", "8.2", "8.3", "8.4", "8.5"] as const)(
    "keep the PECL yaml tarball, unpack, and build-key pin on PHP %s",
    async (version) => {
      const step = extensionsStep(await planWeb({ type: `php:${version}`, extensions: ["yaml"] }));
      const acquisition = step?.acquisitions?.[0];
      expect(acquisition?.kind === "file" && acquisition.url).toBe("https://pecl.php.net/get/yaml-2.3.0.tgz");
      expect(acquisition?.kind === "file" && acquisition.sha256).toBe(peclYamlPin.sha256);
      expect(String(step?.command)).toContain("tar -xzf /tmp/lando-yaml-2.3.0.tgz -C /tmp");
      expect(String(step?.command)).not.toContain("--strip-components");
      expect(phpExtensionsBuildStep(version, ["yaml"])?.buildKeyInputs).toEqual({
        extensions: { phpVersion: version, installed: [peclYamlPin] },
      });
    },
  );

  test("PHP 8.1 through 8.5 yaml build keys share the PECL pin and differ only by phpVersion", () => {
    const keys = (["8.1", "8.2", "8.3", "8.4", "8.5"] as const).map((version) =>
      JSON.stringify(phpExtensionsBuildStep(version, ["yaml"])?.buildKeyInputs),
    );
    expect(keys.every((text) => text.includes(peclYamlPin.sha256))).toBe(true);
    expect(keys.every((text) => text.includes(`"phpVersion":`))).toBe(true);
    expect(new Set(keys).size).toBe(5);
  });

  test("PHP 8.6 yaml build key uses the GitHub archive, not the PECL tarball", () => {
    expect(phpExtensionsBuildStep("8.6", ["yaml"])?.buildKeyInputs).toEqual({
      extensions: {
        phpVersion: "8.6",
        installed: [
          {
            name: "yaml",
            source: "pecl",
            version: "2.3.0",
            sha256: "1c7ebc548f8de820a86893f13b8d7890756f6e4a552234e545362237e3bbead8",
          },
        ],
      },
    });
    expect(phpExtensionsBuildStep("8.6", ["yaml"])?.buildKeyInputs).not.toEqual(
      phpExtensionsBuildStep("8.5", ["yaml"])?.buildKeyInputs,
    );
  });

  test("two PHP 8.3 yaml plans hash to the same build key", async () => {
    expect(await buildKey({ type: "php:8.3", extensions: ["yaml"] })).toBe(
      await buildKey({ type: "php:8.3", extensions: ["yaml", "yaml"] }),
    );
  });

  test.each([...SUPPORTED_PHP_VERSIONS])("plan every extension PHP %s supports", async (version) => {
    // Given
    const extensions = installablePhpExtensions(version);
    // When: decoding the step proves every pin is a valid acquisition.
    const step = extensionsStep(await planWeb({ type: `php:${version}`, extensions }));
    // Then
    const targets = step?.acquisitions?.map((file) => file.kind === "file" && file.path) ?? [];
    expect(targets.length).toBeGreaterThan(0);
    expect(new Set(targets).size).toBe(targets.length);
  });
});

describe("PHP extension mistakes", () => {
  test("are all reported, each at its own entry", async () => {
    // Given / When
    const issues = await refusal({ extensions: ["soap", "reddis", "ext-redis", "xdebug", "nope", "SOAP"] });
    // Then
    expect(issues.map(({ path, reason }: { path: unknown; reason: unknown }) => ({ path, reason }))).toEqual([
      { path: ["extensions", 1], reason: "extensions.unknown" },
      { path: ["extensions", 2], reason: "extensions.unknown" },
      { path: ["extensions", 3], reason: "extensions.managed" },
      { path: ["extensions", 4], reason: "extensions.unknown" },
      { path: ["extensions", 5], reason: "extensions.unknown" },
    ]);
    const [typo, prefixed, xdebug, unrelated, upperCase] = issues;
    expect(typo?.message).toContain('"reddis"');
    expect(typo?.suggestion).toStartWith('Did you mean "redis"?');
    expect(prefixed?.suggestion).toBe('Write "redis".');
    expect(xdebug?.suggestion).toContain("xdebug: true");
    expect(unrelated?.suggestion).toContain("imagick, ");
    expect(unrelated?.suggestion).toContain("build.artifact");
    expect(upperCase?.suggestion).toBe('Write "soap".');
  });

  test("refuse uploadprogress on PHP 8.6 because INI_BOOL is gone", async () => {
    expect(installablePhpExtensions("8.6")).not.toContain("uploadprogress");
    const issues = await refusal({ type: "php:8.6", extensions: ["uploadprogress"] });
    expect(issues).toEqual([
      {
        path: ["extensions", 0],
        reason: "extensions.unsupported-version",
        message:
          'The PHP extension "uploadprogress" cannot be used on PHP 8.6. PECL 2.0.2 calls INI_BOOL, which PHP 8.6 removed, and there is no fixed release.',
        suggestion: 'Remove "uploadprogress", or set type to php:8.5.',
      },
    ]);
  });

  test.each(["8.1", "8.2", "8.3", "8.4", "8.5"] as const)(
    "still plan uploadprogress on PHP %s",
    async (version) => {
      const step = extensionsStep(await planWeb({ type: `php:${version}`, extensions: ["uploadprogress"] }));
      expect(step?.acquisitions?.map((file) => file.kind === "file" && file.url)).toEqual([
        "https://pecl.php.net/get/uploadprogress-2.0.2.tgz",
      ]);
    },
  );

  test("name the PHP versions that have an extension this one lacks", () => {
    // Given: today's first pinned extension with a version missing, whichever that is. Should pins ever
    // cover every version, one Lando does not offer stands in for the version that lacks it.
    const [gap = { name: "soap", version: "9.9" as SupportedPhpVersion, others: SUPPORTED_PHP_VERSIONS }] =
      Object.entries(pins.extensions).flatMap(([name, releases]) => {
        const pinned = new Set(releases.flatMap(({ php }) => php));
        const version = SUPPORTED_PHP_VERSIONS.find((php) => !pinned.has(php));
        const inPhpSource = isPhpExtensionName(name) && PHP_EXTENSION_RECIPES[name].core !== undefined;
        const others = SUPPORTED_PHP_VERSIONS.filter((php) => pinned.has(php));
        return version === undefined || inPhpSource ? [] : [{ name, version, others }];
      });
    const policy = resolvePhpRuntimePolicy(phpConfig({}), gap.version, "apache");
    // When
    const resolve = () => resolvePhpExtensions({ extensions: [gap.name], version: gap.version, policy });
    // Then
    expect(resolve).toThrow(
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            path: ["extensions", 0],
            reason: "extensions.unsupported-version",
            message: `The PHP extension "${gap.name}" is not available on PHP ${gap.version}.`,
            suggestion: `Remove "${gap.name}", or set type to a version that has it: ${gap.others.map((php) => `php:${php}`).join(", ")}.`,
          }),
        ],
      }),
    );
  });

  test.each(["example/php:custom", "php:8.3-fpm-alpine", "php:8.2-apache-bookworm"])(
    "include a service that brings its own PHP image %s",
    async (image) => {
      // Given / When
      const issues = await refusal({ image, extensions: ["soap"] });
      // Then
      expect(issues).toHaveLength(1);
      expect(issues[0]?.path).toEqual(["extensions"]);
      expect(issues[0]?.reason).toBe("extensions.author-owned-runtime");
      expect(issues[0]?.message).toContain("sets its own image");
    },
  );

  test("do not include an empty list on a custom image", async () => {
    expect(extensionsStep(await planWeb({ image: "example/php:custom", extensions: [] }))).toBeUndefined();
  });
});
