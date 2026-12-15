import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, link, readFile, readdir, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createWebReport } from "../../src/cli/web-report.ts";
import { aged, webReportFixture as fixture } from "../_support/web-report.ts";

const stageOf = (path: string) => `${path}.tmp-${randomUUID()}`;

test("the next invocation expires only our unchanged reports at least 24 hours old", async () => {
  await using site = await fixture();
  const access = await site.run(PrivateFileAccessService);
  const old = await site.run(createWebReport("old"));
  const fresh = await site.run(createWebReport("fresh"));
  const foreign = await site.run(createWebReport("foreign"));
  const edited = await site.run(createWebReport("original"));
  const other = join(dirname(old.path), "notes.html");
  await writeFile(other, "notes", { mode: 0o600 });
  await writeFile(edited.path, (await readFile(edited.path, "utf8")).replace("original", "user edit"));
  for (const file of [old.path, foreign.path, edited.path, other]) await utimes(file, 1, 1);
  await utimes(fresh.path, 2, 2);
  const next = await site.run(
    TestClock.setTime(86_401_000).pipe(
      Effect.andThen(createWebReport("next")),
      Effect.provide(TestClock.layer()),
      Effect.provideService(PrivateFileAccessService, {
        ...access,
        verify: async (path, kind) => {
          if (path === foreign.path) throw new PrivateFileAccessError(path);
          await access.verify(path, kind);
        },
      }),
    ),
  );
  expect((await readdir(dirname(next.path))).sort()).toEqual(
    [fresh.path, foreign.path, edited.path, other, next.path].map((path) => basename(path)).sort(),
  );
});

test.skipIf(process.platform === "win32")(
  "expiry removes aged intact stages, including a stage still linked to its report",
  async () => {
    await using site = await fixture();
    const linked = await site.run(createWebReport("interrupted create"));
    const linkedStage = stageOf(linked.path);
    await link(linked.path, linkedStage);
    const replaced = await site.run(createWebReport("interrupted replace"));
    const loneStage = stageOf(replaced.path);
    await writeFile(loneStage, await readFile(replaced.path), { mode: 0o600 });
    await chmod(loneStage, 0o600);
    for (const file of [linked.path, replaced.path, loneStage]) await utimes(file, 1, 1);
    const next = await site.run(aged(createWebReport("next")));
    expect(await readdir(dirname(next.path))).toEqual([basename(next.path)]);
  },
);

test.skipIf(process.platform === "win32")(
  "expiry keeps stages that are fresh, edited, partial, foreign, symlinked or linked elsewhere",
  async () => {
    await using site = await fixture();
    const report = await site.run(createWebReport("kept"));
    const content = await readFile(report.path, "utf8");
    const stage = (name: string) => join(dirname(report.path), basename(stageOf(name)));
    const fresh = stage(report.path);
    const edited = stage(report.path);
    const partial = stage(report.path);
    const foreign = stage(join(dirname(report.path), `lando-${randomUUID()}.html`));
    const symlinked = stage(report.path);
    const elsewhere = stage(report.path);
    const outside = join(site.root, "outside");
    await writeFile(fresh, content, { mode: 0o600 });
    await writeFile(edited, content.replace("kept", "edit"), { mode: 0o600 });
    await writeFile(partial, content.slice(0, -4), { mode: 0o600 });
    await writeFile(foreign, content, { mode: 0o600 });
    await writeFile(outside, content, { mode: 0o600 });
    await symlink(outside, symlinked);
    await link(outside, elsewhere);
    await link(report.path, join(site.root, "third"));
    const pairStage = stage(report.path);
    await link(report.path, pairStage);
    for (const file of [edited, partial, foreign, outside, report.path]) await utimes(file, 1, 1);
    await utimes(fresh, 2, 2);
    const next = await site.run(aged(createWebReport("next")));
    expect((await readdir(dirname(report.path))).sort()).toEqual(
      [report.path, fresh, edited, partial, foreign, symlinked, elsewhere, pairStage, next.path]
        .map((path) => basename(path))
        .sort(),
    );
  },
);
