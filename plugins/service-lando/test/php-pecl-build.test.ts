import { expect, test } from "bun:test";
import { peclBuildCommands } from "../src/services/php-pecl-build.ts";

test("unpack a PECL tarball at /tmp/<name>-<version>", () => {
  expect(peclBuildCommands({ name: "yaml", version: "2.3.0" })[0]).toBe(
    "tar -xzf /tmp/lando-yaml-2.3.0.tgz -C /tmp",
  );
});

test("strip a GitHub archive's top-level directory into /tmp/<name>-<version>", () => {
  expect(peclBuildCommands({ name: "yaml", version: "2.3.0", stripRoot: true })[0]).toBe(
    "mkdir -p /tmp/yaml-2.3.0 && tar -xzf /tmp/lando-yaml-2.3.0.tgz -C /tmp/yaml-2.3.0 --strip-components=1",
  );
});
