import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLandofile } from "@lando/landofile/parser";

import { GlobalAppError, GlobalDistConflictError, GlobalLandofilePathConflictError } from "@lando/sdk/errors";
import { AbsolutePath, LandofileShape } from "@lando/sdk/schema";
import { FileSystem, GlobalAppService } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import * as GlobalAppServiceLayer from "../../src/global-app/service.ts";
import * as LandoConfigService from "../../src/services/config.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const globalAppLayer = GlobalAppServiceLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(LandoConfigService.layer, BunFileSystem.layer)),
);

const withTempRoots = async <T>(run: (dataRoot: string) => Promise<T>): Promise<T> => {
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-app-data-"));
  const confRoot = await mkdtemp(join(tmpdir(), "lando-global-app-conf-"));
  const previousData = process.env.LANDO_USER_DATA_ROOT;
  const previousConf = process.env.LANDO_USER_CONF_ROOT;
  try {
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    process.env.LANDO_USER_CONF_ROOT = confRoot;
    return await run(dataRoot);
  } finally {
    if (previousData === undefined) delete process.env.LANDO_USER_DATA_ROOT;
    else process.env.LANDO_USER_DATA_ROOT = previousData;
    if (previousConf === undefined) delete process.env.LANDO_USER_CONF_ROOT;
    else process.env.LANDO_USER_CONF_ROOT = previousConf;
    await rm(dataRoot, { recursive: true, force: true });
    await rm(confRoot, { recursive: true, force: true });
  }
};

const bunFileSystem = Effect.runSync(FileSystem.pipe(Effect.provide(BunFileSystem.layer)));

// Runs `change` right after the service's step `method` on `path`, standing in for an editor that
// ignores Lando's locks and saves between the service's read and its write.
const serviceWithChangeAfter = (
  root: string,
  method: "lstat" | "mkdir",
  path: string,
  change: () => Promise<void>,
) => {
  const after = <A, E>(target: string, step: Effect.Effect<A, E>) =>
    target === path ? step.pipe(Effect.ensuring(Effect.promise(change))) : step;
  return GlobalAppServiceLayer.makeGlobalAppServiceForRoot(
    Effect.succeed(AbsolutePath.make(root)),
    method === "lstat"
      ? { ...bunFileSystem, lstat: (target) => after(target, bunFileSystem.lstat(target)) }
      : { ...bunFileSystem, mkdir: (target) => after(target, bunFileSystem.mkdir(target)) },
  );
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (Exit.isSuccess(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  return failure._tag === "Some" ? failure.value : undefined;
};

const parseGeneratedLandofile = (content: string) =>
  Effect.runPromise(parseLandofile({ file: ".lando.dist.yml", content, cwd: "/tmp" }));

describe("GlobalAppServiceLayer.layer", () => {
  test("does not seed YAML beside a canonical TypeScript Landofile", async () => {
    await withTempRoots(async (dataRoot) => {
      const root = join(dataRoot, "global");
      await mkdir(root, { recursive: true });
      const typescript = join(root, ".lando.ts");
      await writeFile(typescript, 'export default { lando: "^4" };\n');
      const result = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.ensureUserLandofile).pipe(
          Effect.provide(globalAppLayer),
        ),
      );
      expect(result).toEqual({ path: AbsolutePath.make(typescript), created: false });
      expect(await Bun.file(join(root, ".lando.yml")).exists()).toBe(false);
    });
  });
  test("exposes the reserved global id", async () => {
    const id = await Effect.runPromise(
      Effect.map(GlobalAppService, (service) => service.id).pipe(Effect.provide(globalAppLayer)),
    );

    expect(id).toBe("global");
  });

  test("resolves the global app root under the user data root", async () => {
    await withTempRoots(async (dataRoot) => {
      const root = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.root).pipe(Effect.provide(globalAppLayer)),
      );

      expect(root).toBe(AbsolutePath.make(join(dataRoot, "global")));
    });
  });

  test("ensureRoot creates the global app directory idempotently", async () => {
    await withTempRoots(async (dataRoot) => {
      const expectedRoot = join(dataRoot, "global");

      const ensure = Effect.scoped(Effect.flatMap(GlobalAppService, (service) => service.ensureRoot)).pipe(
        Effect.provide(globalAppLayer),
      );

      await Effect.runPromise(ensure);
      expect((await stat(expectedRoot)).isDirectory()).toBe(true);

      await Effect.runPromise(ensure);
      expect((await stat(expectedRoot)).isDirectory()).toBe(true);
    });
  });

  test("regenerateDist creates a parser-valid dist file and reruns unchanged", async () => {
    await withTempRoots(async () => {
      const first = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.regenerateDist()).pipe(
          Effect.provide(globalAppLayer),
        ),
      );
      const firstContent = await readFile(first.path, "utf8");
      const parsed = await parseGeneratedLandofile(firstContent);

      expect(first.status).toBe("created");
      expect(first.serviceIds).toEqual([]);
      expect(parsed).toEqual({ name: "global", services: {} });
      expect(Schema.decodeUnknownSync(LandofileShape)(parsed).name).toBe("global");

      const second = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.regenerateDist()).pipe(
          Effect.provide(globalAppLayer),
        ),
      );

      expect(second.status).toBe("unchanged");
      expect(await readFile(second.path, "utf8")).toBe(firstContent);
    });
  });

  test("regenerateDist rejects a foreign dist file with tagged remediation", async () => {
    await withTempRoots(async (dataRoot) => {
      const root = join(dataRoot, "global");
      const distPath = join(root, ".lando.dist.yml");
      await mkdir(root, { recursive: true });
      await writeFile(distPath, "name: someone-else\n");

      const exit = await Effect.runPromiseExit(
        Effect.flatMap(GlobalAppService, (service) => service.regenerateDist()).pipe(
          Effect.provide(globalAppLayer),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(GlobalDistConflictError);
          if (failure.value instanceof GlobalDistConflictError) {
            expect(failure.value.reason).toBe("foreign-file");
            expect(failure.value.path).toBe(distPath);
            expect(failure.value.remediation).toContain(".lando.dist.yml");
          }
        }
      }
    });
  });

  test("regenerateDist rejects manual edits to the generated body", async () => {
    await withTempRoots(async () => {
      const created = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.regenerateDist()).pipe(
          Effect.provide(globalAppLayer),
        ),
      );
      await writeFile(
        created.path,
        (await readFile(created.path, "utf8")).replace("name: global", "name: global\nrecipe: hacked"),
      );

      const exit = await Effect.runPromiseExit(
        Effect.flatMap(GlobalAppService, (service) => service.regenerateDist()).pipe(
          Effect.provide(globalAppLayer),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(GlobalDistConflictError);
          if (failure.value instanceof GlobalDistConflictError) {
            expect(failure.value.reason).toBe("manual-edit");
            expect(failure.value.remediation).toContain("move changes");
          }
        }
      }
    });
  });

  test("regenerateDist emits service contributions that parse and validate", async () => {
    await withTempRoots(async () => {
      const result = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) =>
          service.regenerateDist({
            services: {
              traefik: {
                image: "traefik:v3",
                ports: [
                  { target: 80, published: 80, protocol: "tcp" },
                  { target: 443, published: 443, protocol: "tcp" },
                ],
                environment: { LANDO_GLOBAL: "true" },
              },
            },
          }),
        ).pipe(Effect.provide(globalAppLayer)),
      );
      const parsed = (await parseGeneratedLandofile(await readFile(result.path, "utf8"))) as Record<
        string,
        unknown
      >;
      const services = parsed.services as Record<
        string,
        {
          readonly image?: string;
          readonly ports?: ReadonlyArray<{
            readonly target: number;
            readonly published?: number;
            readonly protocol?: "tcp" | "udp";
          }>;
        }
      >;

      expect(result.serviceIds).toEqual(["traefik"]);
      expect(services.traefik?.image).toBe("traefik:v3");
      expect(services.traefik?.ports).toEqual([
        { target: 80, published: 80, protocol: "tcp" },
        { target: 443, published: 443, protocol: "tcp" },
      ]);
      expect(Schema.decodeUnknownSync(LandofileShape)(parsed).name).toBe("global");
    });
  });

  test("regenerateDist materializes bind-mount sources for string-form mounts", async () => {
    await withTempRoots(async (dataRoot) => {
      // Given a global service authoring a Traefik dynamic-config string-form mount
      const result = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) =>
          service.regenerateDist({
            services: {
              traefik: {
                image: "traefik:v3",
                mounts: ["./proxy-traefik/dynamic:/etc/traefik/dynamic:ro"],
              },
            },
          }),
        ).pipe(Effect.provide(globalAppLayer)),
      );

      // Then the string-form bind source is created under the global root
      expect(result.serviceIds).toEqual(["traefik"]);
      const sourceDir = join(dataRoot, "global", "proxy-traefik", "dynamic");
      expect((await stat(sourceDir)).isDirectory()).toBe(true);
    });
  });

  test("regenerateDist skips home-relative and strict bind sources while creating ordinary sources", async () => {
    await withTempRoots(async (dataRoot) => {
      // Given user-owned home mounts alongside Lando-owned bind sources.
      const absoluteSource = join(dataRoot, "absolute-bind");
      const strictSource = join(dataRoot, "strict-bind");
      // When the global dist materializes bind sources.
      await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) =>
          service.regenerateDist({
            services: {
              "ssh-agent": {
                image: "alpine:3.20",
                mounts: [
                  { type: "bind", source: "~/.ssh", target: "/root/.ssh", readOnly: true },
                  "~:/home/user:ro",
                  { type: "bind", source: "./relative-bind", target: "/relative", readOnly: false },
                  { type: "bind", source: absoluteSource, target: "/absolute", readOnly: false },
                  { type: "bind", source: strictSource, target: "/strict", createHostPath: false },
                  "~foo:/other:ro",
                ],
              },
            },
          }),
        ).pipe(Effect.provide(globalAppLayer)),
      );
      // Then no literal home directory appears and other source forms retain their behavior.
      const root = join(dataRoot, "global");
      expect(await readdir(root)).not.toContain("~");
      expect((await stat(join(root, "relative-bind"))).isDirectory()).toBe(true);
      expect((await stat(absoluteSource)).isDirectory()).toBe(true);
      await expect(stat(strictSource)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(join(root, "~foo"))).isDirectory()).toBe(true);
    });
  });

  test("ensureUserLandofile creates a comment-only overlay once and preserves edits", async () => {
    await withTempRoots(async () => {
      const first = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.ensureUserLandofile).pipe(
          Effect.provide(globalAppLayer),
        ),
      );
      const initialContent = await readFile(first.path, "utf8");
      const parsed = await parseGeneratedLandofile(initialContent);

      expect(first.created).toBe(true);
      expect(parsed).toEqual({});

      const edited = `${initialContent}\nname: customized-global\n`;
      await writeFile(first.path, edited);

      const second = await Effect.runPromise(
        Effect.flatMap(GlobalAppService, (service) => service.ensureUserLandofile).pipe(
          Effect.provide(globalAppLayer),
        ),
      );

      expect(second.created).toBe(false);
      expect(await readFile(first.path, "utf8")).toBe(edited);
    });
  });

  test("ensureUserLandofile rejects a directory at .lando.yml", async () => {
    await withTempRoots(async (dataRoot) => {
      const userPath = join(dataRoot, "global", ".lando.yml");
      await mkdir(userPath, { recursive: true });

      const exit = await Effect.runPromiseExit(
        Effect.flatMap(GlobalAppService, (service) => service.ensureUserLandofile).pipe(
          Effect.provide(globalAppLayer),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(GlobalLandofilePathConflictError);
          if (failure.value instanceof GlobalLandofilePathConflictError) {
            expect(failure.value.expected).toBe("file");
            expect(failure.value.actual).toBe("directory");
            expect(failure.value.path).toBe(userPath);
          }
        }
      }
    });
  });

  describe("when another program writes between the read and the write", () => {
    const withGlobalRoot = (run: (root: string) => Promise<void>) =>
      withTempRoots(async (dataRoot) => {
        const root = join(dataRoot, "global");
        await mkdir(root, { recursive: true });
        await run(root);
      });
    const traefik = (image: string) => ({ traefik: { image } });

    test("ensureUserLandofile keeps a .lando.yml saved after its missing check", async () => {
      await withGlobalRoot(async (root) => {
        const userPath = join(root, ".lando.yml");
        const service = serviceWithChangeAfter(root, "lstat", userPath, () =>
          writeFile(userPath, "name: mine\n"),
        );

        const result = await Effect.runPromise(service.ensureUserLandofile);

        expect(result).toEqual({ path: AbsolutePath.make(userPath), created: false });
        expect(await readFile(userPath, "utf8")).toBe("name: mine\n");
      });
    });

    test("regenerateDist refuses a foreign dist that appears after it read none", async () => {
      await withGlobalRoot(async (root) => {
        const distPath = join(root, ".lando.dist.yml");
        const service = serviceWithChangeAfter(root, "mkdir", root, () =>
          writeFile(distPath, "name: someone-else\n"),
        );

        const failure = failureOf(await Effect.runPromiseExit(service.regenerateDist()));

        expect(failure).toBeInstanceOf(GlobalDistConflictError);
        expect(failure instanceof GlobalDistConflictError && failure.reason).toBe("foreign-file");
        expect(await readFile(distPath, "utf8")).toBe("name: someone-else\n");
      });
    });

    test("regenerateDist refuses a manual edit made after it validated the dist", async () => {
      await withGlobalRoot(async (root) => {
        const distPath = join(root, ".lando.dist.yml");
        const edited = GlobalAppServiceLayer.renderGlobalDist({}).replace(
          "name: global",
          "name: global\nrecipe: hacked",
        );
        await writeFile(distPath, GlobalAppServiceLayer.renderGlobalDist({}));
        const service = serviceWithChangeAfter(root, "mkdir", root, () => writeFile(distPath, edited));

        const failure = failureOf(
          await Effect.runPromiseExit(service.regenerateDist({ services: traefik("traefik:v3") })),
        );

        expect(failure).toBeInstanceOf(GlobalDistConflictError);
        expect(failure instanceof GlobalDistConflictError && failure.reason).toBe("manual-edit");
        expect(await readFile(distPath, "utf8")).toBe(edited);
      });
    });

    test("regenerateDist leaves an equal Lando-generated dist that appears after it read none", async () => {
      await withGlobalRoot(async (root) => {
        const distPath = join(root, ".lando.dist.yml");
        const service = serviceWithChangeAfter(root, "mkdir", root, () =>
          writeFile(distPath, GlobalAppServiceLayer.renderGlobalDist({})),
        );

        const result = await Effect.runPromise(service.regenerateDist());

        expect(result.status).toBe("unchanged");
        expect(await readFile(distPath, "utf8")).toBe(GlobalAppServiceLayer.renderGlobalDist({}));
      });
    });

    test.each(["live", "dangling"] as const)(
      "regenerateDist refuses a %s symlink at the dist path and leaves it",
      async (kind) => {
        await withGlobalRoot(async (root) => {
          const distPath = join(root, ".lando.dist.yml");
          const target = join(root, "elsewhere.yml");
          if (kind === "live") await writeFile(target, GlobalAppServiceLayer.renderGlobalDist({}));
          await symlink(target, distPath);
          const service = GlobalAppServiceLayer.makeGlobalAppServiceForRoot(
            Effect.succeed(AbsolutePath.make(root)),
            bunFileSystem,
          );

          const failure = failureOf(await Effect.runPromiseExit(service.regenerateDist()));

          expect(failure).toBeInstanceOf(GlobalDistConflictError);
          expect(failure instanceof GlobalDistConflictError && failure.reason).toBe("foreign-file");
          expect((await lstat(distPath)).isSymbolicLink()).toBe(true);
        });
      },
    );

    test("regenerateDist fails instead of overwriting a dist that keeps changing", async () => {
      await withGlobalRoot(async (root) => {
        const distPath = join(root, ".lando.dist.yml");
        await writeFile(distPath, GlobalAppServiceLayer.renderGlobalDist({}));
        let generation = 0;
        const latest = () => GlobalAppServiceLayer.renderGlobalDist(traefik(`traefik:v${generation}`));
        const service = serviceWithChangeAfter(root, "mkdir", root, async () => {
          generation += 1;
          await writeFile(distPath, latest());
        });

        const failure = failureOf(
          await Effect.runPromiseExit(service.regenerateDist({ services: traefik("traefik:v3") })),
        );

        expect(failure).toBeInstanceOf(GlobalAppError);
        expect(failure instanceof GlobalAppError && failure.operation).toBe("regenerateDist");
        expect(await readFile(distPath, "utf8")).toBe(latest());
      });
    });
  });
});
