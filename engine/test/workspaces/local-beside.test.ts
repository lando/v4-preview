import { expect, setDefaultTimeout, test } from "bun:test";
import { exists, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { workspaceFolder } from "../../src/workspaces/folder.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";
import { claim, removalContext, workspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

const options = { services: "  web:\n    type: nginx\n", routes: false } as const;

const open = (fixture: LocalFixture) =>
  Effect.runPromise(fixture.provide(Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces)));

/** The folder that an unfinished create builds in, when it can't use its private one. */
const hiddenBuild = (folder: string, id: string) =>
  join(dirname(folder), `.lando-${new Bun.CryptoHasher("sha256").update(id).digest("hex").slice(0, 12)}`);

/** Files of the person's beside the project, under names as close to Lando's own as they can get. */
const putOwnFiles = async ({ projectRoot }: LocalFixture) => {
  const parent = dirname(projectRoot);
  const files = [
    join(parent, "notes.txt"),
    join(parent, ".lando-0123456789ab", "mine"),
    join(`${projectRoot}.workspaces`, "mine"),
    join(`${projectRoot}.${workspace}-00000000`, "mine"),
    join(`${projectRoot}.${workspace}`, "mine"),
  ];
  for (const file of files) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, file);
  }
  return async () => {
    for (const file of files) expect(await readFile(file, "utf8")).toBe(file);
  };
};

/** Dies in the first Git command of the build, so that nothing is at the workspace's path yet. */
const interruptBuild = async (fixture: LocalFixture) => {
  const reached = Deferred.makeUnsafe<void>();
  const local = await open(fixture);
  const fiber = Effect.runFork(
    fixture.provide(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner;
        yield* local.create({ name: workspace, ...claim }).pipe(
          Effect.provideService(ProcessRunner, {
            ...runner,
            run: (request) =>
              request.args.includes("init")
                ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
                : runner.run(request),
          }),
        );
      }),
    ),
  );
  await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("20 seconds")));
  await Effect.runPromise(Fiber.interrupt(fiber));
  const row = await removalContext(fixture, "").row();
  if (row === undefined) throw new Error("The create stored no workspace.");
  expect(row.checkout).toBeUndefined();
  const folder = workspaceFolder(fixture.projectRoot, workspace, row.id);
  const hidden = hiddenBuild(folder, row.id);
  // What a killed process leaves when it builds beside the destination.
  await mkdir(join(hidden, ".git"), { recursive: true });
  await writeFile(join(hidden, ".git", "HEAD"), "half");
  return { folder, hidden, requestId: row.currentRequest };
};

test("one workspace is removed while another runs, and everything else beside the project stays", () =>
  withLocalFixture({ ...options, projectFolder: "my code/my shop" }, async (fixture) => {
    const parent = dirname(fixture.projectRoot);
    const ownFilesRemain = await putOwnFiles(fixture);
    const before = await readdir(parent);
    const local = await open(fixture);
    const create = async (name: string) => {
      const { receipt } = await Effect.runPromise(fixture.provide(local.create({ name, ...claim })));
      const folder = workspaceFolder(fixture.projectRoot, name, receipt.workspaceId);
      expect(receipt.workspace).toMatchObject({ state: "running", directory: folder });
      return folder;
    };
    const folder = await create(workspace);
    const other = await create("other");
    await Effect.runPromise(fixture.provide(local.stop({ workspace })));

    expect((await removalContext(fixture, folder).removed()).result.removed).toContain(folder);
    expect((await readdir(parent)).toSorted()).toEqual([...before, basename(other)].toSorted());
    await ownFilesRemain();
    expect(fixture.git(other, "status", "--porcelain")).toBe("");
    expect(fixture.appliedPlans.map(({ root }) => String(root))).toEqual([other]);
  }));

test("a create that died while it built goes on, and clears only its own hidden folder", () =>
  withLocalFixture(options, async (fixture) => {
    const ownFilesRemain = await putOwnFiles(fixture);
    const { folder, hidden, requestId } = await interruptBuild(fixture);
    const local = await open(fixture);
    const { receipt } = await Effect.runPromise(fixture.provide(local.create({ requestId })));
    expect(receipt.workspace).toMatchObject({ state: "running", directory: folder });
    expect(await exists(hidden)).toBe(false);
    await ownFilesRemain();
  }));

test("a create that died does not go on through a link at its workspace's path", () =>
  withLocalFixture(options, async (fixture) => {
    const { folder, requestId } = await interruptBuild(fixture);
    const local = await open(fixture);
    const resume = () => Effect.runPromise(fixture.provide(local.create({ requestId })));
    await symlink(fixture.projectRoot, folder);
    await expect(resume()).rejects.toMatchObject({
      message: expect.stringMatching(/^A link is at the workspace's path/u),
      remediation: `Move that folder or link away on the host, then run \`lando workspace:create --request ${requestId}\`.`,
    });
    expect(fixture.appliedPlans).toEqual([]);

    await rm(folder);
    expect((await resume()).receipt.workspace).toMatchObject({ state: "running", directory: folder });
  }));

test("removing a workspace that was never finished leaves a folder of somebody else's at its path", () =>
  withLocalFixture(options, async (fixture) => {
    const ownFilesRemain = await putOwnFiles(fixture);
    const { folder, hidden } = await interruptBuild(fixture);
    await mkdir(folder);
    await writeFile(join(folder, "theirs"), "keep");
    const { removed, row } = removalContext(fixture, folder);
    expect((await removed()).result.removed).not.toContain(folder);
    expect(await readFile(join(folder, "theirs"), "utf8")).toBe("keep");
    expect(await exists(hidden)).toBe(false);
    expect(await row()).toBeUndefined();
    await ownFilesRemain();
  }));
