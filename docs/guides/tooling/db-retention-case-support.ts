import { expect } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { SNAPSHOT_INFO_VERSION, appIdentityKey } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

export const interruptedGcRetention: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const app = yield* context.fixtures.use("one-db");
    const run = Effect.fnUntraced(function* (command: string) {
      const result = yield* context.runCli(`lando ${command} --format=json`);
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      return decode(result.stdout).result;
    });
    yield* Effect.promise(async () => {
      const root = await realpath(app);
      const ownerKey = appIdentityKey("owner", root);
      const dataRoot = join(await realpath(context.testDir), "host", "data");
      const paths = makeLandoPaths({ userDataRoot: dataRoot });
      const store = { app: "one-db", store: "database" };
      const directory = join(paths.ownerSnapshotsDir(ownerKey), store.store);
      const checkpoints = join(paths.checkpointsDir, ownerKey);
      await mkdir(directory, { recursive: true });
      await mkdir(checkpoints, { recursive: true });
      const snapshots = [{ ownerKey, store, id: "held" }];
      await writeFile(
        join(checkpoints, "apps-gc.json"),
        JSON.stringify({
          version: 1,
          data: { root, dataRoot, checkpoints: [], snapshots },
        }),
      );
      for (const [index, id] of ["old", "new", "held"].entries()) {
        const data = {
          id,
          owner: { ownerKey, appRoot: root },
          store,
          sizeBytes: 7,
          digest: id,
          createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
          metadata: {
            service: "database",
            family: "mysql",
            volumeInstanceId: "volume",
            imageIdentity: "mysql-image",
            recoveryReason: "manual",
          },
        };
        await writeFile(
          join(directory, `${id}.json`),
          JSON.stringify({ version: SNAPSHOT_INFO_VERSION, data }),
        );
        await writeFile(join(directory, `${id}.tar`), "payload");
      }
    });
    const prune = "db:snapshots:prune --from-path . --keep-latest 1";
    expect(yield* run(`${prune} --preview`)).toMatchObject({ pruneCandidates: ["old"] });
    expect(yield* run(`${prune} --yes`)).toMatchObject({ prunedSnapshotIds: ["old"] });
    expect(yield* run("db:snapshots --from-path .")).toMatchObject({
      snapshots: [{ id: "new" }, { id: "held" }],
    });
  });
