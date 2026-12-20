import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { TemplateEvent } from "@lando/sdk/events";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { runCli } from "../../src/cli/index";
import { observeTemplateAcquire } from "../../src/cli/templates/lifecycle";
import { makeTestEventService } from "../../src/testing/test-runtime-events";

test("failed acquisition settles without exposing source details", async () => {
  const events: LandoEvent[] = [];
  const result = await Effect.runPromise(
    observeTemplateAcquire("index", Effect.fail("private fixture detail")).pipe(
      Effect.flip,
      Effect.provideService(EventService, makeTestEventService(events)),
    ),
  );
  expect(result).toBe("private fixture detail");
  expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
    { _tag: "pre-template-acquire", scope: "template", sourceKind: "index" },
    { _tag: "post-template-acquire", scope: "template", sourceKind: "index", outcome: "failure" },
  ]);
});

test("describe observes one outer acquisition for local and bundled templates", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-template-lifecycle-"));
  try {
    const cwd = join(root, "projects");
    await mkdir(join(cwd, "local"), { recursive: true });
    await mkdir(join(cwd, "malformed"));
    await writeFile(
      join(cwd, "local", "template.yml"),
      "id: local-module\ntitle: Local module\ndescription: Fixture module.\nversion: 1.0.0\nextends: drupal-module\n",
    );
    await writeFile(join(cwd, "malformed", "template.yml"), "id: [");
    const env = {
      PATH: process.env.PATH,
      LANDO_PROVIDER: "no-such-provider",
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
    };

    for (const fixture of [
      { ref: "drupal-module", kind: "bundled", id: "drupal-module" },
      { ref: "./local", kind: "local", id: "local-module" },
      { ref: "./malformed", kind: "local", id: undefined },
    ]) {
      const events: LandoEvent[] = [];
      const io = createBufferedRendererIO({ stdin: "" });
      let exit = 0;
      await runCli({
        argv: ["create", fixture.ref, "destination", "--describe", "--format=json"],
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context: {
          cwd,
          env,
          io,
          serviceLayers: [Layer.succeed(EventService, makeTestEventService(events))],
          setExitCode: (value) => {
            exit = value;
          },
        },
      });
      expect(exit).toBe(fixture.id === undefined ? 1 : 0);
      const response = JSON.parse(io.stdout());
      if (fixture.id === undefined) {
        expect(response.error._tag).toBe("TemplateManifestError");
      } else {
        expect(response.result).toMatchObject({ source: fixture.kind, id: fixture.id });
      }
      const observed = events.filter((event) => "scope" in event && event.scope === "template");
      expect(observed.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
        { _tag: "pre-template-acquire", scope: "template", sourceKind: fixture.kind },
        {
          _tag: "post-template-acquire",
          scope: "template",
          sourceKind: fixture.kind,
          outcome: fixture.id === undefined ? "failure" : "success",
        },
      ]);
      expect(Schema.is(Schema.Tuple([TemplateEvent, TemplateEvent]))(observed)).toBe(true);
      expect((await readdir(cwd)).sort()).toEqual(["local", "malformed"]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
