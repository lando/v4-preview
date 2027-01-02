import { describe, expect, test } from "bun:test";
import { ServiceBuildAcquisition, type ServiceBuildStepIntent } from "@lando/sdk/services";
import { Schema } from "effect";
import { SUPPORTED_PHP_VERSIONS } from "../src/services/php.ts";
import { phpPinnedFileAcquisition } from "../src/services/php-file-acquisition.ts";
import { PHP_COMPOSER_RELEASES, phpPrerequisiteBuildSteps } from "../src/services/php-prerequisites.ts";
import { PHP_WP_CLI_STEP } from "../src/services/php-wp-cli.ts";
import { phpXdebugBuildStep } from "../src/services/php-xdebug.ts";

const decodesEveryAcquisition = (steps: ReadonlyArray<ServiceBuildStepIntent>) => {
  const acquisitions = steps.flatMap((step) => step.acquisitions ?? []);
  expect(acquisitions.length).toBeGreaterThan(0);
  expect(() => Schema.decodeUnknownSync(Schema.Array(ServiceBuildAcquisition))(acquisitions)).not.toThrow();
};

describe("pinned PHP downloads", () => {
  test.each(Object.keys(PHP_COMPOSER_RELEASES))("Composer %s declares a valid acquisition", (version) => {
    decodesEveryAcquisition(phpPrerequisiteBuildSteps("8.3", version));
  });

  test("the WP-CLI pin declares a valid acquisition", () => {
    decodesEveryAcquisition([PHP_WP_CLI_STEP]);
  });

  test.each([...SUPPORTED_PHP_VERSIONS])(
    "the Xdebug pin for PHP %s declares a valid acquisition",
    (phpVersion) => {
      decodesEveryAcquisition([
        phpXdebugBuildStep(phpVersion, { mode: "debug" }, "/usr/local/etc/php/conf.d"),
      ]);
    },
  );

  test.each([
    ["xdebug", "3.5.0RC1"],
    ["composer", "2.9.0-RC1"],
    ["wp-cli", "2.13.0+build.7"],
  ] as const)("a %s pre-release version %s still yields a valid context name", (tool, version) => {
    // When
    const acquisition = phpPinnedFileAcquisition({
      tool,
      version,
      url: `https://downloads.test/${tool}-${version}`,
      sha256: "a".repeat(64),
      path: "/usr/local/bin/tool",
      executable: true,
    });

    // Then
    expect(Schema.is(ServiceBuildAcquisition)(acquisition)).toBe(true);
  });
});
