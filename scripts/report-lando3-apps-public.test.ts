import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "./report-lando3-apps-public.json";
import { preparePublicApps } from "./report-lando3-apps-public.ts";

const fixtures: string[] = [];
afterEach(async () => {
  for (const root of fixtures.splice(0)) await rm(root, { recursive: true, force: true });
});

const valid = {
  repository: "example/project",
  commit: "1234567890123456789012345678901234567890",
  directory: "nested app",
  files: [".lando.yml"],
};
test.each([
  { repository: "../project" },
  { repository: "example/.." },
  { repository: "Lando/example" },
  { commit: "main" },
  { directory: "../project" },
  { directory: "app\\nested" },
  { directory: "app/%2e%2e" },
  { files: [".lando.yml", "../.lando.local.yml"] },
  { files: [".lando.yml", ".lando.ts"] },
  { files: [".lando.yml", ".lando.yml"] },
  { files: [".lando.local.yml"] },
])("rejects unsafe or incomplete public sample entry %j", async (change) => {
  await expect(preparePublicApps([{ ...valid, ...change }])).rejects.toThrow();
});

test("rejects a corpus with more than one app from the same repository", async () => {
  await expect(
    preparePublicApps([valid, { ...valid, repository: "Example/Project", directory: "other" }]),
  ).rejects.toThrow();
});

test("public report skips a truncated app, names repositories on request, and reuses the good cache offline", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "report-lando3-public-test-"));
  fixtures.push(sandbox);
  const cache = join(sandbox, "cache");
  const preload = join(sandbox, "stub-fetch.js");
  const good = manifest.find(({ files }) => files.length === 1);
  const broken = manifest.find(({ files }) => files.length > 1);
  if (!good || !broken) throw new Error("Public sample must include single- and multi-layer apps.");
  const repoPath = ({ repository, commit, directory }: typeof good, separator: string) =>
    `${repository}${separator}${commit}${directory ? `/${directory.split("/").map(encodeURIComponent).join("/")}` : ""}`;
  const raw = (app: typeof good, file: string) =>
    `https://raw.githubusercontent.com/${repoPath(app, "/")}/${file}`;
  const page = (app: typeof good) => `https://github.com/${repoPath(app, "/tree/")}`;
  const content = "name: fixture\nservices: {db: {api: 3, type: mysql:5.7}}\n";
  const goodUrl = raw(good, ".lando.yml");
  const brokenUrls = broken.files.map((file) => raw(broken, file));
  await writeFile(
    preload,
    `globalThis.fetch = async (url) => {
      if (process.env.FIXTURE_OFFLINE) return new Response(null, { status: 404 });
      if (url === ${JSON.stringify(goodUrl)}) return new Response(${JSON.stringify(content)});
      if (url === ${JSON.stringify(brokenUrls.at(-1))}) {
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode("recipe: lamp\\n")); },
          pull(controller) { controller.error(new Error("connection interrupted")); },
        }));
      }
      if (${JSON.stringify(brokenUrls.slice(0, -1))}.includes(url)) return new Response("name: incomplete\\n");
      return new Response(null, { status: 404 });
    };`,
  );
  const run = (offline: boolean, ...args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        preload,
        join(import.meta.dir, "report-lando3-apps.ts"),
        "--public",
        "--format=json",
        ...args,
      ],
      { env: { ...process.env, LANDO_USER_CACHE_ROOT: cache, FIXTURE_OFFLINE: offline ? "1" : "" } },
    );
  const cold = run(false, "--show-paths");
  expect(cold.exitCode).toBe(0);
  const first = JSON.parse(cold.stdout.toString());
  expect(first.publicSample).toMatchObject({
    pinned: manifest.length,
    unavailable: manifest.length - 1,
    unavailableApps: expect.arrayContaining([page(broken)]),
  });
  expect(first.apps).toEqual([expect.objectContaining({ path: page(good), outcome: "blocked" })]);
  const downloadedFiles: string[] = [];
  async function collect(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else downloadedFiles.push(await Bun.file(path).text());
    }
  }
  await collect(cache);
  expect(downloadedFiles).toEqual([content]);

  const warm = run(true);
  expect(warm.exitCode).toBe(0);
  const second = JSON.parse(warm.stdout.toString());
  expect(second.publicSample).toEqual({ pinned: manifest.length, unavailable: manifest.length - 1 });
  expect(second.outcomes).toEqual({ converted: 0, blocked: 1, refused: 0, crashed: 0 });
  expect(second).not.toHaveProperty("apps");
});
