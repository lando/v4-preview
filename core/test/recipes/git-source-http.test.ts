import { describe, expect, test } from "bun:test";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { makeHostGitTransport } from "@lando/source-acquisition/git";
import { FIRST, MIDDLE, TIP, withGitRecipeRepository } from "../_support/git-recipe-http.ts";
import { makeTestProcessRunner } from "../_support/recipe-source-session.ts";

describe.skipIf(Bun.which("git") === null)("host Git smart HTTP", () => {
  for (const selection of [
    { name: "annotated tag", ref: "v1", index: 0, bytes: FIRST },
    { name: "lightweight tag", ref: "v1-lightweight", index: 0, bytes: FIRST },
    { name: "branch", ref: "release", index: 0, bytes: FIRST },
    { name: "full non-tip commit SHA via protocol v2", ref: "sha", index: 1, bytes: MIDDLE },
    { name: "default branch when no ref is supplied", ref: undefined, index: 2, bytes: TIP },
  ]) {
    test(`checks out ${selection.name} with LF bytes despite global autocrlf=true`, async () => {
      await withGitRecipeRepository(async ({ root, server, repository }) => {
        const expectedSha = repository.commits[selection.index];
        if (expectedSha === undefined) throw new Error("Missing fixture commit");
        const ref = selection.ref === "sha" ? expectedSha : selection.ref;
        const dest = join(root, "acquired");
        const transport = makeHostGitTransport(makeTestProcessRunner());
        const result = await transport.fetch({
          url: server.url("remote.git"),
          dest,
          ...(ref === undefined ? {} : { ref }),
        });
        expect(result.commit.toLowerCase()).toBe(expectedSha.toLowerCase());
        expect(await Bun.file(join(dest, "fragment.yml")).bytes()).toEqual(
          new TextEncoder().encode(selection.bytes),
        );
        expect(
          await access(join(dest, ".git")).then(
            () => true,
            () => false,
          ),
        ).toBe(false);
        expect(server.requests.some((request) => request.method === "POST")).toBe(true);
      });
    });
  }
});
