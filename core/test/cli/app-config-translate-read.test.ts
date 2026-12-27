import { afterEach, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigTranslateError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { readTranslateDocuments } from "../../src/cli/commands/app-config-translate-read.ts";

const landofile = PortablePath.make(".lando.yml");
const composer = PortablePath.make("composer.json");
const paths = [landofile, composer];
const manifest = '{"require":{"ext-soap":"*"}}\n';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const makeAppDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-translate-read-"));
  dirs.push(dir);
  await Bun.write(join(dir, landofile), "name: demo\n");
  return dir;
};

test.each([
  ["symbolic link", symlink],
  ["hard link", link],
] as const)("excludes an incidental %s to a Composer manifest from Lando 3 capture", async (_, makeLink) => {
  const cwd = await makeAppDir();
  const target = join(cwd, "project.txt");
  await Bun.write(target, manifest);
  await makeLink(target, join(cwd, composer));

  const capture = await Effect.runPromise(
    readTranslateDocuments(cwd, paths, { explicit: [], composer: "lando3" }),
  );

  expect(capture.documents.map((document) => document.path)).toEqual([landofile]);
});

test("supplies the original bounded JSON snapshot and source metadata for a normal root manifest", async () => {
  const cwd = await makeAppDir();
  await Bun.write(join(cwd, composer), manifest);

  const capture = await Effect.runPromise(
    readTranslateDocuments(cwd, paths, { explicit: [], composer: "lando3" }),
  );

  expect(capture.documents.map((document) => document.path)).toEqual(paths);
  const evidence = capture.composer?._tag === "regular" ? capture.composer.document : undefined;
  expect(evidence).toMatchObject({
    path: composer,
    sourceId: composer,
    mediaType: "application/json",
    bytes: new TextEncoder().encode(manifest),
  });
});

test.each([
  { composer: "default", explicit: [] },
  { composer: "auto", explicit: [] },
  { composer: "lando3", explicit: [composer] },
] as const)("preserves a linked Composer document for capture policy %j", async (policy) => {
  const cwd = await makeAppDir();
  const target = join(cwd, "project.txt");
  await Bun.write(target, manifest);
  await link(target, join(cwd, composer));

  const capture = await Effect.runPromise(readTranslateDocuments(cwd, paths, policy));

  expect(capture.documents.map((document) => document.path)).toEqual(paths);
  expect(capture.documents[1]?.bytes).toEqual(new TextEncoder().encode(manifest));
});

test.each([false, true])(
  "skips an oversized incidental manifest but refuses explicit selection (%s)",
  async (explicit) => {
    const cwd = await makeAppDir();
    const path = join(cwd, composer);
    await Bun.write(path, manifest);
    await truncate(path, 1024 * 1024 + 1);

    const capture = Effect.runPromise(
      readTranslateDocuments(cwd, paths, { explicit: explicit ? [composer] : [], composer: "lando3" }),
    );

    if (explicit) await expect(capture).rejects.toBeInstanceOf(ConfigTranslateError);
    else expect((await capture).documents.map((document) => document.path)).toEqual([landofile]);
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
  { policy: { composer: "default", explicit: [] }, refused: true },
  { policy: { composer: "lando3", explicit: [composer] }, refused: true },
  { policy: { composer: "lando3", explicit: [] }, refused: false },
] as const)(
  "an unreadable manifest is optional only as incidental evidence (%j)",
  async ({ policy, refused }) => {
    const cwd = await makeAppDir();
    const path = join(cwd, composer);
    await Bun.write(path, manifest);
    await chmod(path, 0o000);

    const capture = Effect.runPromise(readTranslateDocuments(cwd, paths, policy));

    if (refused) await expect(capture).rejects.toBeInstanceOf(ConfigTranslateError);
    else expect((await capture).documents.map((document) => document.path)).toEqual([landofile]);
  },
);
