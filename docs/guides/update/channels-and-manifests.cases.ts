import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case";

export const cases: readonly GuideCase[] = [
  {
    id: "rollback-does-not-resolve-an-update-channel",
    reason: "Preview and restore a local build without contacting the update server.",
    tags: ["update", "rollback"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: (context) =>
      Effect.gen(function* () {
        const data = join(context.testDir, "rollback-data");
        const live = join(data, "bin", "lando");
        const install = join(data, "bin", ".lando-install");
        const record = join(data, "install", "record.json");
        const builds = ["4.0.2", "4.0.1"].map((version) => {
          const bytes = `#!/bin/sh\nprintf '${version}\\n'\n`;
          return {
            bytes,
            version,
            sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
            size: bytes.length,
          };
        });
        const [current, previous] = builds;
        if (current === undefined || previous === undefined) throw new Error("Missing fixture builds.");
        const recordText = JSON.stringify({
          version: 1,
          data: {
            executable: { path: live, builds: builds.map(({ bytes: _, ...build }) => build) },
            shellProfiles: [],
          },
        });
        yield* Effect.promise(async () => {
          await mkdir(install, { recursive: true, mode: 0o700 });
          await mkdir(dirname(record), { recursive: true });
          await writeFile(record, recordText);
          await writeFile(live, current.bytes, { mode: 0o755 });
          await writeFile(join(install, previous.sha256), previous.bytes, { mode: 0o755 });
        });
        const isolated = { env: { LANDO_USER_DATA_ROOT: data } };
        const flags = ["update", "--rollback", "--format=json"];
        const preview = yield* context.runCli([...flags, "--dry-run"], isolated);
        expect(preview.exitCode).toBe(0);
        expect(JSON.parse(preview.stdout)).toMatchObject({
          ok: true,
          result: { updatedCore: false, fromVersion: "4.0.2", toVersion: "4.0.1" },
        });
        expect(yield* Effect.promise(() => Bun.file(record).text())).toBe(recordText);
        const applied = yield* context.runCli(flags, isolated);
        expect(applied.exitCode).toBe(0);
        expect(JSON.parse(applied.stdout)).toMatchObject({
          ok: true,
          result: { updatedCore: true, fromVersion: "4.0.2", toVersion: "4.0.1" },
        });
        expect(yield* Effect.promise(() => Bun.file(live).text())).toBe(previous.bytes);
        for (const incompatible of [
          "--channel=stable",
          "--only=core",
          `--trust-git=fixture@${"a".repeat(40)}`,
        ]) {
          const invalid = yield* context.runCli([...flags, incompatible], isolated);
          expect(invalid.exitCode).toBe(2);
          expect(JSON.parse(invalid.stdout)).toMatchObject({
            ok: false,
            error: { _tag: "CommandInputValidationError" },
          });
        }
      }),
  },
];
