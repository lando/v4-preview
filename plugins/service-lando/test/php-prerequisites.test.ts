import { describe, expect, test } from "bun:test";
import { buildKeyForService } from "@lando/engine/services/build-key";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { ServiceBuildAcquisition, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import {
  PHP_APT_PACKAGE_PINS,
  PHP_COMMON_EXTENSIONS,
  PHP_COMPOSER,
  PHP_FEATURE_ID,
  PHP_PREREQUISITES_COMMAND,
  php82ServiceType,
  php84ServiceType,
  php85ServiceType,
  phpServiceFeature,
} from "../src/services/php.ts";
import {
  PHP_COMPOSER_RELEASES,
  PHP_PREREQUISITES_STEP_ID,
  phpPrerequisiteBuildSteps,
  phpPrerequisitesBuildKeyInputs,
} from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI } from "../src/services/php-wp-cli.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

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
    expect(prerequisites?.command).toMatch(new RegExp(`docker-php-ext-install[^&]*\\b${extension}\\b`));
    expect(prerequisites?.buildKeyInputs?.extensions).toContain(extension);
  });

  test("installs verified WP-CLI and permits root when framework is wordpress", async () => {
    // Given / When: use stock PHP with the WordPress framework.
    const plan = await composePhpPlan({ framework: "wordpress" });
    const wpCli = buildStepsFor(plan).find((step) => step.id === "service-lando.php:wp-cli");

    // Then: the executable is verified before installation and keyed by release.
    expect(wpCli?.user).toBe("root");
    expect(wpCli?.buildKeyInputs).toEqual({
      wpCli: { version: PHP_WP_CLI.version, sha256: PHP_WP_CLI.sha256 },
      wordpressIni: {
        path: "/usr/local/etc/php/conf.d/50-lando-wordpress.ini",
        content: "memory_limit = 512M\n",
      },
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
  });

  for (const via of ["apache", "fpm", "cli"]) {
    test(`provisions overridable WordPress memory defaults when serving via ${via}`, async () => {
      // Given / When: compose stock PHP 8.4 for each WordPress serving mode.
      const plan = await composePhpPlan({ framework: "wordpress", via }, php84ServiceType);
      const wpCli = buildStepsFor(plan).find((step) => step.id === "service-lando.php:wp-cli");

      // Then: PHP receives a newline-terminated drop-in before user zz-custom.ini files.
      expect(wpCli?.command).not.toMatch(/[\r\n\p{Cc}]/u);
      expect(wpCli?.command).toContain(
        "printf '%s\\n' 'memory_limit = 512M' > /usr/local/etc/php/conf.d/50-lando-wordpress.ini",
      );
    });
  }

  for (const overrides of [
    {},
    { framework: "joomla" },
    { framework: "wordpress", image: "custom/php:8.2" },
  ]) {
    test(`omits WP-CLI provisioning when config is ${JSON.stringify(overrides)}`, async () => {
      // Given / When: PHP without stock WordPress provisioning.
      const plan = await composePhpPlan(overrides);

      // Then: neither the binary install nor root opt-in is supplied.
      expect(buildStepsFor(plan).some((step) => step.id === "service-lando.php:wp-cli")).toBe(false);
      expect(plan.environment.WP_CLI_ALLOW_ROOT).toBeUndefined();
    });
  }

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
      "lando.boot:scaffold",
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:composer",
      "service-lando.php:apache-default-site",
      "service-lando.http-errors:pages",
    ]);
    expect(steps[2]?.buildKeyInputs).toEqual({
      aptPackages: PHP_APT_PACKAGE_PINS,
      extensions: PHP_COMMON_EXTENSIONS,
    });
    expect(steps[2]?.command).toBe(PHP_PREREQUISITES_COMMAND);
    expect(steps[2]?.user).toBe("root");
    expect("privileged" in (rawPrereq ?? {})).toBe(false);
    expect(steps[3]?.buildKeyInputs).toEqual({ composer: composerIdentity(PHP_COMPOSER) });
    expect(steps[3]?.acquisitions).toMatchObject([
      {
        kind: "file",
        url: PHP_COMPOSER.url,
        sha256: PHP_COMPOSER.sha256,
        path: "/usr/local/bin/composer",
        executable: true,
      },
    ]);
    expect(steps[3]?.user).toBe("root");
    expect("privileged" in (rawComposer ?? {})).toBe(false);
  });

  test("treats a custom image as the prerequisite opt-out", async () => {
    const plan = await composePhpPlan({ image: "registry.example.com/php:8.2-custom" });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/php:8.2-custom" });
    expect(buildStepsFor(plan).map(({ id }) => id)).toEqual(["lando.boot:scaffold"]);
  });

  test("omits the Composer build step when composer is false", async () => {
    const steps = buildStepsFor(await composePhpPlan({ composer: false }));

    expect(steps.map(({ id }) => id)).toEqual([
      "lando.boot:scaffold",
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:apache-default-site",
      "service-lando.http-errors:pages",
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
      "lando.boot:scaffold",
      "service-lando.php:baseline",
      PHP_PREREQUISITES_STEP_ID,
      "service-lando.php:apache-default-site",
      "service-lando.http-errors:pages",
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
  test("keeps planned step inputs on the apt pins and extensions", () => {
    const [step] = phpPrerequisiteBuildSteps(false);

    expect(step?.id).toBe(PHP_PREREQUISITES_STEP_ID);
    expect(step?.buildKeyInputs).toEqual(phpPrerequisitesBuildKeyInputs());
    expect(step?.buildKeyInputs).toEqual({
      aptPackages: PHP_APT_PACKAGE_PINS,
      extensions: PHP_COMMON_EXTENSIONS,
    });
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
    const mirrored: ServicePlan = {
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
    };

    // When both plans are keyed,
    const [original, moved] = await Promise.all(
      [plan, mirrored].map((service) => Effect.runPromise(buildKeyForService(TestRuntimeProvider, service))),
    );

    // Then only the URLs changed, and the key did not.
    expect(urls).toHaveLength(3);
    expect(moved).toBe(original);
  });
});
