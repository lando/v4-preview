import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/core/paths";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "preview-preserves-another-installation",
    reason: "A shared config folder may also hold installation data unrelated to the purge.",
    tags: ["uninstall"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const env = {
          HOME: context.testDir,
          USERPROFILE: context.testDir,
          LOCALAPPDATA: join(context.testDir, "local-app-data"),
          XDG_DATA_HOME: join(context.testDir, "xdg-data"),
          LANDO_USER_DATA_ROOT: undefined,
        };
        const fallback = makeLandoPaths({ env, sources: { user: false, env: true } });
        const configRoot = fallback.roots.userDataRoot;
        const config = makeLandoPaths({
          env,
          userConfRoot: configRoot,
          sources: { user: false, env: true },
        }).configFile;
        yield* Effect.promise(async () => {
          await mkdir(fallback.globalAppRoot, { recursive: true });
          await writeFile(config, `userDataRoot: ${JSON.stringify(join(context.testDir, "selected"))}\n`);
        });
        const result = yield* context.runCli("lando uninstall --purge --dry-run --format=json", {
          env: { ...env, LANDO_USER_CONF_ROOT: configRoot },
        });
        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          result: {
            steps: expect.arrayContaining([
              expect.objectContaining({ id: "user-conf-root", status: "manual", target: configRoot }),
            ]),
          },
        });
      }),
  },
  {
    id: "browser-undo-without-record",
    reason: "Naming the browser trust undo must preview cleanly when Lando recorded no browser change.",
    tags: ["uninstall"],
    layer: "scenario",
    platforms: ["linux"],
    run: (context) =>
      Effect.gen(function* () {
        const child = yield* context.startCli(
          "lando uninstall --purge --undo ca-mkcert:trust-browsers --dry-run --format=json",
        );
        const result = yield* child.result;
        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          result: {
            dryRun: true,
            steps: expect.arrayContaining([
              expect.objectContaining({ id: "ca-mkcert:trust-browsers", status: "skipped" }),
            ]),
          },
        });
      }),
  },
  {
    id: "browser-undo-rerun",
    reason: "A declined purge must not suggest a rerun that drops the requested trust removal.",
    tags: ["uninstall"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const child = yield* context.startCli(
          "lando uninstall --purge --undo ca-mkcert:trust-browsers --undo all --format=text --renderer=plain",
        );
        const result = yield* child.result;
        expect(result.exitCode).toBe(1);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          "lando uninstall --purge --yes --undo ca-mkcert:trust-browsers --undo all",
        );
      }),
  },
];
