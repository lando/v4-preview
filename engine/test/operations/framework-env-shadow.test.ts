import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  COMMAND_WARNING_CODES,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import {
  parseDotenvKey,
  parseIniSectionKey,
  parseManagePyDjangoSettings,
  parsePyprojectDjangoSettings,
  planMayHaveFrameworkEnvShadow,
} from "../../src/operations/framework-env-shadow.ts";
import { publishStartWarnings } from "../../src/operations/start-warnings.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const metadata = { resolvedAt: "2026-12-06T00:00:00Z", source: ".lando.yml", runtime: 4 } as const;
type EncodedServicePlan = Schema.Codec.Encoded<typeof ServicePlan>;

const service = (
  name: string,
  type: string,
  environment: EncodedServicePlan["environment"],
  provenance?: EncodedServicePlan["provenance"],
): EncodedServicePlan => ({
  name: name as ServicePlan["name"],
  type,
  provider: "lando" as ServicePlan["provider"],
  environment,
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
  ...(provenance === undefined ? {} : { provenance }),
});

const planWith = (input: {
  readonly root: string;
  readonly kind?: "user" | "scratch" | "global";
  readonly services: Readonly<Record<string, EncodedServicePlan>>;
}): AppPlan => {
  const kind = input.kind ?? "user";
  return Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id: kind === "global" ? "global" : "framework-env-app",
    name: kind === "global" ? "global" : "framework-env-app",
    slug: kind === "global" ? "global" : "framework-env-app",
    root: input.root,
    provider: "lando",
    services: input.services,
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: kind === "scratch" ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
  });
};

const publish = (plan: AppPlan) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const warnings = makeCommandWarnings();
      yield* publishStartWarnings(plan).pipe(Effect.provideService(CommandWarnings, warnings));
      return yield* warnings.list;
    }).pipe(Effect.provide(Layer.merge(eventServiceLayer, BunFileSystem.layer))),
  );

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-framework-env-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("framework-env parsers", () => {
  test("parseIniSectionKey reads target section only and ignores comments", () => {
    const ini = [
      "[other]",
      "DJANGO_SETTINGS_MODULE = ignored.settings",
      "[pytest]",
      "# DJANGO_SETTINGS_MODULE = commented.settings",
      "; DJANGO_SETTINGS_MODULE = semicolon.settings",
      "DJANGO_SETTINGS_MODULE = mysite.test_settings",
      "",
    ].join("\n");
    expect(parseIniSectionKey(ini, "pytest", "DJANGO_SETTINGS_MODULE")).toBe("mysite.test_settings");
    expect(parseIniSectionKey(ini, "tool:pytest", "DJANGO_SETTINGS_MODULE")).toBeUndefined();
  });

  test("parsePyprojectDjangoSettings parses valid TOML and ignores malformed input", () => {
    expect(
      parsePyprojectDjangoSettings(
        '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "app.test_settings"\n',
      ),
    ).toBe("app.test_settings");
    expect(parsePyprojectDjangoSettings("[tool.pytest.ini_options]\naddopts = '-q'\n")).toBeUndefined();
    expect(parsePyprojectDjangoSettings("not = [valid toml")).toBeUndefined();
  });

  test("parseManagePyDjangoSettings ignores commented lines and reads setdefault", () => {
    const managePy = [
      "#!/usr/bin/env python",
      "import os",
      '# os.environ.setdefault("DJANGO_SETTINGS_MODULE", "commented.settings")',
      "def main():",
      "    os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')",
      "",
    ].join("\n");
    expect(parseManagePyDjangoSettings(managePy)).toBe("mysite.settings");
  });

  test("parseDotenvKey handles export, quotes, comments, empty values, and last-wins", () => {
    expect(
      parseDotenvKey("# DATABASE_URL=postgres://ignored\nKERNEL_CLASS='App\\Kernel'\n", "DATABASE_URL"),
    ).toBeUndefined();
    expect(
      parseDotenvKey('DATABASE_URL="sqlite:///%kernel.project_dir%/var/test.db"\n', "DATABASE_URL"),
    ).toBe("sqlite:///%kernel.project_dir%/var/test.db");
    expect(parseDotenvKey("export FLASK_APP=my_pkg:create_app # inline comment\n", "FLASK_APP")).toBe(
      "my_pkg:create_app",
    );
    expect(parseDotenvKey('DATABASE_URL="foo"\nDATABASE_URL=""\n', "DATABASE_URL")).toBeUndefined();
  });
});

describe("framework-env start warnings", () => {
  test("registers LANDO_FRAMEWORK_ENV_SHADOWED in COMMAND_WARNING_CODES", () => {
    expect(COMMAND_WARNING_CODES.LANDO_FRAMEWORK_ENV_SHADOWED.owner).toBe("@lando/engine");
  });

  test("planMayHaveFrameworkEnvShadow is false when no tracked env vars are present", () => {
    const plan = planWith({
      root: "/tmp/unused",
      services: {
        web: service("web", "python:3.12", { PORT: "8000" }),
        api: service("api", "node:22", { NODE_ENV: "production" }),
        app: service("app", "php:8.3", {}),
      },
    });
    expect(planMayHaveFrameworkEnvShadow(plan)).toBe(false);
  });

  test("warns when Python DJANGO_SETTINGS_MODULE shadows pytest.ini, pyproject.toml, setup.cfg, tox.ini, or mismatched manage.py", async () => {
    for (const [filename, content] of [
      ["pytest.ini", "[pytest]\nDJANGO_SETTINGS_MODULE = mysite.test_settings\n"],
      ["pyproject.toml", '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "mysite.test_settings"\n'],
      ["tox.ini", "[pytest]\nDJANGO_SETTINGS_MODULE = mysite.test_settings\n"],
      ["setup.cfg", "[tool:pytest]\nDJANGO_SETTINGS_MODULE = mysite.test_settings\n"],
      ["manage.py", 'import os\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")\n'],
    ] as const) {
      await withRoot(async (root) => {
        await writeFile(join(root, filename), content);
        const warnings = await publish(
          planWith({
            root,
            services: {
              web: service("web", "python:3.12", { DJANGO_SETTINGS_MODULE: "config.settings" }),
            },
          }),
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_FRAMEWORK_ENV_SHADOWED",
          context: {
            service: "web",
            issue: "django-settings-module",
            name: "DJANGO_SETTINGS_MODULE",
            file: join(root, filename),
          },
        });
      });
    }

    // Matching manage.py without pytest config stays silent.
    await withRoot(async (root) => {
      await writeFile(
        join(root, "manage.py"),
        'import os\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")\n',
      );
      const warnings = await publish(
        planWith({
          root,
          services: {
            web: service("web", "python:3.12", { DJANGO_SETTINGS_MODULE: "config.settings" }),
          },
        }),
      );
      expect(warnings).toEqual([]);
    });
  });

  test("warns when Python FLASK_APP shadows .flaskenv or wsgi.py without app.py/app/", async () => {
    await withRoot(async (root) => {
      await writeFile(join(root, ".flaskenv"), "FLASK_APP=myapp:create_app\n");
      const warnings = await publish(
        planWith({
          root,
          services: { web: service("web", "python:3.12", { FLASK_APP: "app" }) },
        }),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_FRAMEWORK_ENV_SHADOWED",
        context: {
          service: "web",
          issue: "flask-app",
          name: "FLASK_APP",
          file: join(root, ".flaskenv"),
        },
      });
    });

    await withRoot(async (root) => {
      await writeFile(join(root, "wsgi.py"), "app = None\n");
      const warnings = await publish(
        planWith({
          root,
          services: { web: service("web", "python:3.12", { FLASK_APP: "app" }) },
        }),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.context).toEqual({
        service: "web",
        issue: "flask-app",
        name: "FLASK_APP",
        file: join(root, "wsgi.py"),
      });

      // Adding app/ package suppresses the wsgi-only warning.
      await mkdir(join(root, "app"), { recursive: true });
      const suppressed = await publish(
        planWith({
          root,
          services: { web: service("web", "python:3.12", { FLASK_APP: "app" }) },
        }),
      );
      expect(suppressed).toEqual([]);
    });
  });

  test("warns when Node service sets NODE_ENV=development and stays silent for other values", async () => {
    await withRoot(async (root) => {
      const warnings = await publish(
        planWith({
          root,
          services: {
            api: service("api", "node:22", { NODE_ENV: "development" }),
            prod: service("prod", "node:22", { NODE_ENV: "production" }),
          },
        }),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_FRAMEWORK_ENV_SHADOWED",
        context: {
          service: "api",
          issue: "node-env-development",
          name: "NODE_ENV",
        },
      });
      expect(warnings[0]?.context).not.toHaveProperty("file");
    });
  });

  test("warns when PHP service exports DATABASE_URL and .env.test or .env.test.local defines DATABASE_URL", async () => {
    await withRoot(async (root) => {
      // Stock Symfony .env.test without DATABASE_URL stays silent.
      await writeFile(join(root, ".env.test"), "KERNEL_CLASS='App\\Kernel'\nAPP_SECRET='$ecretf0rt3st'\n");
      const clean = await publish(
        planWith({
          root,
          services: {
            appserver: service("appserver", "php:8.3", {
              DATABASE_URL: "postgresql://lando:lando@database:5432/app",
            }),
          },
        }),
      );
      expect(clean).toEqual([]);

      // Adding DATABASE_URL to .env.test triggers the warning (including for BoundText env values).
      await writeFile(
        join(root, ".env.test"),
        "KERNEL_CLASS='App\\Kernel'\nDATABASE_URL=\"sqlite:///%kernel.project_dir%/var/test.db\"\n",
      );
      const warnings = await publish(
        planWith({
          root,
          services: {
            appserver: service("appserver", "php:8.3", {
              DATABASE_URL: {
                _tag: "BoundText",
                parts: [
                  "postgresql://lando:",
                  { reference: "DB_PASSWORD", encoding: "raw" },
                  "@database:5432/app",
                ],
              },
            }),
          },
        }),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_FRAMEWORK_ENV_SHADOWED",
        context: {
          service: "appserver",
          issue: "php-test-database-url",
          name: "DATABASE_URL",
          file: join(root, ".env.test"),
        },
      });
    });
  });

  test("skips cloned companion services, non-user plans, and oversized files", async () => {
    await withRoot(async (root) => {
      await writeFile(
        join(root, "pytest.ini"),
        `[pytest]\nDJANGO_SETTINGS_MODULE = ${"a".repeat(1_100_000)}\n`,
      );
      const oversized = await publish(
        planWith({
          root,
          services: {
            web: service("web", "python:3.12", { DJANGO_SETTINGS_MODULE: "config.settings" }),
          },
        }),
      );
      expect(oversized).toEqual([]);

      const cloned = await publish(
        planWith({
          root,
          services: {
            worker: service(
              "worker",
              "node:22",
              { NODE_ENV: "development" },
              {
                [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "api" },
              },
            ),
          },
        }),
      );
      expect(cloned).toEqual([]);

      const scratch = await publish(
        planWith({
          root,
          kind: "scratch",
          services: {
            api: service("api", "node:22", { NODE_ENV: "development" }),
          },
        }),
      );
      expect(scratch).toEqual([]);
    });
  });
});
