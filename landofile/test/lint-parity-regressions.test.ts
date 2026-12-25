import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintLandofileSnapshot, primaryLintFile } from "@lando/landofile/lint";
import { Effect } from "effect";

const tempDirs: string[] = [];

const makeTempApp = async (files: Record<string, string>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-parity-"));
  tempDirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    await Bun.write(file, content);
  }
  return root;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("lint authoring parity and primary file selection (#3663, #3665, #3667, #3645)", () => {
  test("reports a single merged fragment+effective finding for ${secret:...} at a refused site (#3663)", async () => {
    const root = await makeTempApp({
      ".lando.yml": 'name: demo\nservices:\n  web:\n    type: nginx\n    command: "echo ${secret:TOKEN}"\n',
    });
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: "landofile.load",
        reason: "unsupported-secret-reference",
        severity: "error",
        path: ["services", "web", "command"],
        scopes: ["fragment", "effective"],
      }),
    ]);
  });

  test("reports a single merged fragment+effective finding for x-* braced shell and secret errors (#3667)", async () => {
    const root = await makeTempApp({
      ".lando.yml":
        'name: demo\nx-note: "${HOME}"\nx-meta:\n  nested:\n    - "${secret:TOKEN}"\nservices:\n  web:\n    type: nginx\n',
    });
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "landofile.load",
          reason: "unsupported-expression",
          severity: "error",
          path: ["x-note"],
          scopes: ["fragment", "effective"],
        }),
        expect.objectContaining({
          rule: "landofile.load",
          reason: "unsupported-secret-reference",
          severity: "error",
          path: ["x-meta", "nested", 0],
          scopes: ["fragment", "effective"],
        }),
      ]),
    );
    expect(result.violations).toHaveLength(2);
  });

  test("rejects malformed service image references with located validation findings (#3665)", async () => {
    const root = await makeTempApp({
      ".lando.yml":
        'name: demo\nservices:\n  a:\n    type: lando\n    image: "busybox:$BB_TAG"\n  b:\n    type: lando\n    image: "Node:22"\n  c:\n    type: lando\n    image: "node:latest:x"\n',
    });
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: "landofile.validation",
        reason: "image.invalid-reference",
        severity: "error",
        path: ["services", "a", "image"],
        scopes: ["fragment", "effective"],
        suggestion:
          'Lando reads $BB_TAG as literal text. Write "busybox:{{ env.BB_TAG }}" to read the host value.',
      }),
      expect.objectContaining({
        rule: "landofile.validation",
        reason: "image.invalid-reference",
        severity: "error",
        path: ["services", "b", "image"],
        scopes: ["fragment", "effective"],
        suggestion: expect.stringContaining("lowercase repository name"),
      }),
      expect.objectContaining({
        rule: "landofile.validation",
        reason: "image.invalid-reference",
        severity: "error",
        path: ["services", "c", "image"],
        scopes: ["fragment", "effective"],
      }),
    ]);
  });

  test("reports an invalid image and port on the same service in one pass", async () => {
    const root = await makeTempApp({
      ".lando.yml": `name: demo
services:
  web:
    type: lando
    image: "bad image:1"
    ports:
      - "not-a-port"
`,
    });
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        reason: "image.invalid-reference",
        path: ["services", "web", "image"],
        scopes: ["fragment", "effective"],
      }),
      expect.objectContaining({
        message: 'Invalid container port or range "not-a-port".',
        path: ["services", "web", "ports", 0],
        scopes: ["fragment", "effective"],
      }),
    ]);
  });

  test("rejects an expression-produced malformed service image at effective scope (#3665)", async () => {
    const root = await makeTempApp({
      ".lando.yml":
        'name: demo\nservices:\n  web:\n    type: lando\n    image: "busybox:{{ env.BAD_TAG }}"\n',
    });
    const { result } = await Effect.runPromise(
      lintLandofileSnapshot({
        cwd: root,
        templates: {
          modules: [],
          context: { bootstrapLevel: "minimal", scope: "app", env: { BAD_TAG: "bad:tag" } },
        },
      }),
    );
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: "landofile.validation",
        reason: "image.invalid-reference",
        severity: "error",
        path: ["services", "web", "image"],
        scopes: ["effective"],
      }),
    ]);
  });

  test("selects the first error's file over an earlier warning's file while keeping landofile rooted (#3645)", async () => {
    const root = await makeTempApp({
      ".lando.base.yml": "services:\n  web:\n    environment:\n      DB_HOST: $DB_HOST\n",
      ".lando.yml": "name: demo\nservices:\n  web:\n    type: nginx\n    init: not-a-bool\n",
    });
    const baseFile = join(root, ".lando.base.yml");
    const mainFile = join(root, ".lando.yml");
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(result.valid).toBe(false);
    expect(result.file).toBe(mainFile);
    expect(result.landofile).toBe(mainFile);
    expect(
      result.violations.some(
        (v) => v.severity === "warning" && v.source && "file" in v.source && v.source.file === baseFile,
      ),
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.severity === "error" && v.source && "file" in v.source && v.source.file === mainFile,
      ),
    ).toBe(true);

    // When only warnings exist, result.file still names the warning's file while result.landofile names .lando.yml.
    await writeFile(mainFile, "name: demo\nservices:\n  web:\n    type: nginx\n");
    const warnOnly = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
    expect(warnOnly.result.valid).toBe(true);
    expect(warnOnly.result.file).toBe(baseFile);
    expect(warnOnly.result.landofile).toBe(mainFile);
  });

  test("primaryLintFile ignores info-severity findings in favor of warnings and root fallback (#3645)", () => {
    const infoFile = "/app/includes/host.yml";
    const warnFile = "/app/.lando.base.yml";
    const rootFile = "/app/.lando.yml";
    const infoFinding = {
      rule: "landofile.host-access" as const,
      severity: "info" as const,
      path: ["tooling", "host-cmd", "cmd"],
      message: "Runs on the host.",
      source: { file: infoFile, layer: "canonical" as const, path: ["tooling", "host-cmd", "cmd"] },
    };
    const warnFinding = {
      rule: "landofile.literal-shell-parameter" as const,
      severity: "warning" as const,
      path: ["services", "web", "environment", "DB_HOST"],
      message: "Literal text.",
      source: {
        file: warnFile,
        layer: "base" as const,
        path: ["services", "web", "environment", "DB_HOST"],
      },
    };
    expect(primaryLintFile([infoFinding], rootFile)).toBe(rootFile);
    expect(primaryLintFile([infoFinding, warnFinding], rootFile)).toBe(warnFile);
  });
});
