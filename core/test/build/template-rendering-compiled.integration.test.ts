import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCaptured } from "./fixtures/host-execution-process.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;

describe.skipIf(suppliedBinary === undefined)("Landofile templates in the compiled CLI", () => {
  test("renders Lando blocks and generated includes without runtime code generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compiled-template-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        [
          "template: lando",
          "name: template-compiled",
          "{{ if eq(env.LANDO_TEMPLATE_CHOICE, 'enabled') }}",
          "includes:",
          "{{ for fragment in ['one.yml', 'two.yml'] }}",
          "  - ./{{ fragment }}",
          "{{ end }}",
          "{{ else }}",
          "name: {{ vars.unreachable }}",
          "{{ end }}",
          "",
        ].join("\n"),
      );
      await writeFile(join(root, "one.yml"), 'services:\n  web:\n    type: "node:22"\n');
      await writeFile(join(root, "two.yml"), 'services:\n  worker:\n    type: "node:24"\n');
      const binary = resolve(suppliedBinary ?? "");
      const env = {
        ...process.env,
        LANDO_TEMPLATE_CHOICE: "enabled",
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
      };
      const result = await runCaptured([binary, "app:config", "--format=json"], root, env);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toMatch(/"web"\s*:/u);
      expect(result.stdout).toMatch(/"worker"\s*:/u);

      const missing = await runCaptured([binary, "app:config", "--format=json"], root, {
        ...env,
        LANDO_TEMPLATE_CHOICE: "disabled",
      });
      expect(missing.exitCode, missing.stdout + missing.stderr).not.toBe(0);
      expect(JSON.parse(missing.stdout).error).toMatchObject({
        _tag: "LandofileParseError",
        message: expect.stringContaining("vars.unreachable"),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("does not reparse rendered Landofile data as value expressions", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compiled-template-literal-"));
    try {
      const argv = [resolve(suppliedBinary ?? ""), "app:config", "--format=json"];
      const values = "{{ literal }} ${LITERAL_TEXT}";
      const env = {
        ...process.env,
        LANDO_TEMPLATE_TEXT: values,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
      };
      await writeFile(
        join(root, ".lando.yml"),
        [
          "template: lando",
          "name: literal-compiled",
          "includes: [./fragment.yml]",
          "services:",
          "  web:",
          '    type: "node:22"',
          "    environment:",
          '      "KEY{{{{ literal }}": world',
          '      ESCAPED: "{{{{ literal }}"',
          "      PRODUCED: {{ json(env.LANDO_TEMPLATE_TEXT) }}",
          '      SPLIT: "{ {{- "{" }} literal }}"',
          '      SPLIT_SHELL: "${ {{- "LITERAL_TEXT" }}}"',
          '      SHELL: "$${AUTHORED_TEXT}"',
          '      SECRET: "${secret:TEMPLATE_TEST_SECRET}"',
          "",
        ].join("\n"),
      );
      await writeFile(
        join(root, "fragment.yml"),
        'services:\n  web:\n    environment:\n      DEFERRED: "{{ service.port }}"\n',
      );
      const result = await runCaptured(argv, root, env);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).result.landofile.services.web.environment).toMatchObject({
        "KEY{{ literal }}": "world",
        ESCAPED: "{{ literal }}",
        PRODUCED: values,
        SPLIT: "{{ literal }}",
        SPLIT_SHELL: "${LITERAL_TEXT}",
        SHELL: "${AUTHORED_TEXT}",
        SECRET: { _tag: "SecretRef", reference: "TEMPLATE_TEST_SECRET" },
        DEFERRED: "{{ service.port }}",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("renders Mustache and explains the retired bundled engine", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compiled-template-"));
    try {
      const env = {
        ...process.env,
        LANDO_TEMPLATE_NAME: "mustache-compiled",
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
      };
      const argv = [resolve(suppliedBinary ?? ""), "app:config", "--format=json"];
      const landofile = join(root, ".lando.yml");
      await writeFile(landofile, "template: mustache\nname: {{env.LANDO_TEMPLATE_NAME}}\n");
      const mustache = await runCaptured(argv, root, env);
      expect(mustache.exitCode, mustache.stdout + mustache.stderr).toBe(0);
      expect(mustache.stdout).toContain("mustache-compiled");

      await writeFile(landofile, "template: handlebars\nname: retired-compiled\n");
      const retired = await runCaptured(argv, root, env);
      expect(retired.exitCode, retired.stdout + retired.stderr).not.toBe(0);
      const failure = JSON.parse(retired.stdout);
      expect(failure.error).toMatchObject({
        _tag: "LandofileParseError",
        line: 1,
        column: 1,
        message: expect.stringContaining("Handlebars engine is no longer bundled"),
        remediation: expect.stringContaining("template: lando"),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
