import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAppRoot, findLandofilePath } from "@lando/landofile/discovery";
import { provenanceOf } from "@lando/landofile/provenance";
import {
  LandofileFormConflictError,
  LandofileNotFoundError,
  LandofileParseError,
  LandofileValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import { PortablePath, ServiceName, formatValidationIssuePath } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import * as TestLandofileServiceLayer from "./landofile-layer.ts";

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-landofile-service-"));
  const previousCwd = process.cwd();
  try {
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    await rm(dir, { recursive: true, force: true });
  }
};

const discoverCarrier = (root: string) =>
  Effect.runPromise(
    Effect.flatMap(LandofileService, (landofileService) => landofileService.discover).pipe(
      Effect.provide(TestLandofileServiceLayer.layer),
      Effect.provide(approvedTypeScriptFixture(root)),
    ),
  );

const discover = () =>
  Effect.runPromise(
    Effect.flatMap(LandofileService, (landofileService) => landofileService.discover).pipe(
      Effect.map((compiled) => compiled.document),
      Effect.provide(TestLandofileServiceLayer.layer),
    ),
  );

const discoverExit = () =>
  Effect.runPromiseExit(
    Effect.flatMap(LandofileService, (landofileService) => landofileService.discover).pipe(
      Effect.map((compiled) => compiled.document),
      Effect.provide(TestLandofileServiceLayer.layer),
    ),
  );

describe("LandofileService layer", () => {
  test("loads all six normative positions in precedence order and accumulates provenance", async () => {
    await withTempCwd(async (dir) => {
      const files = [
        ".lando.base.yml",
        ".lando.dist.ts",
        ".lando.upstream.yml",
        ".lando.yml",
        ".lando.local.yml",
        ".lando.user.yml",
      ] as const;
      for (const [order, file] of files.entries()) {
        await writeFile(
          join(dir, file),
          file.endsWith(".ts")
            ? `export default { name: "layer-${order}", lando: ">=${order}.0.0" };\n`
            : `name: layer-${order}\nlando: ">=${order}.0.0"\n`,
        );
      }
      process.chdir(dir);

      const resolved = await discoverCarrier(dir);

      expect(resolved.document.name).toBe("layer-5");
      expect(provenanceOf(resolved)?.versionConstraints).toEqual([
        { range: ">=0.0.0", source: join(dir, files[0]), layer: "base", order: 0 },
        { range: ">=1.0.0", source: join(dir, files[1]), layer: "dist", order: 1 },
        { range: ">=2.0.0", source: join(dir, files[2]), layer: "upstream", order: 2 },
        { range: ">=3.0.0", source: join(dir, files[3]), layer: "canonical", order: 3 },
        { range: ">=4.0.0", source: join(dir, files[4]), layer: "local", order: 4 },
        { range: ">=5.0.0", source: join(dir, files[5]), layer: "user", order: 5 },
      ]);
    });
  });

  test("skips missing optional layers", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: canonical\n");
      process.chdir(dir);
      expect((await discover()).name).toBe("canonical");
    });
  });

  test("resolves YAML anchors and merge keys while loading a root Landofile", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: anchored-app",
          "x-service-defaults: &service-defaults",
          "  type: node:22",
          "  environment:",
          "    MODE: shared",
          "primary: web",
          "services:",
          "  web:",
          "    <<: *service-defaults",
        ].join("\n"),
      );
      process.chdir(dir);

      const resolved = await discover();

      expect(resolved).toMatchObject({
        primary: "web",
        services: {
          web: {
            type: "node:22",
            environment: { MODE: "shared" },
          },
        },
      });
    });
  });

  test("discovers an app root from a noncanonical merge layer", async () => {
    await withTempCwd(async (dir) => {
      const appRoot = join(dir, "app");
      const nested = join(appRoot, "src", "nested");
      const layerPath = join(appRoot, ".lando.dist.yml");
      await mkdir(nested, { recursive: true });
      await writeFile(layerPath, "name: dist-only\n");
      process.chdir(nested);

      expect(await Effect.runPromise(findLandofilePath(nested))).toBe(layerPath);
      expect(await Effect.runPromise(findAppRoot(nested))).toBe(appRoot);
      expect((await discover()).name).toBe("dist-only");
    });
  });

  test("preserves nested include source while inheriting layer and order", async () => {
    await withTempCwd(async (dir) => {
      const fragmentPath = join(dir, "constraints.yml");
      await writeFile(fragmentPath, 'lando: ">=4.2"\n');
      await writeFile(
        join(dir, ".lando.local.yml"),
        ["includes:", "  - ./constraints.yml", 'lando: "<5"', ""].join("\n"),
      );
      await writeFile(join(dir, ".lando.yml"), "name: canonical\n");
      process.chdir(dir);

      const resolved = await discoverCarrier(dir);

      expect(provenanceOf(resolved)?.versionConstraints).toEqual([
        { range: ">=4.2", source: fragmentPath, layer: "local", order: 4 },
        { range: "<5", source: join(dir, ".lando.local.yml"), layer: "local", order: 4 },
      ]);
    });
  });

  test("rejects malformed lando ranges as LandofileParseError during load", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: bad\nlando: definitely-not-semver\n");
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") expect(failure.value).toBeInstanceOf(LandofileParseError);
      }
    });
  });

  test("fails when one layer contains both YAML and TypeScript forms", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: canonical\n");
      await writeFile(join(dir, ".lando.local.yml"), "name: yaml\n");
      await writeFile(join(dir, ".lando.local.ts"), 'export default { name: "ts" };\n');
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") expect(failure.value).toBeInstanceOf(LandofileFormConflictError);
      }
    });
  });
  test("discovers and parses a minimal Node and Postgres .lando.yml from a subdirectory", async () => {
    await withTempCwd(async (dir) => {
      await mkdir(join(dir, "apps", "myapp", "src"), { recursive: true });
      await writeFile(
        join(dir, "apps", "myapp", ".lando.yml"),
        [
          "name: myapp",
          "runtime: 4",
          "services:",
          "  web:",
          "    image: node:lts",
          "    ports:",
          "      - 3000:3000",
          "    environment:",
          "      NODE_ENV: development",
          "    volumes:",
          "      - ./src:/app",
          "    command: npm start",
          "    depends_on:",
          "      - db",
          "  db:",
          "    image: postgres:16",
          "    environment:",
          "      POSTGRES_PASSWORD: lando",
          "",
        ].join("\n"),
      );
      process.chdir(join(dir, "apps", "myapp", "src"));

      const landofile = await discover();

      expect(landofile.name).toBe("myapp");
      const web = landofile.services?.[ServiceName.make("web")];
      const db = landofile.services?.[ServiceName.make("db")];
      expect(web?.image).toBe("node:lts");
      expect(web?.ports).toEqual([{ target: 3000, published: 3000, protocol: "tcp" }]);
      expect(web?.environment).toEqual({ NODE_ENV: "development" });
      expect(web?.volumes).toEqual([
        { type: "bind", source: "./src", target: "/app", readOnly: false, createHostPath: true },
      ]);
      expect(web?.command).toBe("npm start");
      expect(web?.depends_on).toEqual([{ service: "db" }]);
      expect(db?.image).toBe("postgres:16");
      expect(db?.environment).toEqual({ POSTGRES_PASSWORD: "lando" });
    });
  });

  test("accepts remotes and sync as raw unresolved Landofile blocks", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "runtime: 4",
          "services:",
          "  appserver:",
          "    image: node:lts",
          "  db:",
          "    image: postgres:16",
          "remotes:",
          "  pantheon:",
          "    source: pantheon",
          "    site: site-id",
          "    token: secret:pantheon-token",
          "sync:",
          "  database:",
          "    service: db",
          "  files:",
          "    service: appserver",
          "    path: /app/web/sites/default/files",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();

      expect(landofile.remotes?.pantheon).toEqual({
        source: "pantheon",
        site: "site-id",
        token: "secret:pantheon-token",
      });
      expect(landofile.sync?.database?.service === "db").toBe(true);
      expect(landofile.sync?.files?.service === "appserver").toBe(true);
      expect(landofile.sync?.files?.path === "/app/web/sites/default/files").toBe(true);
    });
  });

  test("fails missing .lando.yml with searched paths in the message", async () => {
    await withTempCwd(async (dir) => {
      await mkdir(join(dir, "nested"), { recursive: true });
      process.chdir(join(dir, "nested"));

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileNotFoundError);
          if (error._tag === "LandofileNotFoundError") {
            expect(error.cwd).toBe(join(dir, "nested"));
            expect(error.message).toContain(`Searched from ${join(dir, "nested")} through`);
            expect(error.message).toContain("stopped at the filesystem root");
            expect(error.remediation).toContain("lando init");
          }
        }
      }
    });
  });

  test("fails malformed YAML with file path and line", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), ["name: myapp", "services", ""].join("\n"));
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileParseError);
          if (error._tag === "LandofileParseError") {
            expect(error.filePath).toBe(join(dir, ".lando.yml"));
            expect(error.line).toBe(2);
          }
        }
      }
    });
  });

  test("rejects Compose keys outside the supported subset with remediation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    type: compose",
          "    image: node:lts",
          "    unsupported: true",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileValidationError);
          if (error._tag === "LandofileValidationError") {
            expect(error.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
              "services.web.unsupported",
            );
            expect(error.message).toContain("unsupported Compose-subset keys");
            expect(error.remediation).toContain("providers.<provider-id>");
          }
        }
      }
    });
  });

  test("reports unknown-key remediation for non-compose service keys", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    type: node",
          "    image: node:lts",
          "    unsupported: true",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileValidationError);
          if (error._tag === "LandofileValidationError") {
            expect(error.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
              "services.web.unsupported",
            );
            expect(error.message).toContain("unknown keys");
            expect(error.message).not.toContain("unsupported Compose-subset keys");
            expect(error.message).not.toContain("Compose compatibility");
          }
        }
      }
    });
  });

  test("reports mixed remediation for compose and non-compose service keys", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    type: compose",
          "    image: node:lts",
          "    unsupported: true",
          "  appserver:",
          "    type: node",
          "    image: node:lts",
          "    unsupported: true",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileValidationError);
          if (error._tag === "LandofileValidationError") {
            expect(error.issues.map((issue) => formatValidationIssuePath(issue.path)).sort()).toEqual([
              "services.appserver.unsupported",
              "services.web.unsupported",
            ]);
            expect(error.message).toContain("unsupported service keys");
            expect(error.remediation).toContain("Compose compatibility is limited to the supported subset");
            expect(error.message).not.toContain("unsupported Compose-subset keys");
          }
        }
      }
    });
  });

  test("reports invalid-value remediation for compose service type errors", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        ["name: myapp", "services:", "  web:", "    type: compose", "    image: 123", ""].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileValidationError);
          if (error._tag === "LandofileValidationError") {
            expect(error.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
              "services.web.image",
            );
            expect(error.message).toContain("invalid values");
            expect(error.message).not.toContain("unsupported Compose-subset keys");
            expect(error.message).not.toContain("Compose compatibility");
          }
        }
      }
    });
  });

  test("reports path-scoped remediation when tls.cert omits its key", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    tls:",
          "      cert:",
          "        file: ./certs/web.crt",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error).toBeInstanceOf(LandofileValidationError);
          if (error._tag === "LandofileValidationError") {
            expect(error.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
              "services.web.tls.cert.key",
            );
            expect(error.remediation).toContain("Fix each listed value.");
          }
        }
      }
    });
  });
});

describe("LandofileService layer — numeric/boolean environment values", () => {
  test("coerces numeric and boolean environment values to strings", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    image: node:lts",
          "    environment:",
          "      PORT: 3000",
          "      DEBUG: true",
          "      NODE_ENV: development",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();

      const web = landofile.services?.[ServiceName.make("web")];
      expect(web?.environment).toEqual({ PORT: "3000", DEBUG: "true", NODE_ENV: "development" });
    });
  });
});

describe("LandofileService layer — numeric ports coercion (bugbot PR#28 finding 2)", () => {
  test("canonicalizes numeric and short-string port scalars in ports: list", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    image: node:lts",
          "    ports:",
          "      - 8080",
          "      - 9000:90",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();

      const web = landofile.services?.[ServiceName.make("web")];
      expect(web?.ports).toEqual([
        { target: 8080, protocol: "tcp" },
        { target: 90, published: 9000, protocol: "tcp" },
      ]);
    });
  });
});

describe("LandofileService layer — mounts, storage, and excludes (US-014)", () => {
  test("parses mounts: bind shorthand entries, volume object entries, and appMount.excludes patterns", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    image: node:lts",
          "    appMount:",
          "      target: /app",
          "      excludes:",
          "        - node_modules",
          "        - vendor",
          "    mounts:",
          "      - ./config:/etc/app:ro",
          "      - type: volume",
          "        source: shared-vol",
          "        target: /data",
          "    storage:",
          "      - /var/lib/cache",
          "      - store: scoped-vol",
          "        target: /scoped",
          "        scope: app",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();
      const web = landofile.services?.[ServiceName.make("web")];
      expect(web?.appMount).not.toBe(false);
      if (web?.appMount !== false) {
        expect(web?.appMount?.target).toBe("/app");
        expect(web?.appMount?.excludes).toEqual(["node_modules", "vendor"]);
      }
      expect(web?.mounts?.[0]).toBe("./config:/etc/app:ro");
      const volumeMount = web?.mounts?.[1];
      expect(typeof volumeMount).not.toBe("string");
      if (typeof volumeMount !== "string") {
        expect(volumeMount).toEqual({
          type: "volume",
          source: "shared-vol",
          target: "/data",
        });
      }
      const scopedStorage = web?.storage?.[1];
      expect(web?.storage?.[0]).toBe("/var/lib/cache");
      expect(typeof scopedStorage).not.toBe("string");
      if (typeof scopedStorage !== "string") {
        expect(scopedStorage).toEqual({
          store: "scoped-vol",
          target: "/scoped",
          scope: "app",
        });
      }
    });
  });
});

describe("LandofileService layer — reserved section rejection (US-014)", () => {
  const assertUnsupportedRejection = (error: unknown): void => {
    expect(error).toBeInstanceOf(LandofileValidationError);
    expect(error).toMatchObject({
      issues: [
        {
          path: ["services", "web", "environment", "APP_HOST"],
          source: expect.objectContaining({ path: ["services", "web", "environment", "APP_HOST"] }),
          message: expect.stringContaining('Unsupported shell parameter operator "."'),
        },
      ],
    });
  };

  test("resolves top-level `includes:` during layered discovery", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, "fragment.yml"), "services:\n  db:\n    image: postgres:16\n");
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "includes:",
          "  - ./fragment.yml",
          "services:",
          "  web:",
          "    image: node:lts",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.services?.[ServiceName.make("db")]?.image).toBe("postgres:16");
      }
    });
  });

  test("rejects configuration expressions ${...} as a located validation issue", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "services:",
          "  web:",
          "    image: node:lts",
          "    environment:",
          "      APP_HOST: ${env.HOST}",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") assertUnsupportedRejection(failure.value);
      }
    });
  });

  test("accepts top-level Compose `secrets:` through canonical discovery", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "secrets:",
          "  db_password:",
          "    file: ./.secrets/db",
          "services:",
          "  web:",
          "    image: node:lts",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.secrets?.db_password).toEqual({ file: "./.secrets/db" });
      }
    });
  });

  test.each([
    ["scalar", ["serviceDefaults:", "  env_file: ./.env.local"], ["./.env.local"]],
    [
      "list",
      ["serviceDefaults:", "  env_file:", "    - ./.env", "    - ./.env.local"],
      ["./.env", "./.env.local"],
    ],
  ] as const)("accepts serviceDefaults.env_file from %s input", async (_form, envFileLines, expected) => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        ["name: myapp", ...envFileLines, "services:", "  web:", "    image: node:lts", ""].join("\n"),
      );
      process.chdir(dir);

      const exit = await discoverExit();
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.serviceDefaults?.env_file).toEqual(expected);
      }
    });
  });
});

describe("LandofileService layer — tooling: parsing (US-017)", () => {
  test("parses tooling deprecation metadata without enabling runtime flag or arg definitions", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "tooling:",
          "  legacy:",
          "    cmd: legacy",
          "    deprecated:",
          "      since: 4.2.0",
          "      severity: warn",
          "      note: Use replacement tooling.",
          "    flags:",
          "      old-flag:",
          "        deprecated:",
          "          since: 4.2.0",
          "          severity: warn",
          "          note: Use --new-flag.",
          "    args:",
          "      oldArg:",
          "        deprecated:",
          "          since: 4.2.0",
          "          severity: warn",
          "          note: Use newArg.",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();

      expect(landofile.tooling?.legacy?.deprecated?.note).toBe("Use replacement tooling.");
      expect(landofile.tooling?.legacy?.flags?.["old-flag"]?.deprecated?.note).toBe("Use --new-flag.");
      expect(landofile.tooling?.legacy?.args?.oldArg?.deprecated?.note).toBe("Use newArg.");
    });
  });

  test("parses tooling tasks with cmds, service, description, and supported vars forms", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "tooling:",
          "  composer:",
          "    description: Run Composer in the appserver",
          "    service: appserver",
          "    cmd: composer",
          "  test:",
          "    description: Run the test suite",
          "    service: appserver",
          "    cmds:",
          "      - composer install",
          "      - phpunit",
          "    vars:",
          "      MODE: dev",
          "      COUNT: 3",
          "      DEBUG: true",
          "      ENV: development",
          "      SHA:",
          "        sh: git rev-parse HEAD",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();
      const composer = landofile.tooling?.composer;
      const t = landofile.tooling?.test;

      expect(composer?.description).toBe("Run Composer in the appserver");
      expect(composer?.service).toBe("appserver");
      expect(composer?.cmd).toBe("composer");

      expect(t?.service).toBe("appserver");
      expect(t?.cmds).toEqual(["composer install", "phpunit"]);
      expect(t?.vars?.MODE).toBe("dev");
      expect(t?.vars?.COUNT).toBe(3);
      expect(t?.vars?.DEBUG).toBe(true);
      expect(t?.vars?.ENV).toBe("development");
      expect(t?.vars?.SHA).toEqual({ sh: "git rev-parse HEAD" });
    });
  });
});

describe("LandofileService layer — tooling: unsupported-field rejection (US-017)", () => {
  const assertUnsupportedRejection = (error: unknown): void => {
    expect(error).toBeInstanceOf(NotImplementedError);
    if (!(error instanceof NotImplementedError)) return;
    expect(error._tag).toBe("NotImplementedError");
    expect(error.remediation).toContain("not supported");
  };

  const assertRejectsLandofile = async (content: ReadonlyArray<string>): Promise<void> => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), content.join("\n"));
      process.chdir(dir);

      const exit = await discoverExit();
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") assertUnsupportedRejection(failure.value);
      }
    });
  };

  test("loads tooling defaults and task env and dir fields", async () => {
    await withTempCwd(async (dir) => {
      // Given
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "toolingDefaults:",
          "  service: appserver",
          "  dir: /app",
          "  env:",
          "    APP_ENV: development",
          "  vars:",
          "    MODE: default",
          "tooling:",
          "  build:",
          "    cmd: make",
          "    dir: /app/frontend",
          "    env:",
          "      APP_ENV: test",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      // When
      const landofile = await discover();

      // Then
      expect(landofile.toolingDefaults).toEqual({
        service: "appserver",
        dir: PortablePath.make("/app"),
        env: { APP_ENV: "development" },
        vars: { MODE: "default" },
      });
      expect(landofile.tooling?.build?.dir).toBe(PortablePath.make("/app/frontend"));
      expect(landofile.tooling?.build?.env).toEqual({ APP_ENV: "test" });
    });
  });

  test("accepts a `kind: tooling` include and registers its namespaced tasks", async () => {
    await withTempCwd(async (dir) => {
      await mkdir(join(dir, "docs"), { recursive: true });
      await writeFile(
        join(dir, "docs", ".lando.tasks.yml"),
        ["tooling:", "  build:", "    service: node", "    cmd: bun run build", ""].join("\n"),
      );
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "includes:",
          "  - source: ./docs/.lando.tasks.yml",
          "    kind: tooling",
          "    namespace: docs",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      const landofile = await discover();

      expect(landofile.tooling?.["docs:build"]?.cmd).toBe("bun run build");
    });
  });

  test("accepts graduated top-level `events:`", async () => {
    await withTempCwd(async (dir) => {
      // Given
      await writeFile(
        join(dir, ".lando.yml"),
        ["name: myapp", "events:", "  post-start:", "    - task: db-wait", ""].join("\n"),
      );
      process.chdir(dir);

      // When
      const landofile = await discover();

      // Then
      expect(landofile.events).toEqual({ "post-start": [{ task: "db-wait" }] });
    });
  });

  test("accepts top-level `commandAliases:`", async () => {
    await withTempCwd(async (dir) => {
      // Given
      await writeFile(
        join(dir, ".lando.yml"),
        [
          "name: myapp",
          "commandAliases:",
          "  enabled: true",
          "  excludes:",
          "    - version",
          "  custom:",
          "    hi: app:greet",
          "",
        ].join("\n"),
      );
      process.chdir(dir);

      // When
      const landofile = await discover();

      // Then
      expect(landofile.commandAliases).toEqual({
        enabled: true,
        excludes: ["version"],
        custom: { hi: "app:greet" },
      });
    });
  });

  test("rejects per-task `deps:` field with remediation", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  build:",
      "    cmd: make",
      "    deps:",
      "      - assets",
      "",
    ]);
  });

  test("rejects per-task `engine:` field with remediation", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  echo:",
      "    cmd: echo hi",
      "    engine: host",
      "",
    ]);
  });

  test("rejects unsupported runtime tooling flag type metadata", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  echo:",
      "    cmd: echo hi",
      "    flags:",
      "      verbose:",
      "        type: boolean",
      "",
    ]);
  });

  test("rejects unsupported runtime tooling arg type metadata", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  echo:",
      "    cmd: echo hi",
      "    args:",
      "      target:",
      "        type: string",
      "",
    ]);
  });

  test("rejects unsafe `raw:` var form with remediation", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  run:",
      "    cmd: echo",
      "    vars:",
      "      X:",
      '        raw: "$(date)"',
      "",
    ]);
  });

  test("rejects step-object `cmds[].task` entry with remediation (not silent schema error)", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  build:",
      "    cmds:",
      "      - task: assets",
      "",
    ]);
  });

  test("rejects step-object `cmds[].command` entry with remediation", async () => {
    await assertRejectsLandofile([
      "name: myapp",
      "tooling:",
      "  build:",
      "    cmds:",
      "      - command: app:start",
      "",
    ]);
  });
});
