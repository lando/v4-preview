import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  PHP_COMMON_EXTENSIONS,
  PHP_COMPOSER,
  SUPPORTED_PHP_VERSIONS,
} from "@lando/service-lando/php-internals";
import { renderPhpBaseDockerfile } from "../../../scripts/build-php-base-images.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("PHP base image definitions", () => {
  test("committed Dockerfiles match the shared prerequisite renderer", async () => {
    for (const version of SUPPORTED_PHP_VERSIONS) {
      const path = resolve(repoRoot, "images/php", version, "Dockerfile");
      expect(await Bun.file(path).text()).toBe(renderPhpBaseDockerfile(version));
    }
  });

  test.each([...SUPPORTED_PHP_VERSIONS])(
    "PHP %s carries Composer and installs process control",
    (version) => {
      const dockerfile = renderPhpBaseDockerfile(version);

      expect(dockerfile).toContain(PHP_COMPOSER.version);
      expect(dockerfile).toContain(PHP_COMPOSER.sha256);
      for (const extension of PHP_COMMON_EXTENSIONS) expect(dockerfile).toContain(extension);
      expect(dockerfile).toMatch(/RUN .*for ext in [^;]*\bpcntl\b[^;]*; do docker-php-ext-install /);
    },
  );
});
