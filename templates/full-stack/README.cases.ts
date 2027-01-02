import { expect } from "bun:test";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

const runIn = (context: ScenarioContext, cwd: string) =>
  Effect.fnUntraced(function* (exit: number, ...args: string[]) {
    const { exitCode, stdout, stderr } = yield* context.runCli(["lando", ...args, "--format=json"], {
      cwd,
      env: { LANDO_PROVIDER: "disabled" },
    });
    expect(exitCode, stdout + stderr).toBe(exit);
    const envelope = JSON.parse(stdout);
    return exit === 0 ? envelope.result : envelope.error;
  });

export const cases: readonly GuideCase[] = [
  {
    id: "preview-and-compose",
    reason: "Compare preview and apply against the authored workspace, then compose Redis and Mailpit",
    tags: ["template", "full-stack"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const starter = join(context.testDir, "workspace");
        const name = "named-workspace";
        const run = runIn(context, context.testDir);
        const runInStarter = runIn(context, starter);
        const args = ["create", "full-stack", starter, "--name", name, "--yes"];
        const planned = yield* run(0, ...args, "--dry-run");
        expect(planned).toMatchObject({
          status: "planned",
          source: { kind: "bundled" },
          template: { id: "full-stack" },
        });
        yield* Effect.promise(async () => {
          await expect(lstat(starter)).rejects.toMatchObject({ code: "ENOENT" });
        });

        const applied = yield* run(0, ...args);
        expect(applied).toMatchObject({ status: "created", consent: "exempt", started: false });
        // Only the preview includes the added lines.
        expect(applied.files).toEqual(
          planned.files.map(({ added: _, ...file }: Record<string, unknown>) => file),
        );

        const payloads = [
          "apps/api/package.json",
          "apps/api/server.js",
          "apps/web/index.html",
          "apps/web/package.json",
          "apps/web/server.js",
          "package.json",
        ];
        const landofiles = [".lando.yml", `.lando/${name}.yml`];

        yield* Effect.promise(async () => {
          expect(applied.files.map(({ path }: { path: string }) => path).sort()).toEqual([
            ...landofiles,
            ...payloads,
          ]);
          const manifest = async (path: string) => JSON.parse(await readFile(join(starter, path), "utf8"));
          expect(await manifest("package.json")).toEqual({ private: true, workspaces: ["apps/*"] });
          for (const workspace of ["api", "web"]) {
            expect(await manifest(`apps/${workspace}/package.json`)).toEqual({
              name: workspace,
              private: true,
              type: "module",
            });
          }
          for (const { path, action, digest } of applied.files) {
            const bytes = await readFile(join(starter, path));
            expect(sha256Hex(bytes), path).toBe(digest);
            if (landofiles.includes(path)) {
              expect(action).toBe("render");
              continue;
            }
            expect(action, path).toBe("copy");
            expect(bytes, path).toEqual(await readFile(new URL(`./files/${path}`, import.meta.url)));
          }
        });

        const { landofile: before } = yield* runInStarter(0, "app:config");
        expect(before).toMatchObject({
          name,
          services: {
            web: {
              type: "node:22",
              packageRoot: "apps/web",
              command: ["node", "/app/apps/web/server.js"],
              environment: { API_URL: "http://api:3000" },
              depends_on: ["api"],
              routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
            },
            api: {
              type: "node:22",
              packageRoot: "apps/api",
              command: ["node", "/app/apps/api/server.js"],
            },
          },
        });
        expect(before.services.web).not.toHaveProperty("volumes");
        expect(before.services.api).not.toHaveProperty("volumes");

        yield* runInStarter(0, "create", "redis", "--add", "--service", "api", "--yes");
        yield* runInStarter(0, "create", "mailpit", "--add", "--yes");
        const { landofile: after } = yield* runInStarter(0, "app:config");
        expect(after.services.web).toEqual(before.services.web);
        expect(after.services.api).toEqual({
          ...before.services.api,
          environment: { REDIS_URL: "redis://redis:6379" },
          depends_on: ["redis"],
        });
        expect(after.services.redis).toEqual({ type: "redis" });
        expect(after.services.mailpit).toEqual({ type: "mailpit" });
        yield* Effect.promise(async () => {
          for (const { path, digest } of applied.files) {
            if (path === ".lando.yml") continue;
            const bytes = await readFile(join(starter, path));
            expect(sha256Hex(bytes), path).toBe(digest);
          }
        });
      }),
  },
  {
    id: "preserve-existing-checkout",
    reason: "Refuse a non-empty destination before replacing authored workspace files",
    tags: ["template", "full-stack"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const checkout = join(context.testDir, "checkout");
        const manifest = '{"name":"authored","private":true}\n';
        const api = 'console.log("Authored API");\n';
        yield* Effect.promise(async () => {
          await mkdir(join(checkout, "apps/api"), { recursive: true });
          await writeFile(join(checkout, "package.json"), manifest);
          await writeFile(join(checkout, "apps/api/server.js"), api);
        });

        const run = runIn(context, context.testDir);
        const refused = yield* run(1, "create", "full-stack", checkout, "--yes");
        expect(refused).toMatchObject({ _tag: "TemplateTargetError" });
        yield* Effect.promise(async () => {
          expect((await readdir(checkout, { recursive: true })).sort()).toEqual([
            "apps",
            join("apps", "api"),
            join("apps", "api", "server.js"),
            "package.json",
          ]);
          expect(await readFile(join(checkout, "package.json"), "utf8")).toBe(manifest);
          expect(await readFile(join(checkout, "apps/api/server.js"), "utf8")).toBe(api);
        });
      }),
  },
];
