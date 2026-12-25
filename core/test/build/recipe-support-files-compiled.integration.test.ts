import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCaptured } from "./fixtures/host-execution-process.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;

describe.skipIf(suppliedBinary === undefined)("recipe support files in the compiled CLI", () => {
  test("renders only template suffixes and requires consent for local TypeScript", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-compiled-recipe-support-"));
    try {
      const binary = resolve(suppliedBinary ?? "");
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
      };
      const recipeDir = join(root, "support");
      const asset = (name: string) => join(recipeDir, name);
      await mkdir(recipeDir);
      await writeFile(
        asset("recipe.yml"),
        [
          "id: support",
          "title: Support recipe",
          "description: Test support files.",
          "version: 1.0.0",
          "config:",
          "  runtime: 4",
          "options:",
          "  extra:",
          "    type:",
          "      kind: boolean",
          "    default: false",
          "files:",
          "  - src: note.txt.tmpl",
          "    dest: note.txt.tmpl",
          "  - src: bytes.txt",
          "    dest: bytes.txt",
          "  - src: mustache.txt.mustache",
          "    dest: mustache.txt",
          "  - src: extra.txt.tmpl",
          "    dest: extra.txt",
          "    when: '{{ options.extra }}'",
          "messages:",
          "  - text: Optional next step",
          "    when: '{{ options.extra }}'",
          "",
        ].join("\n"),
      );
      const template = [
        "{{ if eq(app.name, 'demo') }}",
        "{{ for line in ['one', 'two'] }}",
        "{{ line }}",
        "{{ end }}",
        "{{ else }}",
        "{{ app.missing }}",
        "{{ end }}",
        "${PORT}",
        "",
      ].join("\n");
      const raw = Uint8Array.from([0, 255, 13, 10]);
      await writeFile(asset("note.txt.tmpl"), template);
      await writeFile(asset("extra.txt.tmpl"), "{{ options.extra }}\n");
      await writeFile(asset("bytes.txt"), raw);
      await writeFile(asset("mustache.txt.mustache"), "{{ app.name }}:{{ missing }}:{{ env.HOME }}\n");

      const init = (name: string) =>
        runCaptured(
          [binary, "init", "--recipe=./support", `--name=${name}`, "--yes", "--format=json"],
          root,
          env,
        );
      const success = await init("demo");
      expect(success.exitCode, success.stdout + success.stderr).toBe(0);
      expect(success.stdout).not.toContain("Optional next step");
      const output = join(root, "demo");
      expect(await readFile(join(output, "note.txt"), "utf8")).toMatch(/one\s+two\s+\$\{PORT}/);
      expect(await Bun.file(join(output, "note.txt.tmpl")).exists()).toBe(false);
      expect(await Bun.file(join(output, "extra.txt")).exists()).toBe(false);
      expect(new Uint8Array(await readFile(join(output, "bytes.txt")))).toEqual(raw);
      expect(await readFile(join(output, "mustache.txt"), "utf8")).toBe("demo::\n");

      const enabled = await runCaptured(
        [
          binary,
          "init",
          "./enabled",
          "--recipe=./support",
          "--name=demo",
          "--answer=extra=true",
          "--yes",
          "--format=json",
        ],
        root,
        env,
      );
      expect(enabled.exitCode, enabled.stdout + enabled.stderr).toBe(0);
      expect(enabled.stdout).toContain("Optional next step");
      expect((await readFile(join(root, "enabled", "extra.txt"), "utf8")).trim()).toBe("true");

      for (const [name, content] of [
        ["missing", template],
        ["invalid-utf8", Uint8Array.from([0xc3, 0x28])],
      ] as const) {
        await writeFile(asset("note.txt.tmpl"), content);
        const failure = await init(name);
        expect(failure.exitCode, failure.stdout + failure.stderr).not.toBe(0);
        expect(failure.stdout + failure.stderr).toContain("RecipeInitBlockedError");
        expect(await Bun.file(join(root, name, ".lando.yml")).exists()).toBe(false);
      }

      for (const command of [["init"], ["scratch", "start"]]) {
        const retired = await runCaptured(
          [binary, ...command, "--run-post-init", "--format=json"],
          root,
          env,
        );
        expect(retired.exitCode).not.toBe(0);
        expect(retired.stdout + retired.stderr).toContain("--run-post-init");
      }

      await mkdir(join(root, "local"));
      await writeFile(
        join(root, "local", "recipe.ts"),
        `export default {
        id: "local", title: "Local recipe", description: "Local declarative fixture", version: "1.0.0", config: {}
      };`,
      );
      const cli = [binary, "recipes:validate", "./local", "--format=json"];
      const refused = await runCaptured(cli, root, env);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain('"_tag":"RecipeTrustRequiredError"');
      expect(refused.stdout + refused.stderr).toContain('"reason":"non-interactive"');
      const trusted = await runCaptured([...cli, "--trust"], root, env);
      expect(trusted.exitCode, trusted.stdout + trusted.stderr).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
