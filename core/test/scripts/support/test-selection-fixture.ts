import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestInventoryOptions } from "../../../../scripts/test-ownership.ts";
import { type TestSelection, UNIT_SHARD_COUNT } from "../../../../scripts/test-selections.ts";

export const createTestSelectionFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-test-selection-"));
  const put = async (path: string, content = "export {};\n") => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  const child = Bun.spawn(["git", "init", "-q"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  await put("package.json", JSON.stringify({ workspaces: ["pkg"] }));
  await put("pkg/package.json", JSON.stringify({ name: "@fixture/pkg" }));
  await put("pkg/test/unit.test.ts");
  await put("pkg/test/live.integration.test.ts");
  const selections = [
    {
      id: "live",
      paths: ["pkg/test/live.integration.test.ts"],
      jobs: [{ workflow: "ci.yml", job: "live" }],
      needs: "Fixture socket",
      liveProvider: true,
    },
  ] as const satisfies readonly TestSelection[];
  const workflow = async (
    run = "bun run test:selection live",
    shards: readonly number[] = Array.from({ length: UNIT_SHARD_COUNT }, (_, i) => i + 1),
    options: { readonly if?: boolean | string; readonly unitRun?: string; readonly uploads?: boolean } = {},
  ) => {
    const upload = options.uploads === false ? [] : [{ uses: "./.github/actions/upload-test-results" }];
    await put(
      ".github/workflows/ci.yml",
      Bun.YAML.stringify({
        jobs: {
          live: { steps: [{ run, ...(options.if === undefined ? {} : { if: options.if }) }, ...upload] },
          "unit-tests-linux-x64-shard": {
            strategy: { matrix: { shard: shards } },
            steps: [
              { run: options.unitRun ?? `bun run test:unit:shard \${{ matrix.shard }}/${UNIT_SHARD_COUNT}` },
              ...upload,
            ],
          },
        },
      }),
    );
  };
  await workflow();
  const options: TestInventoryOptions = {
    root,
    selections,
    presets: [],
    planChecks: [],
    manual: {},
    expectedSkips: [],
    workflowRoot: join(root, ".github/workflows"),
  };
  return {
    root,
    put,
    workflow,
    selections,
    options,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
};
