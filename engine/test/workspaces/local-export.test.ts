import { expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(60_000);

const setup = async (fixture: LocalFixture) => {
  const { provide, projectRoot, workspaceName } = fixture;
  const local = await Effect.runPromise(provide(Effect.flatMap(whereAmI(projectRoot), openLocalWorkspaces)));
  const { receipt } = await Effect.runPromise(
    provide(local.create({ name: workspaceName, cpus: 0.125, memoryBytes: 256 * 1024 ** 2 })),
  );
  const folder = receipt.workspace?.directory;
  if (!folder) throw new Error("Expected a workspace folder");
  const exportTo = (output: string, maxBytes = 8 * 1024 ** 2) =>
    provide(local.export(workspaceName, { output, maxBytes }));
  return {
    folder,
    stop: () => Effect.runPromise(provide(local.stop({ workspace: workspaceName }))),
    save: (output: string) => Effect.runPromise(exportTo(output)),
    refuse: (output: string, maxBytes?: number) => Effect.runPromise(Effect.flip(exportTo(output, maxBytes))),
  };
};

const options = { services: "  web:\n    type: nginx\n", routes: false };

test.skipIf(process.platform !== "linux")(
  "exports committed and pending tracked bytes from the original base without changing either checkout",
  () =>
    withLocalFixture(options, async (fixture) => {
      const { parent, projectRoot, git, commit, workspaceName } = fixture;
      const { folder, stop, save, refuse } = await setup(fixture);
      const output = join(parent, "saved.patch");
      expect(await refuse(output)).toMatchObject({
        reason: "not-stopped",
        remediation: expect.stringContaining(`lando workspace:stop ${workspaceName}`),
      });
      await stop();
      await writeFile(join(folder, "script"), "committed\n");
      git(folder, "add", "script");
      git(folder, "commit", "-qm", "work");
      const headCommit = git(folder, "rev-parse", "HEAD");
      await chmod(join(folder, "script"), 0o755);
      await writeFile(join(folder, "script"), "pending\n");
      await symlink("script", join(folder, "link"));
      await writeFile(join(folder, "binary"), new Uint8Array([0, 1, 255]));
      git(folder, "add", "binary", "link");
      await writeFile(join(folder, "notes"), "untracked");
      const before = git(folder, "status", "--porcelain");
      const receipt = await save(output);
      const bytes = await readFile(output);
      expect(receipt).toEqual({
        path: output,
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        baseCommit: commit,
        headCommit,
        bytes: bytes.length,
        complete: false,
        omitted: [{ path: "notes", reason: "untracked" }],
      });
      expect((await stat(output)).mode & 0o777).toBe(0o600);
      expect(git(folder, "status", "--porcelain")).toBe(before);
      expect(git(projectRoot, "status", "--porcelain")).toBe("");
      const restored = join(parent, "restored");
      git(parent, "clone", "-q", "--no-local", projectRoot, restored);
      git(restored, "apply", "--index", output);
      expect(await readFile(join(restored, "script"), "utf8")).toBe("pending\n");
      expect(await readFile(join(restored, "binary"))).toEqual(Buffer.from([0, 1, 255]));
      expect(git(restored, "ls-files", "--stage", "link", "script")).toMatch(
        /^120000 .*\tlink\n100755 .*\tscript$/u,
      );
    }),
);

test.skipIf(process.platform !== "linux")(
  "refuses a destination in any workspace, or where Lando can leave one, and names the folder",
  () =>
    withLocalFixture(options, async (fixture) => {
      const { parent, provide, projectRoot } = fixture;
      const { folder, stop, save, refuse } = await setup(fixture);
      await stop();
      const other = await Effect.runPromise(
        provide(
          Effect.flatMap(Effect.flatMap(whereAmI(projectRoot), openLocalWorkspaces), (local) =>
            local.create({ name: "other", cpus: 0.125, memoryBytes: 256 * 1024 ** 2 }),
          ),
        ),
      );
      const otherFolder = other.receipt.workspace?.directory ?? "";
      const token = other.receipt.workspaceId;
      const hidden = [JSON.stringify(["removal", token]), token].map((identity) =>
        join(parent, `.lando-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 12)}`),
      );
      for (const path of hidden) await mkdir(path);
      for (const [path, name] of [
        [folder, fixture.workspaceName],
        [otherFolder, "other"],
        ...hidden.map((path) => [path, "other"] as const),
      ] as const)
        expect(await refuse(join(path, "saved.patch"))).toMatchObject({
          reason: "output-unsafe",
          message: `The patch destination is in ${path}, where Lando keeps workspace ${name} of ${projectRoot}.`,
        });
      expect(await refuse(join(otherFolder, ".git", "saved.patch"))).toMatchObject({
        reason: "output-unsafe",
        message: expect.stringContaining(`in ${otherFolder}, where Lando keeps workspace other`),
      });
      expect(await refuse(join(projectRoot, ".git", "saved.patch"))).toMatchObject({
        reason: "output-unsafe",
        message: "The patch destination must be outside Git metadata.",
      });
      const beside = `${folder}.patch`;
      expect((await save(beside)).path).toBe(beside);
    }),
);

test.skipIf(process.platform !== "linux")(
  "refuses unsafe destinations, oversized patches and distinct staged content without publishing",
  () =>
    withLocalFixture(options, async (fixture) => {
      const { parent, projectRoot, git } = fixture;
      const { folder, stop, save, refuse } = await setup(fixture);
      await stop();
      const output = join(parent, "saved.patch");
      expect(await refuse(join(folder, "saved.patch"))).toMatchObject({ reason: "output-unsafe" });
      expect(await refuse(join(projectRoot, "saved.patch"))).toMatchObject({ reason: "output-in-source" });
      const source = join(folder, ".lando.yml");
      await appendFile(source, "# staged\n");
      git(folder, "add", ".lando.yml");
      expect(await refuse(output, 1)).toMatchObject({ reason: "too-large" });
      await appendFile(source, "# unstaged\n");
      expect(await refuse(output)).toMatchObject({
        reason: "unrepresentable",
        message: expect.stringContaining(".lando.yml"),
      });
      expect(await Bun.file(output).exists()).toBe(false);
      git(folder, "add", ".lando.yml");
      await fixture.projectFile(".gitignore", "*.patch\n");
      const ignored = join(projectRoot, "saved.patch");
      expect((await save(ignored)).complete).toBe(true);
      expect(await refuse(ignored)).toMatchObject({ reason: "output-exists" });
    }),
);
