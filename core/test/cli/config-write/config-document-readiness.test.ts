import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditorRunner } from "@lando/engine/config-write/editor";
import { Effect } from "effect";
import { appConfigEdit } from "../../../src/cli/commands/app-config.ts";
import { globalConfigEdit } from "../../../src/cli/commands/meta/global-config.ts";
import { type GlobalConfigTestServices, globalConfigLayer } from "../../_support/global-config-layer.ts";
import { interruptBeforeBatchPublication } from "../../_support/interrupted-managed-file-batch.ts";

const roots: string[] = [];
const root = async () => {
  const path = await mkdtemp(join(tmpdir(), "lando-config-readiness-"));
  roots.push(path);
  return path;
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
interface EditObservation {
  readonly changed?: boolean;
}
interface EditAdapter {
  readonly name: string;
  readonly edit: (
    cwd: string,
    editorRunner: EditorRunner,
    dryRun: boolean,
  ) => Effect.Effect<
    EditObservation,
    Effect.Error<ReturnType<typeof appConfigEdit | typeof globalConfigEdit>>,
    GlobalConfigTestServices
  >;
}
const adapters: readonly EditAdapter[] = [
  {
    name: "app",
    edit: (cwd: string, editorRunner: EditorRunner, dryRun: boolean) =>
      appConfigEdit({ cwd, editorRunner, dryRun }),
  },
  {
    name: "global",
    edit: (cwd: string, editorRunner: EditorRunner, dryRun: boolean) =>
      globalConfigEdit({ editorRunner, dryRun }, join(cwd, ".lando.yml")),
  },
];
for (const adapter of adapters) {
  for (const dryRun of [false, true]) {
    test.each([1, 2])(
      `${adapter.name} checks readiness before read/editor and candidate (dryRun=${dryRun}, block=%s)`,
      async (blockAt) => {
        // Given an interrupted batch before reading or while the editor is open.
        const cwd = await root();
        const file = join(cwd, ".lando.yml");
        const original = "name: [malformed\n";
        await writeFile(file, original);
        const interrupt = () =>
          interruptBeforeBatchPublication(
            {
              appRoot: cwd,
              operations: [{ kind: "write", path: ".lando.yml", content: "name: recovered\n" }],
            },
            join(cwd, "state"),
          );
        if (blockAt === 1) await interrupt();
        let opened = 0;
        // When an editor repairs the malformed source, if readiness permits it to open.
        const result = await Effect.runPromise(
          Effect.result(
            adapter.edit(
              cwd,
              async ({ content }) => {
                expect(content).toBe(original);
                opened++;
                if (blockAt === 2) await interrupt();
                return { kind: "edited", content: "name: repaired\nruntime: 4\n" };
              },
              dryRun,
            ),
          ).pipe(Effect.provide(globalConfigLayer(cwd))),
        );
        // Then the guard's typed failure prevents persistence at either boundary.
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "ManagedFileTransactionError",
            reason: "pending-transaction",
            phase: "inspect",
            pending: [".lando.yml"],
          },
        });
        expect(opened).toBe(blockAt - 1);
        expect(await Bun.file(file).text()).toBe(original);
      },
    );
  }
  test(`${adapter.name} editor repairs malformed original bytes`, async () => {
    // Given malformed original YAML.
    const cwd = await root();
    const file = join(cwd, ".lando.yml");
    await writeFile(file, "name: [malformed\n");
    const edited = "# repaired\nname: repaired\nruntime: 4\n\n";
    // When the editor returns a valid exact buffer.
    const result = await Effect.runPromise(
      adapter
        .edit(cwd, async () => ({ kind: "edited", content: edited }), false)
        .pipe(Effect.provide(globalConfigLayer(cwd))),
    );
    // Then the malformed original never blocks the repair.
    expect(result.changed).toBe(true);
    expect(await Bun.file(file).text()).toBe(edited);
  });
}

test("saving the unchanged global seed creates an absent document", async () => {
  // Given a root without a persisted global Landofile.
  const cwd = await root();
  const file = join(cwd, ".lando.yml");
  // When the editor accepts its seed unchanged.
  const result = await Effect.runPromise(
    globalConfigEdit({ editorRunner: async ({ content }) => ({ kind: "edited", content }) }, file).pipe(
      Effect.provide(globalConfigLayer(cwd)),
    ),
  );
  // Then seed equality does not hide a real creation.
  expect(result.changed).toBe(true);
  expect(await Bun.file(file).text()).toBe("name: global\nruntime: 4\n");
});
