import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKeyForService } from "@lando/engine/services/build-key";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { ServiceBuildAcquisition, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import {
  PHP_BASELINE_STEP_ID,
  PHP_COMMON_EXTENSIONS,
  PHP_COMPOSER,
  PHP_FEATURE_ID,
  php82ServiceType,
  php84ServiceType,
  php85ServiceType,
  php86ServiceType,
  phpServiceFeature,
} from "../src/services/php.ts";
import {
  PHP_COMPOSER_RELEASES,
  PHP_PREREQUISITES_STEP_ID,
  phpPrerequisiteBuildSteps,
  phpPrerequisitesCommand,
} from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI } from "../src/services/php-wp-cli.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { inlineFileFrom, inlineMountFrom } from "./support/error-pages.ts";

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        acquisitions: Schema.optionalKey(Schema.Array(ServiceBuildAcquisition)),
      }),
    ),
  ),
});

const composePhpPlan = (
  overrides: Record<string, unknown> = {},
  serviceType: ServiceType = php82ServiceType,
): Promise<ServicePlan> => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-prerequisites",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/php-prerequisites",
    appName: "php-prerequisites",
    serviceName: "web",
    metadata: {
      resolvedAt: "2026-07-23T00:00:00Z",
      source: "/srv/apps/php-prerequisites/.lando.yml",
      runtime: 4,
    },
    featureOverrides: new Map([[PHP_FEATURE_ID, phpServiceFeature]]),
  });
};

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const composerIdentity = (release: { readonly version: string; readonly sha256: string }) => ({
  version: release.version,
  sha256: release.sha256,
});

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message =
        error instanceof ServiceTypeError
          ? [error.message, ...(error.issues ?? []).map((issue) => issue.suggestion ?? "")].join(" ")
          : error instanceof Error
            ? error.message
            : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("stock PHP prerequisite plan", () => {
  test.each(["mysqli", "pcntl"])("builds %s when using a stock PHP image", async (extension) => {
    // Given / When: compose the stock service without extra extensions.
    const plan = await composePhpPlan();
    const prerequisites = buildStepsFor(plan).find((step) => step.id === PHP_PREREQUISITES_STEP_ID);

    // Then: the extension is installed and participates in the build cache key.
    expect(prerequisites?.command).toContain(`docker-php-ext-install -j"$(nproc)" ${extension} `);
    expect(prerequisites?.buildKeyInputs?.extensions).toContain(extension);
  });

  test("builds mbstring only for the PHP version whose official image lacks it", async () => {
    // Given / When
    const prerequisites = async (serviceType: ServiceType) =>
      buildStepsFor(await composePhpPlan({}, serviceType)).find(({ id }) => id === PHP_PREREQUISITES_STEP_ID);
    const php85 = await prerequisites(php85ServiceType);
    const php86 = await prerequisites(php86ServiceType);
    // Then
    expect(php86?.command).toContain('docker-php-ext-install -j"$(nproc)" mbstring ');
    expect(php86?.command).toMatch(/apt-get [^&]*install [^&]*\blibonig-dev\b/);
    expect(php86?.buildKeyInputs?.aptPackages).toContain("libonig-dev");
    expect(php85?.command).not.toMatch(/mbstring|libonig/);
    expect(php85?.buildKeyInputs?.aptPackages).not.toContain("libonig-dev");
  });

  test("installs verified WP-CLI and permits root when framework is wordpress", async () => {
    // Given / When: use stock PHP with the WordPress framework.
    const plan = await composePhpPlan({ framework: "wordpress" });
    const wpCli = buildStepsFor(plan).find((step) => step.id === "service-lando.php:wp-cli");

    // Then: the executable is verified before installation and keyed by release.
    expect(wpCli?.user).toBe("root");
    expect(wpCli?.buildKeyInputs).toEqual({
      wpCli: { version: PHP_WP_CLI.version, sha256: PHP_WP_CLI.sha256 },
    });
    expect(wpCli?.acquisitions).toMatchObject([
      {
        kind: "file",
        url: PHP_WP_CLI.url,
        sha256: PHP_WP_CLI.sha256,
        path: "/usr/local/bin/wp",
        executable: true,
      },
    ]);
    expect(plan.environment.WP_CLI_ALLOW_ROOT).toBe("1");
    expect(plan.environment.PAGER).toBe("cat");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app");
  });

  test("leaves WordPress PHP settings to the stock baseline instead of a framework ini", async () => {
    // Given / When: compose stock PHP with the WordPress framework.
    const steps = buildStepsFor(await composePhpPlan({ framework: "wordpress" }, php84ServiceType));
    const wpCli = steps.find((step) => step.id === "service-lando.php:wp-cli");

    // Then: the WP-CLI step writes no ini drop-in; the framework-neutral baseline still applies.
    expect(JSON.stringify(wpCli?.command)).not.toContain("conf.d");
    expect(steps.some((step) => step.id === PHP_BASELINE_STEP_ID)).toBe(true);
  });

  for (const overrides of [
    {},
    { framework: "none" },
    { framework: "wordpress", image: "custom/php:8.2" },
    { framework: "wordpress", build: { context: "." } },
  ]) {
    test(`omits WP-CLI provisioning when config is ${JSON.stringify(overrides)}`, async () => {
      // Given / When: PHP without stock WordPress provisioning.
      const plan = await composePhpPlan(overrides);

      // Then: neither the binary install nor root opt-in is supplied.
      expect(buildStepsFor(plan).some((step) => step.id === "service-lando.php:wp-cli")).toBe(false);
      expect(plan.environment.WP_CLI_ALLOW_ROOT).toBeUndefined();
    });
  }

  test("tells WP-CLI that stock Apache has mod_rewrite without changing the image", async () => {
    const plan = await composePhpPlan({ framework: "wordpress" });
    const configPath = plan.environment.WP_CLI_CONFIG_PATH;

    expect(configPath).toStartWith("/");
    expect(Bun.YAML.parse(inlineFileFrom(plan, String(configPath)))).toEqual({
      apache_modules: ["mod_rewrite"],
    });

    const { WP_CLI_CONFIG_PATH: _, ...environment } = plan.environment;
    const without = {
      ...plan,
      environment,
      mounts: plan.mounts.filter((mount) => mount.target !== configPath),
    };
    const [withKey, withoutKey] = await Promise.all(
      [plan, without].map((service) => Effect.runPromise(buildKeyForService(TestRuntimeProvider, service))),
    );
    expect(withKey).toBe(withoutKey);
  });

  for (const overrides of [
    {},
    { framework: "none" },
    { framework: "wordpress", via: "fpm" },
    { framework: "wordpress", via: "cli" },
    { framework: "wordpress", image: "custom/php:8.2" },
    { framework: "wordpress", build: { context: "." } },
  ]) {
    test(`supplies no WP-CLI Apache config when config is ${JSON.stringify(overrides)}`, async () => {
      const plan = await composePhpPlan(overrides);

      expect(plan.environment.WP_CLI_CONFIG_PATH).toBeUndefined();
      expect(plan.mounts.some(({ target }) => String(target).includes("wp-cli"))).toBe(false);
    });
  }

  test("keeps an authored PAGER", async () => {
    const plan = await composePhpPlan({ framework: "wordpress", environment: { PAGER: "less -R" } });

    expect(plan.environment.PAGER).toBe("less -R");
  });

  test("keeps an authored WP_CLI_CONFIG_PATH", async () => {
    const plan = await composePhpPlan({
      framework: "wordpress",
      environment: { WP_CLI_CONFIG_PATH: "/app/.wp-cli/config.yml" },
    });

    expect(plan.environment.WP_CLI_CONFIG_PATH).toBe("/app/.wp-cli/config.yml");
    expect(plan.mounts.some(({ target }) => String(target).includes("wp-cli"))).toBe(false);
  });

  test("points WP-CLI at no file when an authored mount covers the generated one", async () => {
    const generated = String(
      (await composePhpPlan({ framework: "wordpress" })).environment.WP_CLI_CONFIG_PATH,
    );
    const plan = await composePhpPlan({
      framework: "wordpress",
      mounts: [{ type: "bind", source: "./wp-cli", target: generated.slice(0, generated.lastIndexOf("/")) }],
    });

    expect(inlineMountFrom(plan, generated)).toBeUndefined();
    expect(plan.environment.WP_CLI_CONFIG_PATH).toBeUndefined();
  });

  test("carries exact executable and build-key identities", async () => {
    const plan = await composePhpPlan();
    const steps = buildStepsFor(plan);
    const rawSteps =
      (plan.extensions["@lando/core/service-features"] as { buildSteps?: ReadonlyArray<object> } | undefined)
        ?.buildSteps ?? [];
    const rawPrereq = rawSteps.find((step) => (step as { id?: string }).id === PHP_PREREQUISITES_STEP_ID);
    const rawComposer = rawSteps.find(
      (step) => (step as { id?: string }).id === "service-lando.php:composer",
    );

    expect(steps.map(({ id }) => id)).toEqual([
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:composer",
      "service-lando.php:apache-default-site",
    ]);
    expect(steps[1]?.user).toBe("root");
    expect("privileged" in (rawPrereq ?? {})).toBe(false);
    expect(steps[2]?.buildKeyInputs).toEqual({ composer: composerIdentity(PHP_COMPOSER) });
    expect(steps[2]?.acquisitions).toMatchObject([
      {
        kind: "file",
        url: PHP_COMPOSER.url,
        sha256: PHP_COMPOSER.sha256,
        path: "/usr/local/lib/lando/composer/composer.phar",
        executable: true,
      },
    ]);
    expect(steps[2]?.user).toBe("root");
    expect("privileged" in (rawComposer ?? {})).toBe(false);
  });

  test("treats a custom image as the prerequisite opt-out", async () => {
    const plan = await composePhpPlan({ image: "registry.example.com/php:8.2-custom" });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/php:8.2-custom" });
    expect(buildStepsFor(plan).map(({ id }) => id)).toEqual([]);
  });

  test("omits the Composer build step when composer is false", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: false }));

    expect(steps.map(({ id }) => id)).toEqual([
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:apache-default-site",
    ]);
  });

  test("installs an exact Composer release into build-key identity", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: "2.7.7" }));
    const composerStep = steps.find((step) => step.id === "service-lando.php:composer");
    const release = PHP_COMPOSER_RELEASES["2.7.7"];

    expect(composerStep?.buildKeyInputs).toEqual({ composer: composerIdentity(release) });
    expect(composerStep?.acquisitions).toMatchObject([{ url: release.url, sha256: release.sha256 }]);
  });

  test("maps composer major 2 to the pinned bundled release", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: "2" }));
    const composerStep = steps.find((step) => step.id === "service-lando.php:composer");

    expect(composerStep?.buildKeyInputs).toEqual({ composer: composerIdentity(PHP_COMPOSER) });
  });

  test("rejects an unknown Composer version with remediation", async () => {
    const planned = composePhpPlan({ composer: "nope" });
    await expectRejectsToThrow(planned, /Unsupported Composer version "nope"/);
    await expectRejectsToThrow(planned, /composer: "2"/);
    await expectRejectsToThrow(planned, /composer: false/);
  });

  test("rejects an unknown Composer version when a custom image skips install", async () => {
    const planned = composePhpPlan({ image: "registry.example.com/php:8.2-custom", composer: "nope" });
    await expectRejectsToThrow(planned, /Unsupported Composer version "nope"/);
    await expectRejectsToThrow(planned, /composer: "2"/);
    await expectRejectsToThrow(planned, /composer: false/);
  });
});

describe("PHP Composer compatibility", () => {
  test("rejects composer 2.7.7 when planning php:8.5", async () => {
    await expectRejectsToThrow(
      composePhpPlan({ composer: "2.7.7" }, php85ServiceType),
      /cannot run on PHP 8\.5/,
    );
    await expectRejectsToThrow(composePhpPlan({ composer: "2.7.7" }, php85ServiceType), /composer: "2"/);
    await expectRejectsToThrow(composePhpPlan({ composer: "2.7.7" }, php85ServiceType), /2\.10\.2/);
  });

  test("plans composer major 2 when php is 8.5", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: "2" }, php85ServiceType));
    const composerStep = steps.find((step) => step.id === "service-lando.php:composer");

    expect(composerStep?.buildKeyInputs).toEqual({ composer: composerIdentity(PHP_COMPOSER) });
  });

  test("keeps authored composer 2.10.2 pin when php is 8.5", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: "2.10.2" }, php85ServiceType));
    const composerStep = steps.find((step) => step.id === "service-lando.php:composer");

    expect(composerStep?.buildKeyInputs?.composer).toMatchObject({ version: "2.10.2" });
  });

  test("omits composer build step when php:8.5 sets composer false", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: false }, php85ServiceType));

    expect(steps.map(({ id }) => id)).toEqual([
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:apache-default-site",
    ]);
  });

  test("plans composer 2.7.7 when php is 8.4", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: "2.7.7" }, php84ServiceType));
    const composerStep = steps.find((step) => step.id === "service-lando.php:composer");

    expect(composerStep?.buildKeyInputs).toEqual({
      composer: composerIdentity(PHP_COMPOSER_RELEASES["2.7.7"]),
    });
  });
});

describe("PHP prerequisites build key", () => {
  test("installs Debian packages by name and keys the build on them and the extensions", () => {
    const [step] = phpPrerequisiteBuildSteps("8.2", false);
    const packages = (/apt-get [^&]*\binstall ([^&]*)/.exec(String(step?.command))?.[1] ?? "")
      .trim()
      .split(" ")
      .filter((argument) => !argument.startsWith("-"));

    expect(packages).toContain("unzip");
    // Debian deletes superseded versions, so an exact one would fail the next cold build.
    expect(packages.filter((name) => name.includes("="))).toEqual([]);
    expect(step?.buildKeyInputs).toEqual({ aptPackages: packages, extensions: PHP_COMMON_EXTENSIONS });
  });
});

describe("PHP build downloads and the build key", () => {
  test("moving every pinned download to a mirror URL leaves the service build key unchanged", async () => {
    // Given a stock WordPress service with Composer, WP-CLI, and Xdebug downloads,
    const plan = await composePhpPlan({ framework: "wordpress", xdebug: true }, php84ServiceType);
    const urls = buildStepsFor(plan).flatMap((step) =>
      (step.acquisitions ?? []).flatMap((acquisition) =>
        acquisition.kind === "file" ? [acquisition.url] : [],
      ),
    );
    const features = plan.extensions["@lando/core/service-features"] as {
      readonly buildSteps: ReadonlyArray<unknown>;
    };
    const mirrored: ServicePlan = makeServicePlanFixture({
      ...plan,
      extensions: {
        ...plan.extensions,
        "@lando/core/service-features": {
          ...features,
          buildSteps: features.buildSteps.map((step) =>
            JSON.parse(
              urls.reduce(
                (text, url) => text.replaceAll(url, `https://mirror.test/${encodeURIComponent(url)}`),
                JSON.stringify(step),
              ),
            ),
          ),
        },
      },
    });

    // When both plans are keyed,
    const [original, moved] = await Promise.all(
      [plan, mirrored].map((service) => Effect.runPromise(buildKeyForService(TestRuntimeProvider, service))),
    );

    // Then only the URLs changed, and the key did not.
    expect(urls).toHaveLength(3);
    expect(moved).toBe(original);
  });
});

describe("PHP extension builds", () => {
  /** Runs the step in the image's shell with stub tools; each `docker-php-ext-install` runs `build`. */
  const runStep = async (build: string, query = "printf '%s\\n' unzip=1 apt=2") => {
    const root = await mkdtemp(join(tmpdir(), "lando-php-extensions-"));
    const trace = join(root, "trace");
    try {
      const install = `ext="$2"; echo "start $ext" >> "$TRACE"; ${build}; echo "end $ext" >> "$TRACE"`;
      const scripts = {
        "apt-get": "exit 0",
        "dpkg-query": query,
        nproc: "echo 2",
        "docker-php-source": 'echo "source $1" >> "$TRACE"',
        "docker-php-ext-configure": 'echo "configure $*" >> "$TRACE"',
        "docker-php-ext-install": install,
      };
      for (const [name, script] of Object.entries(scripts)) {
        await Bun.write(join(root, name), `#!/bin/sh\n${script}\n`);
        await chmod(join(root, name), 0o700);
      }
      const command = phpPrerequisitesCommand("8.6")
        .replaceAll("/usr/local/share/lando", join(root, "share"))
        .replaceAll("/usr/src/php", join(root, "src"))
        .replaceAll("/var/lib/apt", join(root, "apt"));
      const child = Bun.spawn(["/bin/sh", "-c", command], {
        env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TRACE: trace, TMPDIR: root },
        stdout: "ignore",
        stderr: "pipe",
      });
      const [exit, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      const manifest = Bun.file(join(root, "share", "php-apt-manifest.txt"));
      return {
        exit,
        output,
        trace: (await Bun.file(trace).text()).trim().split("\n"),
        manifest: (await manifest.exists()) ? await manifest.text() : undefined,
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  const starts = (trace: readonly string[]) => trace.filter((line) => line.startsWith("start "));

  test("builds run at the same time from one source tree that is deleted after the last one", async () => {
    // Each build waits until all nine have started, which only builds that overlap can reach.
    const { exit, output, trace } = await runStep(
      `echo "noise from $ext"; tries=0; while [ "$(grep -c "^start" "$TRACE")" -lt 9 ]; do tries=$((tries + 1)); [ "$tries" -lt 200 ] || exit 1; sleep 0.02; done`,
    );
    expect(exit).toBe(0);
    expect(starts(trace).sort()).toEqual(
      ["bcmath", "gd", "intl", "mbstring", "mysqli", "pcntl", "pdo_mysql", "pdo_pgsql", "zip"].map(
        (ext) => `start ${ext}`,
      ),
    );
    expect(trace.slice(0, 2)).toEqual(["source extract", "configure gd --with-freetype --with-jpeg"]);
    expect(trace.at(-1)).toBe("source delete");
    expect(output).not.toContain("noise from");
  });

  test("records the sorted package manifest", async () => {
    const { exit, manifest } = await runStep(":");
    expect(exit).toBe(0);
    expect(manifest).toBe("apt=2\nunzip=1\n");
  });

  test.each([
    ["a failed package query with partial output", "echo unzip=1; exit 7", 7],
    ["an empty package query", "exit 0", 1],
  ] as const)("fails the image build on %s", async (_description, query, expectedExit) => {
    const { exit } = await runStep(":", query);
    expect(exit).toBe(expectedExit);
  });

  test("a failed build ends the output with its own log after every other build has finished", async () => {
    const { exit, output, trace } = await runStep(
      `if [ "$ext" = intl ]; then echo "intl: compiler error" >&2; exit 2; fi; sleep 0.2; echo "noise from $ext"`,
    );
    expect(exit).toBe(1);
    expect(output.trimEnd().split("\n").slice(-2)).toEqual([
      "intl: compiler error",
      "Lando could not build the PHP extension intl for PHP 8.6. The output above shows why.",
    ]);
    expect(output).not.toContain("noise from");
    expect(trace.filter((line) => line.startsWith("end "))).toHaveLength(8);
    expect(trace).not.toContain("source delete");
  });
});
