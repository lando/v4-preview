import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withWorkspace } from "./removal-fixture.ts";

test(
  "a new stash between refusal and repair cannot displace the stash the person meant",
  () =>
    withWorkspace({}, async ({ fixture, folder, commit, refused, paste, removed }) => {
      const { git } = fixture;
      await commit("base", "cart");
      const stash = async (content: string) => {
        await writeFile(join(folder, "cart"), content);
        git(folder, "stash", "push", "-q");
        return git(folder, "rev-parse", "refs/stash");
      };
      const lost = await stash("damaged");
      const other = await stash("another change");
      await rm(join(folder, ".git", "objects", lost.slice(0, 2), lost.slice(2)));
      await mkdir(`${folder}.kept`);
      await writeFile(`${folder}.kept/notes`, "keep");

      const refusal = await refused();
      expect(refusal).toMatchObject({ reason: "unmerged", items: ["stash@{1}"] });
      const latest = await stash("after the refusal");
      paste(refusal.remediation);
      await removed();

      const kept = `${folder}.kept-2`;
      expect(git(kept, "rev-parse", "refs/stash@{0}")).toBe(latest);
      expect(git(kept, "rev-parse", "refs/stash@{1}")).toBe(other);
      expect(git(kept, "rev-parse", "refs/stash@{2}")).toBe(lost);
      expect(await readFile(`${folder}.kept/notes`, "utf8")).toBe("keep");
    }),
  60_000,
);
