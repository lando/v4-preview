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
];
