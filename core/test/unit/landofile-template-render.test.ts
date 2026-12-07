import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileParseError } from "@lando/core/errors";
import type { TemplateRenderContext } from "@lando/core/schema";
import { LandofileService } from "@lando/core/services";
import { landofileRuntimeInputs } from "@lando/engine/composition";
import {
  makeBundledTemplateEngineRegistry,
  renderLandofileTemplate,
} from "@lando/engine/services/landofile-live";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { Effect, Exit, Result } from "effect";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";

const ctx = (env: Record<string, string> = {}): TemplateRenderContext => ({
  bootstrapLevel: "minimal",
  env,
  scope: "landofile",
});

const render = (filePath: string, content: string, context?: TemplateRenderContext) =>
  Effect.runPromise(
    renderLandofileTemplate({ filePath, content, context: context ?? ctx() }).pipe(Effect.result),
  );

describe("detectTemplateDirective", () => {
  test("matches a bare top-level `template:` first content line", () => {
    expect(detectTemplateDirective("template: lando\nname: x")).toEqual({
      engineId: "lando",
      lineIndex: 0,
    });
  });

  test("skips leading blank lines and comments before the directive", () => {
    const source = "\n# a comment\n\ntemplate: mustache\nname: x";
    expect(detectTemplateDirective(source)).toEqual({ engineId: "mustache", lineIndex: 3 });
  });

  test("a `# template:` comment is NOT a directive (bare key only)", () => {
    expect(detectTemplateDirective("# template: lando\nname: x")).toBeUndefined();
  });

  test("no directive when the first content line is a normal key", () => {
    expect(detectTemplateDirective("name: x\ntemplate: lando")).toBeUndefined();
  });

  test("an indented `template:` is not a directive", () => {
    expect(detectTemplateDirective("  template: lando\nname: x")).toBeUndefined();
  });

  test("the plural `templates:` key is not matched", () => {
    expect(detectTemplateDirective("templates: foo\nname: x")).toBeUndefined();
  });

  test("detects a directive on a CRLF (Windows) Landofile", () => {
    expect(detectTemplateDirective("template: lando\r\nname: x\r\n")).toEqual({
      engineId: "lando",
      lineIndex: 0,
    });
  });

  test("detects a directive after a CRLF comment + blank lines", () => {
    expect(detectTemplateDirective("# c\r\n\r\ntemplate: mustache\r\nname: x")).toEqual({
      engineId: "mustache",
      lineIndex: 2,
    });
  });

  test("detects a directive on a BOM-prefixed first line", () => {
    expect(detectTemplateDirective("\uFEFFtemplate: lando\nname: x")).toEqual({
      engineId: "lando",
      lineIndex: 0,
    });
  });
});

describe("renderLandofileTemplate (bundled engines)", () => {
  test("registry exposes the bundled lando + mustache engines", () => {
    const registry = makeBundledTemplateEngineRegistry(landofileRuntimeInputs());
    expect([...registry.keys()].sort()).toEqual(["lando", "mustache"]);
  });

  test("renders a lando Landofile and strips the directive line", async () => {
    const result = await render(
      "/app/.lando.yml",
      "template: lando\nname: {{env.APP}}",
      ctx({ APP: "demo" }),
    );
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success).toBe("\nname: demo");
  });

  test("renders a mustache Landofile and strips the directive line", async () => {
    const result = await render(
      "/app/.lando.yml",
      "template: mustache\nname: {{env.APP}}",
      ctx({ APP: "demo" }),
    );
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success).toBe("\nname: demo");
  });

  test("renders a CRLF (Windows) lando Landofile end to end", async () => {
    const result = await render(
      "/app/.lando.yml",
      "template: lando\r\nname: {{env.APP}}\r\n",
      ctx({ APP: "demo" }),
    );
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success).toBe("\nname: demo\r\n");
  });

  test("default none: content without a directive is returned unchanged", async () => {
    const raw = "name: myapp\nservices:\n  web:\n    image: node:lts";
    const result = await render("/app/.lando.yml", raw);
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success).toBe(raw);
  });

  test("explicit `template: none` strips the directive and skips rendering", async () => {
    const result = await render("/app/.lando.yml", "template: none\nname: a && b {{x}}");
    expect(Result.isSuccess(result)).toBe(true);
    // The raw body is preserved verbatim (no rendering); only the directive is blanked.
    if (Result.isSuccess(result)) expect(result.success).toBe("\nname: a && b {{x}}");
  });

  test("an unknown engine fails with a LandofileParseError on the directive line", async () => {
    const result = await render("/app/.lando.yml", "template: nope\nname: x");
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(LandofileParseError);
      expect(result.failure.line).toBe(1);
      expect(result.failure.message).toContain("nope");
    }
  });

  test("rejects the withdrawn Handlebars engine with the installed alternatives", async () => {
    const result = await render("/app/.lando.yml", "template: handlebars\nname: x");
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(LandofileParseError);
      expect(result.failure.message).toContain("The Handlebars engine is no longer bundled with Lando.");
      expect(result.failure.remediation).toContain("template: lando");
    }
  });

  test("a template syntax error surfaces the template-source line number", async () => {
    // Unclosed block — the directive is on line 1, the bad tag on line 3.
    const result = await render(
      "/app/.lando.yml",
      "template: lando\nname: app\n{{ for item in vars.items }}\n",
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(LandofileParseError);
      expect(typeof result.failure.line).toBe("number");
      expect(result.failure.line).toBeGreaterThanOrEqual(3);
    }
  });
});

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-template-render-"));
  const previousCwd = process.cwd();
  try {
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    await rm(dir, { recursive: true, force: true });
  }
};

const discoverExit = () =>
  Effect.runPromiseExit(
    Effect.flatMap(LandofileService, (service) => service.discover).pipe(
      Effect.provide(TestLandofileServiceLayer.layer),
    ),
  );

describe("LandofileService.discover renders templates before parse", () => {
  test("a lando Landofile renders, then decodes to a valid Landofile", async () => {
    process.env.LANDO_TEMPLATE_TEST_NAME = "rendered-app";
    try {
      await withTempCwd(async (dir) => {
        await writeFile(
          join(dir, ".lando.yml"),
          ["template: lando", "name: {{env.LANDO_TEMPLATE_TEST_NAME}}", "runtime: 4", ""].join("\n"),
        );
        process.chdir(dir);
        const exit = await discoverExit();
        expect(Exit.isSuccess(exit)).toBe(true);
        if (Exit.isSuccess(exit)) expect(exit.value.document.name).toBe("rendered-app");
      });
    } finally {
      Reflect.deleteProperty(process.env, "LANDO_TEMPLATE_TEST_NAME");
    }
  });

  test("a template syntax error fails discover with a LandofileParseError", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        ["template: lando", "name: app", "{{ for item in vars.items }}", ""].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expect(Exit.isFailure(exit)).toBe(true);
    });
  });
});
