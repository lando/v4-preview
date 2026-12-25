import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  APP_TOKEN,
  BOT_IDENTITY,
  BRANCH,
  OWNED_FILE,
  TITLE,
  apply,
  check,
  checkHook,
  git,
  isAncestor,
  makeSandbox,
  originHead,
  personCommit,
  prWrites,
  prepare,
  prepareAndCheck,
  publish,
  removeSandboxes,
  section,
  seedRollingBranch,
  writeOwned,
} from "./support/maintenance-sandbox.ts";

afterEach(removeSandboxes);

describe.skipIf(process.platform === "win32")("ci-maintenance-pr", () => {
  test("first proposal publishes only owned paths as the App bot and opens a PR", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(
      sb,
      { prepare: `${writeOwned("pin 2")}\nprintf 'stray\\n' >> README.md` },
      "pins: 1 to 2",
    );

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    const head = originHead(sb, BRANCH) ?? "";
    expect(git(sb, sb.origin, ["diff", "--name-only", "main", head]).split("\n")).toEqual([OWNED_FILE]);
    expect(git(sb, sb.origin, ["show", `${head}:${OWNED_FILE}`])).toBe("pin 2");
    expect(git(sb, sb.origin, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", head])).toBe(
      `${BOT_IDENTITY}|${BOT_IDENTITY}`,
    );
    const writes = prWrites(published.calls);
    expect(writes.map((call) => call.args[1])).toEqual(["create"]);
    expect(writes[0]?.args).toContain(TITLE);
    expect(writes[0]?.body).toContain(section("pins: 1 to 2"));
    expect(published.calls.filter((call) => call.token !== APP_TOKEN)).toEqual([]);
  });

  test("an unchanged proposal reports no change when only main moved", async () => {
    const sb = await makeSandbox();
    const before = await seedRollingBranch(sb, section("pins: 1 to 2"));
    await personCommit(sb, "main", { "unrelated.txt": "main moved\n" });

    const bump = await prepare(sb, { prepare: writeOwned("pin 2") });

    expect(bump.outputs.changed).toBe("false");
    expect(originHead(sb, BRANCH)).toBe(before);
  });

  test("an updated proposal fast-forwards the branch, keeps others' commits, and refreshes the report", async () => {
    const sb = await makeSandbox();
    await seedRollingBranch(sb, `Closes #1\n\n${section("pins: 1 to 2")}\n`);
    const personOnBranch = await personCommit(sb, BRANCH, { "notes.md": "reviewer notes\n" });
    const mainAdvance = await personCommit(sb, "main", { "unrelated.txt": "main moved\n" });
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 3") }, "pins: 1 to 3");

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    const head = originHead(sb, BRANCH) ?? "";
    expect(isAncestor(sb, personOnBranch, head)).toBe(true);
    expect(isAncestor(sb, mainAdvance, head)).toBe(true);
    expect(git(sb, sb.origin, ["show", `${head}:${OWNED_FILE}`])).toBe("pin 3");
    const writes = prWrites(published.calls);
    expect(writes.map((call) => call.args.slice(0, 3))).toEqual([["pr", "edit", "7"]]);
    expect(writes[0]?.body).toBe(`Closes #1\n\n${section("pins: 1 to 3")}\n`);
  });

  test("a proposal patch that touches unowned paths is refused", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2") }, "pins: 1 to 2");
    await appendFile(
      join(bump.temp, "maintenance-proposal", "owned.patch"),
      "diff --git a/stray.txt b/stray.txt\nnew file mode 100644\n--- /dev/null\n+++ b/stray.txt\n@@ -0,0 +1 @@\n+stray\n",
    );

    const published = await publish(sb, bump);

    expect((await apply(sb, bump)).exitCode).not.toBe(0);
    expect(published.exitCode).not.toBe(0);
    expect(originHead(sb, BRANCH)).toBeUndefined();
    expect(prWrites(published.calls)).toEqual([]);
  });

  test("a verify job gets the proposed files in its checkout without publishing", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(
      sb,
      { prepare: `${writeOwned("pin 2")}\nprintf 'stray\\n' >> README.md` },
      "pins: 1 to 2",
    );

    const applied = await apply(sb, bump);

    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(git(sb, applied.dir, ["status", "--porcelain"])).toBe(`M  ${OWNED_FILE}`);
    expect(await Bun.file(join(applied.dir, OWNED_FILE)).text()).toBe("pin 2\n");
    expect(originHead(sb, BRANCH)).toBeUndefined();
  });

  test("a branch pushed to between the jobs is left for the next run", async () => {
    const sb = await makeSandbox();
    await seedRollingBranch(sb, section("pins: 1 to 2"));
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 3") }, "pins: 1 to 3");
    const personPush = await personCommit(sb, BRANCH, { "notes.md": "late push\n" });

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBe(personPush);
    expect(prWrites(published.calls)).toEqual([]);
  });

  test("a fresh snapshot is not published once main advances past it", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2"), fresh: true }, "pins: 1 to 2");
    await personCommit(sb, "main", { "unrelated.txt": "main moved\n" });

    const published = await publish(sb, bump, true);

    expect(published.exitCode, published.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBeUndefined();
    expect(prWrites(published.calls)).toEqual([]);
  });

  test("a published proposal without an open PR gets one without moving the branch", async () => {
    const sb = await makeSandbox();
    const before = await seedRollingBranch(sb, undefined);
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2") }, "pins: 1 to 2");

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBe(before);
    expect(prWrites(published.calls).map((call) => call.args[1])).toEqual(["create"]);
  });

  test("a retried publish finds its own push and still opens the PR", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2") }, "pins: 1 to 2");
    await writeFile(join(sb.ghState, "fail-create"), "");
    expect((await publish(sb, bump)).exitCode).not.toBe(0);
    const pushed = originHead(sb, BRANCH);
    expect(pushed).toBeDefined();

    const retry = await publish(sb, bump);

    expect(retry.exitCode, retry.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBe(pushed);
    expect(prWrites(retry.calls).map((call) => call.args[1])).toEqual(["create"]);
  });

  test("a push with the proposal's owned files and other changes is not adopted", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2") }, "pins: 1 to 2");
    const personPush = await personCommit(sb, BRANCH, {
      [OWNED_FILE]: "pin 2\n",
      "extra.txt": "other work\n",
    });

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBe(personPush);
    expect(prWrites(published.calls)).toEqual([]);
  });

  test("a push of the same tree on unrelated history is not adopted", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: writeOwned("pin 2") }, "pins: 1 to 2");
    const twin = await personCommit(sb, "twin", { [OWNED_FILE]: "pin 2\n" });
    const orphan = git(sb, sb.person, ["commit-tree", `${twin}^{tree}`, "-m", "unrelated history"]);
    git(sb, sb.person, ["push", "-q", "origin", `${orphan}:refs/heads/${BRANCH}`]);

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    expect(originHead(sb, BRANCH)).toBe(orphan);
    expect(prWrites(published.calls)).toEqual([]);
  });

  test("owned files keep their exact bytes and non-ASCII names", async () => {
    const sb = await makeSandbox();
    const bump = await prepareAndCheck(sb, { prepare: "printf 'caf\\351\\n' > 'owned/café.txt'" }, "latin-1");

    const published = await publish(sb, bump);

    expect(published.exitCode, published.stderr).toBe(0);
    const blob = Bun.spawnSync(["git", "cat-file", "blob", `${BRANCH}:owned/café.txt`], {
      cwd: sb.origin,
      env: sb.gitEnv,
    });
    expect([...blob.stdout]).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  });

  test("check fails when the report hook writes an empty title", async () => {
    const sb = await makeSandbox();
    const bump = await prepare(sb, { prepare: writeOwned("pin 2") });

    expect(check(sb, bump, checkHook("", "pins: 1 to 2"))).not.toBe(0);
  });
});
