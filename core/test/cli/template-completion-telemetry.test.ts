import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { type TelemetryRecord, TelemetrySinks, layer } from "@lando/telemetry/service";
import { Effect, Layer } from "effect";
import { runCli } from "../../src/cli/index";
import { observeTemplatePublication } from "../../src/cli/templates/lifecycle";

const captureTelemetry = (enabled: boolean) => {
  const records: TelemetryRecord[] = [];
  const transport = layer(enabled).pipe(
    Layer.provide(
      Layer.succeed(TelemetrySinks, [
        {
          id: "capture",
          record: (event, data) =>
            Effect.sync(() => {
              records.push({ event, data });
            }),
        },
      ]),
    ),
  );
  return { records, transport };
};

test("native create sends only coarse completion data through the opted-in transport", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-template-telemetry-"));
  try {
    await mkdir(join(root, "fixture", "files"), { recursive: true });
    // A local template can use a packaged ID, but that does not make it bundled.
    await writeFile(
      join(root, "fixture", "template.yml"),
      [
        "id: drupal-module",
        "title: Synthetic local title",
        "description: Synthetic local description",
        "version: 1.0.0",
      ].join("\n"),
    );
    await writeFile(join(root, "fixture", "files", "private-seed.txt"), "synthetic fixture content");
    const enabled = captureTelemetry(true);
    const disabled = captureTelemetry(false);
    const run = async ({ transport }: ReturnType<typeof captureTelemetry>, ...argv: string[]) => {
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            LANDO_PROVIDER: "no-such-provider",
            LANDO_USER_CONF_ROOT: join(root, "conf"),
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
          },
          io,
          serviceLayers: [transport],
          setExitCode: (code) => {
            exit = code;
          },
        },
      });
      expect(exit, io.stdout() + io.stderr()).toBe(0);
    };

    await run(enabled, "create", "./fixture", "preview", "--dry-run");
    expect(enabled.records).toEqual([]);
    await run(enabled, "create", "./fixture", "local-result");
    expect(await readFile(join(root, "local-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    await run(enabled, "create", "drupal-module", "bundled-result", "--answer", "project=synthetic_answer");
    expect(enabled.records).toEqual([
      { event: "template-completion", data: { sourceKind: "local", stepKinds: [], outcome: "success" } },
      {
        event: "template-completion",
        data: { sourceKind: "bundled", stepKinds: [], outcome: "success", templateId: "drupal-module" },
      },
    ]);
    await run(disabled, "create", "./fixture", "disabled-result");
    expect(await readFile(join(root, "disabled-result", "private-seed.txt"), "utf8")).toBe(
      "synthetic fixture content",
    );
    expect(disabled.records).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed publication retains its error and records only the coarse outcome", async () => {
  const { records, transport } = captureTelemetry(true);
  const error = new Error("synthetic path and content details");
  const exit = await Effect.runPromise(
    observeTemplatePublication({ sourceKind: "git" }, Effect.fail(error)).pipe(
      Effect.provide(transport),
      Effect.exit,
    ),
  );
  expect(exit._tag).toBe("Failure");
  expect(records).toEqual([
    { event: "template-completion", data: { sourceKind: "git", stepKinds: [], outcome: "failure" } },
  ]);
});
