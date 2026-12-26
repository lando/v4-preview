import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveDesiredAppTarget } from "@lando/engine/landofile/app-resolution";
import { previewStoragePrune } from "@lando/engine/operations/storage-prune";
import { previewAppStorageReset, resetAppStorage } from "@lando/engine/operations/storage-reset-app";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { resolveApp } from "../../../src/app/resolve";
import { atApp, storageTestApp } from "../../_support/storage-reset-cli";

test("reviewed reset reopens the selected file and observational prune preview sees its edits", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* storageTestApp;
        const name = "selected.yml";
        const file = join(f.root, name);
        yield* Effect.promise(() => Bun.write(file, f.landofile));
        yield* atApp(
          f,
          Effect.gen(function* () {
            const target = {
              ...(yield* resolveDesiredAppTarget("live", "create")),
              source: { kind: "file", name } as const,
            };
            const handle = yield* resolveApp({ landofile: AbsolutePath.make(file) });
            yield* handle.start();
            const request = { services: [ServiceName.make("db")], scope: { kind: "service" } } as const;
            const reviewed = yield* previewAppStorageReset(request, target);
            yield* Effect.promise(() => Bun.write(f.file, "name: storage-fixture\nservices: {}\n"));
            const reset = yield* resetAppStorage(request, target, undefined, { reviewed });
            expect(reset.storage.reset.map((s) => s.previous)).toContain("removed");
            yield* Effect.promise(() => Bun.write(f.file, f.landofile));
            yield* Effect.promise(() =>
              Bun.write(
                file,
                f.landofile.replace("  db:\n    type: mysql\n    depends_on:\n      - base\n", ""),
              ),
            );
            const preview = yield* previewStoragePrune(target);
            expect(preview.volumes).toMatchObject(
              ["db", "db"].map((service) => ({
                approval: expect.any(String),
                usage: { kind: "removed-service", containers: [{ service }] },
              })),
            );
          }),
        );
      }),
    ),
  ));

test("a retained handle lists edits to its selected file and never prunes from the sibling default", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* storageTestApp;
        const selected = join(f.root, "selected.yml");
        yield* Effect.promise(() => Bun.write(selected, f.landofile));
        yield* Effect.promise(() => Bun.write(f.file, "name: storage-fixture\nservices: {}\n"));
        yield* atApp(
          f,
          Effect.gen(function* () {
            const app = yield* resolveApp({ landofile: AbsolutePath.make(selected) });
            yield* app.start();
            yield* app.storage.reset({ services: [ServiceName.make("db")], scope: { kind: "service" } });
            expect(yield* app.storage.prune()).toMatchObject({
              removed: [],
              containersRemoved: [],
              skipped: [],
            });
            yield* Effect.promise(() => Bun.write(selected, f.landofile.replace(/ {2}files:[\s\S]*$/u, "")));
            const mounts = (yield* app.storage.list()).stores.flatMap((s) => s.mounts.map((m) => m.service));
            expect(mounts).toContain("db");
            expect(mounts).not.toContain("files");
            yield* Effect.promise(() => rm(selected));
            const failure = yield* Effect.flip(app.storage.prune());
            expect(failure._tag).toMatch(/Landofile|AppResolve/);
          }),
        );
      }),
    ),
  ));

test("an explicitly selected standard layer cannot be replaced by a surviving sibling", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* storageTestApp;
        const selected = join(f.root, ".lando.local.yml");
        yield* Effect.promise(() => Bun.write(selected, "services: {}\n"));
        yield* atApp(
          f,
          Effect.gen(function* () {
            const app = yield* resolveApp({ landofile: AbsolutePath.make(selected) });
            const before = yield* app.storage.list();
            expect(before.stores.length).toBeGreaterThan(0);
            yield* Effect.promise(() => rm(selected));
            const failure = yield* Effect.flip(app.storage.list());
            expect(failure._tag).toBe("AppResolveError");
          }),
        );
      }),
    ),
  ));
