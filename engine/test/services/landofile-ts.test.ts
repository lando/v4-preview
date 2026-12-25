import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TS_TIMEOUT_ENV } from "@lando/landofile/ts-loader";

import {
  HostApprovalRequiredError,
  LandofileFormConflictError,
  LandofileSandboxError,
  LandofileTimeoutError,
  LandofileValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import { ServiceName, defineLandofile, formatValidationIssuePath } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import * as TestLandofileServiceLayer from "./landofile-layer.ts";

const withTempCwd = async <T>(
  run: (dir: string) => Promise<T>,
  options?: { baseDir?: string },
): Promise<T> => {
  const base = options?.baseDir ?? tmpdir();
  const dir = await mkdtemp(join(base, "lando-landofile-ts-"));
  const previousCwd = process.cwd();
  try {
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    await rm(dir, { recursive: true, force: true });
  }
};

const withEnv = async <T>(
  vars: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> => {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const discover = (root = process.cwd()) =>
  Effect.runPromise(
    Effect.flatMap(LandofileService, (service) => service.discover).pipe(
      Effect.map((compiled) => compiled.document),
      Effect.provide(TestLandofileServiceLayer.layer),
      Effect.provide(approvedTypeScriptFixture(root)),
    ),
  );

const discoverExit = (root = process.cwd()) =>
  Effect.runPromiseExit(
    Effect.flatMap(LandofileService, (service) => service.discover).pipe(
      Effect.map((compiled) => compiled.document),
      Effect.provide(TestLandofileServiceLayer.layer),
      Effect.provide(approvedTypeScriptFixture(root)),
    ),
  );

const failureFromExit = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  return failure._tag === "Some" ? failure.value : undefined;
};

const expectTypeScriptRefusal = (error: unknown, root: string, message?: string) => {
  expect(error).toBeInstanceOf(HostApprovalRequiredError);
  expect(error).toMatchObject({
    appRoot: root,
    items: [{ kind: "typescript", file: join(root, ".lando.ts"), path: [] }],
    ...(message === undefined ? {} : { message: expect.stringContaining(message) }),
  });
};

describe("LandofileService layer — TS form value export", () => {
  test("loads SDK helpers and Effect from an external app", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        `
        import { defineLandofile, override } from "@lando/sdk";
        import { Effect } from "effect";
        export default () => Effect.succeed(defineLandofile({ name: "host-sdk", services: { web: { image: "nginx", environment: override({ EXTRA: "1" }) } } }));
      `,
      );
      process.chdir(dir);
      const result = await discover();
      expect(result.services?.[ServiceName.make("web")]?.environment).toEqual({ EXTRA: "1" });
    });
  });

  test("an unresolved author package refuses approval with installation guidance", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        'import "lando-missing-author-package"; export default { name: "missing" };',
      );
      process.chdir(dir);
      const failure = failureFromExit(await discoverExit());
      expectTypeScriptRefusal(failure, dir, "lando-missing-author-package");
      expect(failure).toMatchObject({ remediation: expect.stringContaining("installed package tree") });
    });
  });
  test("loads a `.lando.ts` value-form export and matches an equivalent YAML Landofile", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default {",
          '  name: "myapp",',
          "  services: {",
          '    web: { image: "node:lts", environment: { NODE_ENV: "development" } },',
          '    db: { image: "postgres:16", environment: { POSTGRES_PASSWORD: "lando" } },',
          "  },",
          "};",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();
      expect(landofile.name).toBe("myapp");
      const web = landofile.services?.[ServiceName.make("web")];
      const db = landofile.services?.[ServiceName.make("db")];
      expect(web?.image).toBe("node:lts");
      expect(web?.environment).toEqual({ NODE_ENV: "development" });
      expect(db?.image).toBe("postgres:16");
      expect(db?.environment).toEqual({ POSTGRES_PASSWORD: "lando" });
    });
  });

  test("YAML and TS forms produce structurally identical Landofile values", async () => {
    const tsLandofile = await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default {",
          '  name: "myapp",',
          '  services: { web: { image: "node:lts" } },',
          "};",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      return await discover();
    });

    const yamlLandofile = await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        ["name: myapp", "services:", "  web:", "    image: node:lts", ""].join("\n"),
      );
      process.chdir(dir);
      return await discover();
    });

    expect(tsLandofile.name).toBe(yamlLandofile.name);
    expect(tsLandofile.services?.[ServiceName.make("web")]?.image).toBe(
      yamlLandofile.services?.[ServiceName.make("web")]?.image,
    );
  });

  test("supports function-form default export that returns a Landofile value", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default () => ({",
          '  name: "fn-form-app",',
          '  services: { web: { image: "node:lts" } },',
          "});",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const landofile = await discover();
      expect(landofile.name).toBe("fn-form-app");
      expect(landofile.services?.[ServiceName.make("web")]?.image).toBe("node:lts");
    });
  });

  test("supports function-form default export that returns a Promise<Landofile>", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default async () => ({",
          '  name: "async-fn-app",',
          '  services: { web: { image: "node:lts" } },',
          "});",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const landofile = await discover();
      expect(landofile.name).toBe("async-fn-app");
    });
  });

  test("function form receives a context with cwd and env access", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default (ctx: { env: Record<string, string | undefined> }) => ({",
          '  name: ctx.env.MY_TEST_APP_NAME ?? "fallback",',
          '  services: { web: { image: "node:lts" } },',
          "});",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      await withEnv({ MY_TEST_APP_NAME: "ctx-derived-name" }, async () => {
        const landofile = await discover();
        expect(landofile.name).toBe("ctx-derived-name");
      });
    });
  });

  test("function form uses the canonical WSL detector for its host context", async () => {
    await withTempCwd(async (dir) => {
      // Given
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default (ctx: { host: { isWsl: boolean } }) => ({",
          '  name: ctx.host.isWsl ? "wsl-app" : "linux-app",',
          '  services: { web: { image: "node:lts" } },',
          "});",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      // When
      const landofile = await withEnv(
        { WSL_DISTRO_NAME: undefined, WSL_INTEROP: "/run/WSL/1_interop" },
        discover,
      );

      // Then
      expect(landofile.name).toBe("wsl-app");
    });
  });
});

describe("LandofileService layer — TS form sandbox violations", () => {
  test("rejects import of node:fs before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import fs from "node:fs";',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), dir, "node:fs");
    });
  });

  test("rejects import of node:child_process before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import { spawn } from "node:child_process";',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), dir, "child_process");
    });
  });

  test("rejects import of unprefixed `fs` builtin before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import fs from "fs";',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), dir, "fs");
    });
  });

  test("rejects remote https import before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import x from "https://example.com/mod.ts";',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), dir, "https://");
    });
  });

  test("rejects relative import that resolves outside the app root", async () => {
    await withTempCwd(async (dir) => {
      const appDir = join(dir, "app");
      await mkdir(appDir, { recursive: true });
      await writeFile(join(dir, "outside.ts"), "export const x = 1;\n");
      await writeFile(
        join(appDir, ".lando.ts"),
        [
          'import { x } from "../outside.ts";',
          'export default { name: `app-${x}`, services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(appDir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), appDir, "../outside.ts");
    });
  });

  test("rejects dynamic import() of a forbidden module", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'const _fs = import("node:fs");',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expectTypeScriptRefusal(failureFromExit(exit), dir, "node:fs");
    });
  });

  test("rejects require() usage before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'const fs = require("node:fs");',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, dir, "node:fs");
    });
  });
});

describe("LandofileService layer — TS form syntax errors", () => {
  test("syntax errors refuse snapshot approval before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.ts"), "export default {;\n");
      process.chdir(dir);
      const failure = failureFromExit(await discoverExit());
      expectTypeScriptRefusal(failure, dir);
    });
  });
});

describe("LandofileService layer — TS form schema validation", () => {
  test("returned value with wrong-typed field surfaces LandofileValidationError", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        ["export default {", "  name: 123,", '  services: { web: { image: "node:lts" } },', "};", ""].join(
          "\n",
        ),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues.length).toBeGreaterThan(0);
      }
    });
  });

  test("returned value with unknown keys surfaces LandofileValidationError", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default {",
          '  name: "myapp",',
          '  services: { web: { image: "node:lts", unsupported: true } },',
          "};",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
          "services.web.unsupported",
        );
      }
    });
  });
});

describe("LandofileService layer — TS form timeout", () => {
  test("function form that never resolves fails with LandofileTimeoutError", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        ["export default () => new Promise<{ name: string }>(() => {});", ""].join("\n"),
      );
      process.chdir(dir);
      await withEnv({ [TS_TIMEOUT_ENV]: "120" }, async () => {
        const exit = await discoverExit();
        const failure = failureFromExit(exit);
        expect(failure).toBeInstanceOf(LandofileTimeoutError);
        if (failure instanceof LandofileTimeoutError) {
          expect(failure.timeoutMs).toBe(120);
          expect(failure.remediation).toContain(TS_TIMEOUT_ENV);
        }
      });
    });
  });
});

describe("LandofileService layer — TS form discovery edge cases", () => {
  test("having both `.lando.yml` and `.lando.ts` in the same directory fails with LandofileFormConflictError", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        ["name: from-yaml", "services:", "  web:", "    image: node:lts", ""].join("\n"),
      );
      await writeFile(
        join(dir, ".lando.ts"),
        ['export default { name: "from-ts", services: { web: { image: "node:lts" } } };', ""].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).toBeInstanceOf(LandofileFormConflictError);
      if (failure instanceof LandofileFormConflictError) {
        expect(failure.layer).toBe("canonical");
        expect(failure.yamlPath).toBe(join(dir, ".lando.yml"));
        expect(failure.typescriptPath).toBe(join(dir, ".lando.ts"));
        expect(failure.remediation).toContain("Remove either");
      }
    });
  });

  test("discovers `.lando.ts` from a nested subdirectory when no YAML exists", async () => {
    await withTempCwd(async (dir) => {
      const appDir = join(dir, "apps", "myapp");
      await mkdir(join(appDir, "src"), { recursive: true });
      await writeFile(
        join(appDir, ".lando.ts"),
        ['export default { name: "nested-ts", services: { web: { image: "node:lts" } } };', ""].join("\n"),
      );
      process.chdir(join(appDir, "src"));
      const landofile = await discover(appDir);
      expect(landofile.name).toBe("nested-ts");
    });
  });
});

describe("defineLandofile identity helper", () => {
  test("returns the value unchanged so it can be used as a typing convenience", () => {
    const input = { name: "x", services: { web: { image: "node:lts" } } } as const;
    const result = defineLandofile(input);
    expect(result).toBe(input);
  });
});

describe("LandofileService layer — TS form appRoot boundary (PR #106 regression)", () => {
  test('`.lando.ts` at appRoot importing "." is allowed (resolves exactly to appRoot)', async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, "index.ts"), "export const x = 1;\n");
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import "."',
          'export default { name: "dot-import-app", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).not.toBeInstanceOf(LandofileSandboxError);
    });
  });

  test('`.lando.ts` at appRoot importing "./" is allowed (normalises to appRoot)', async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, "index.ts"), "export const x = 1;\n");
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import "./"',
          'export default { name: "dotslash-import-app", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).not.toBeInstanceOf(LandofileSandboxError);
    });
  });

  test('relative import escaping appRoot via ".." is still rejected', async () => {
    await withTempCwd(async (dir) => {
      const appDir = join(dir, "app");
      await mkdir(appDir, { recursive: true });
      await writeFile(join(dir, "secret.ts"), "export const secret = 42;\n");
      await writeFile(
        join(appDir, ".lando.ts"),
        [
          'import "../secret.ts";',
          'export default { name: "escape-app", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(appDir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, appDir, "../secret.ts");
    });
  });

  test('".." import from appRoot (escapes to parent dir) is still rejected', async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'import "..";',
          'export default { name: "dotdot-app", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, dir, "..");
    });
  });
});

describe("LandofileService layer — TS form unsupported-field rejection parity", () => {
  test("TS export with top-level `includes:` resolves its fragments during discovery", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, "fragment.yml"), "services:\n  cache:\n    image: redis:7\n");
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default {",
          '  name: "x",',
          '  services: { web: { image: "node:lts" } },',
          '  includes: ["./fragment.yml"],',
          "};",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.services?.[ServiceName.make("cache")]?.image).toBe("redis:7");
      }
    });
  });

  test("TS export with tooling field surfaces NotImplementedError matching the YAML path", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "export default {",
          '  name: "x",',
          '  services: { web: { image: "node:lts" } },',
          '  tooling: { test: { deps: ["foo"] } },',
          "};",
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expect(failure).toBeInstanceOf(NotImplementedError);
      if (failure instanceof NotImplementedError) {
        expect(failure.commandId).toBe("landofile.parse");
        expect(failure.message).toContain('"deps"');
      }
    });
  });
});

describe("LandofileService layer — TS form sandbox tightening for require() variants", () => {
  test("rejects template-literal `require(`node:fs`)` before evaluation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          "const fs = require(`node:fs`);",
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, dir, "node:fs");
    });
  });

  test('rejects parenthesized `(require)("node:fs")` before evaluation', async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'const fs = (require)("node:fs");',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, dir, "node:fs");
    });
  });

  test("refuses unsupported require() at the first call", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        [
          'const path = require("node:path");',
          'const fs = require("node:fs");',
          'export default { name: "x", services: { web: { image: "node:lts" } } };',
          "",
        ].join("\n"),
      );
      process.chdir(dir);
      const exit = await discoverExit();
      const failure = failureFromExit(exit);
      expectTypeScriptRefusal(failure, dir, "node:path");
    });
  });
});

describe("LandofileService layer — TS form Effect-return support", () => {
  test("function form returning an Effect.succeed value resolves to a parsed Landofile", async () => {
    // Use project-relative baseDir so Bun can resolve workspace deps (e.g. "effect")
    // from node_modules when the temp file is dynamically imported in CI.
    await withTempCwd(
      async (dir) => {
        await writeFile(
          join(dir, ".lando.ts"),
          [
            'import { Effect } from "effect";',
            "export default () =>",
            "  Effect.succeed({",
            '    name: "effect-form-app",',
            '    services: { web: { image: "node:lts" } },',
            "  });",
            "",
          ].join("\n"),
        );
        process.chdir(dir);
        const landofile = await discover();
        expect(landofile.name).toBe("effect-form-app");
        expect(landofile.services?.[ServiceName.make("web")]?.image).toBe("node:lts");
      },
      { baseDir: import.meta.dir },
    );
  });
});
