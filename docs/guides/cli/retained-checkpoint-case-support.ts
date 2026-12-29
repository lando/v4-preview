import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";

export const retainedCheckpoint = (testDir: string) =>
  Effect.promise(async () => {
    const paths = makeLandoPaths({ userDataRoot: join(testDir, "host", "data") });
    const root = join(await realpath(testDir), "deleted");
    const ownerKey = appIdentityKey("owner", root);
    const directory = join(paths.checkpointsDir, ownerKey);
    const id = randomUUID();
    const file = join(directory, `${id}.json`);
    const handle = { ownerKey, id: randomUUID(), store: { app: "shop", store: "db" } };
    const data = {
      id,
      owner: { appRoot: root, ownerKey },
      dataName: "shop",
      createdAt: "2026-01-01T00:00:00.000Z",
      recoveryReason: "manual",
      members: [{ service: "database", store: "db", handle }],
    };
    await mkdir(directory, { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, data }), { mode: 0o600 });
    return { root, file, id };
  });
