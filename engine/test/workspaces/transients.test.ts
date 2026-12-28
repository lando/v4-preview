import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import { makeWorkspaceTransients } from "../../src/workspaces/transients.ts";

const id = "ws_01JD8Z4K6M";
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-workspace-"));
  const directory = join(root, "workspaces");
  return {
    root,
    directory,
    uses: join(directory, "uses", id),
    staging: join(directory, "staging"),
    ...makeWorkspaceTransients(directory),
  };
};
type Scenario = (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>;
const withFixture = async (run: Scenario) => {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
};

// The holder starts two Windows ACL workers before signaling. Each can take 60s to start.
const windows = process.platform === "win32";
const workspaceTest = (name: string, run: Scenario) =>
  test(name, () => withFixture(run), windows ? 240_000 : 30_000);

test("listing absent workspaces or reconciling a clean installation creates nothing", () =>
  withFixture(async (f) => {
    expect(await Effect.runPromise(f.counts(id))).toEqual({});
    await Effect.runPromise(f.sweep);
    expect(await readdir(f.root)).toEqual([]);
  }));

if (windows) {
  workspaceTest("counts and sweep tolerate a creator killed before protecting its directories", async (f) => {
    await mkdir(dirname(f.uses), { recursive: true });
    await mkdir(f.staging);
    expect(await Effect.runPromise(f.counts(id))).toEqual({});
    await Effect.runPromise(f.sweep);

    await Effect.runPromise(Effect.scoped(f.mark("ws_other", "run")));
    await mkdir(f.uses);
    expect(await Effect.runPromise(f.counts(id))).toEqual({});
    await Effect.runPromise(f.sweep);
    expect(await readdir(f.uses)).toEqual([]);
  });
}

workspaceTest("concurrent scoped uses count by kind and workspace across reconciliation", async (f) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.all([f.mark(id, "exec"), f.mark(id, "fetch"), f.mark(id, "exec")], { concurrency: 3 });
        yield* f.mark("ws_other", "attach");
        yield* f.sweep;
        expect(yield* f.counts(id)).toEqual({ exec: 2, fetch: 1 });
        expect(yield* f.counts("ws_other")).toEqual({ attach: 1 });
        expect(yield* f.counts("ws_missing")).toEqual({});
      }),
    ),
  );
  expect(await readdir(f.uses)).toEqual([]);
  expect((await readdir(dirname(f.uses))).sort()).toEqual([id, "ws_other"]);
});

workspaceTest("private bundles start empty and leave with the use claims on scope close", async (f) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* f.mark(id, "preview");
        const bundle = yield* f.stage;
        yield* Effect.promise(async () => {
          expect(dirname(bundle)).toBe(f.staging);
          expect((await stat(bundle)).size).toBe(0);
          await writeFile(bundle, "private payload");
          const marker = (await readdir(f.uses)).find((name) => !name.endsWith(".lck"));
          if (!marker) throw new TypeError("Expected a use marker");
          expect(marker).toMatch(/^preview-[a-f0-9-]{36}$/u);
          for (const path of [bundle, join(f.uses, marker)]) {
            const names = await readdir(dirname(path));
            expect(names.sort()).toEqual([basename(path), `${basename(path)}.lck`]);
            if (process.platform !== "win32") {
              expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
              expect((await stat(path)).mode & 0o777).toBe(0o600);
              expect((await stat(`${path}.lck`)).mode & 0o777).toBe(0o600);
            }
          }
        });
        yield* f.sweep;
        expect(yield* Effect.promise(() => readFile(bundle, "utf8"))).toBe("private payload");
      }),
    ),
  );
  expect(await readdir(f.staging)).toEqual([]);
  expect(await readdir(f.uses)).toEqual([]);
});

workspaceTest("a killed process stops counting before the next sweep collects only its files", async (f) => {
  const holder = join(import.meta.dir, "transients-holder.ts");
  const child = Bun.spawn([process.execPath, holder, f.directory, id], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const ready = Effect.promise(() => child.stdout.getReader().read()).pipe(
      Effect.timeout(windows ? "135 seconds" : "15 seconds"),
    );
    expect((await Effect.runPromise(ready)).done).toBe(false);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* f.mark(id, "run");
          yield* f.sweep;
          expect(yield* f.counts(id)).toEqual({ run: 1, fetch: 1 });
          const before = yield* Effect.promise(() => readdir(f.uses));
          expect(before).toHaveLength(4);
          expect(yield* Effect.promise(() => readdir(f.staging))).toHaveLength(2);
          child.kill("SIGKILL");
          yield* Effect.promise(() => child.exited);
          expect(yield* f.counts(id)).toEqual({ run: 1 });
          expect((yield* Effect.promise(() => readdir(f.uses))).sort()).toEqual(before.sort());
          yield* f.sweep;
          expect(yield* f.counts(id)).toEqual({ run: 1 });
          expect(yield* Effect.promise(() => readdir(f.staging))).toEqual([]);
          expect(yield* Effect.promise(() => readdir(f.uses))).toHaveLength(2);
        }),
      ),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  expect(await readdir(f.uses)).toEqual([]);
});

workspaceTest("status ignores stale PIDs and neither creates nor rewrites a claim", async (f) => {
  await Effect.runPromise(Effect.scoped(f.mark(id, "run")));
  const claimed = "run-11111111-1111-4111-8111-111111111111";
  const unclaimed = "exec-22222222-2222-4222-8222-222222222222";
  const unknown = "notes-33333333-3333-4333-8333-333333333333.lck";
  const record = JSON.stringify({ pid: process.pid, token: "stale", createdAt: 1 });
  const names = [claimed, `${claimed}.lck`, unclaimed, unknown].sort();
  for (const name of names) await writeFile(join(f.uses, name), record, { mode: 0o600 });
  expect(await Effect.runPromise(f.counts(id))).toEqual({});
  expect((await readdir(f.uses)).sort()).toEqual(names);
  expect(await readFile(join(f.uses, `${claimed}.lck`), "utf8")).toBe(record);
  await Effect.runPromise(f.sweep);
  expect((await readdir(f.uses)).sort()).toEqual([unclaimed, unknown]);
});

workspaceTest("sweep reports unsafe directories but still collects independent use markers", async (f) => {
  await Effect.runPromise(Effect.scoped(f.mark(id, "exec")));
  const marker = join(f.uses, "exec-22222222-2222-4222-8222-222222222222");
  await writeFile(marker, "", { mode: 0o600 });
  await writeFile(`${marker}.lck`, "", { mode: 0o600 });
  await writeFile(f.staging, "unrelated");
  const unsafe = join(dirname(f.uses), "another");
  await mkdir(unsafe);
  if (process.platform !== "win32") await chmod(unsafe, 0o755);
  await writeFile(join(unsafe, "unrelated"), "");

  const exit = await Effect.runPromiseExit(f.sweep);
  expect(Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause) : undefined).toMatchObject({
    error: { reason: "path", path: f.staging },
    additionalErrors: [{ role: "peer", error: { reason: "path", path: unsafe } }],
  });
  expect(await readdir(f.uses)).toEqual([]);
  expect(await readFile(f.staging, "utf8")).toBe("unrelated");
});

test.each(["", ".", "..", "../../other", "a/b", "a\\b", "a:b", "x\0y", "NUL"])(
  "invalid workspace id %j cannot select a path for reporting or publication",
  (workspaceId) =>
    withFixture(async (f) => {
      const report = Effect.asVoid(f.counts(workspaceId));
      for (const operation of [report, Effect.scoped(f.mark(workspaceId, "exec"))]) {
        expect(await Effect.runPromise(Effect.flip(operation))).toMatchObject({
          _tag: "StateStoreError",
          reason: "path",
        });
      }
      expect(await readdir(f.root)).toEqual([]);
    }),
);

if (process.platform !== "win32") {
  test.each(["workspaces", "workspaces/uses", `workspaces/uses/${id}`, "workspaces/staging"])(
    "no write or cleanup can follow a substituted %s directory",
    (component) =>
      withFixture(async (f) => {
        const link = join(f.root, component);
        const outside = join(f.root, "outside");
        await mkdir(outside, { mode: 0o755 });
        const mode = (await stat(outside)).mode;
        await mkdir(dirname(link), { recursive: true, mode: 0o700 });
        await symlink(outside, link);
        const write = link === f.staging ? Effect.asVoid(f.stage) : f.mark(id, "attach");
        expect(await Effect.runPromise(Effect.flip(Effect.scoped(write)))).toMatchObject({
          _tag: "StateStoreError",
          reason: "path",
        });
        if (link !== f.staging)
          expect(await Effect.runPromise(Effect.flip(f.counts(id)))).toMatchObject({ reason: "path" });
        if (link === f.uses) await Effect.runPromise(f.sweep);
        else expect(await Effect.runPromise(Effect.flip(f.sweep))).toMatchObject({ reason: "path" });
        expect((await stat(outside)).mode).toBe(mode);
        expect(await readdir(outside)).toEqual([]);
      }),
  );

  test("an unsafe claim is an error, not a stale or active use", () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(f.mark(id, "run")));
      const marker = join(f.uses, "run-11111111-1111-4111-8111-111111111111");
      await writeFile(marker, "", { mode: 0o600 });
      await symlink(marker, `${marker}.lck`);
      expect(await Effect.runPromise(Effect.flip(f.counts(id)))).toMatchObject({ reason: "path" });
    }));

  test("replacing the staging directory during a use cannot redirect its finalizer", () =>
    withFixture(async (f) => {
      const outside = join(f.root, "outside");
      await mkdir(outside, { mode: 0o700 });
      const name = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(f.stage, (path) =>
            Effect.promise(async () => {
              await rename(f.staging, join(f.root, "moved"));
              await symlink(outside, f.staging);
              await writeFile(join(outside, basename(path)), "keep");
              return basename(path);
            }),
          ),
        ),
      );
      expect(await readFile(join(outside, name), "utf8")).toBe("keep");
    }));
}
