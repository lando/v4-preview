import { expect, test } from "bun:test";
import { mergeLandofiles } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

test("bare lifecycle events prefer appserver but task events follow their tooling", async () => {
  const input = documentSet([
    document(
      ".lando.yml",
      `services:
  database: {type: mysql:8.0}
  appserver: {type: php:8.3}
tooling: {inspect: {service: database, cmd: id}}
events:
  post-start: [php script.php]
  pre-inspect: [echo inspect]
`,
    ),
  ]);

  const { outputs } = await Effect.runPromise(testTranslator.translate(input));
  expect(outputs[0]?.fragment).toMatchObject({
    events: {
      "post-start": [{ cmd: "php script.php", service: "appserver" }],
      "pre-inspect": [{ cmd: "echo inspect" }],
    },
    tooling: { inspect: { service: "database" } },
  });
});

test("a higher layer can clear a translated primary without changing legacy event defaults", async () => {
  const input = documentSet([
    document(
      ".lando.yml",
      `services:
  first: {type: node:24}
  web: {type: node:24}
  worker: {api: 4, image: alpine, primary: true}
events: {post-start: [echo ready]}
`,
    ),
    document(".lando.local.yml", "services: {worker: {primary: false}}"),
  ]);

  const { outputs } = await Effect.runPromise(testTranslator.translate(input));
  const layers = await Effect.runPromise(
    Effect.forEach(outputs, ({ fragment }) =>
      Schema.decodeUnknownEffect(LandofileAuthoringFragment)(fragment),
    ),
  );

  expect(outputs.find(({ targetLayer }) => targetLayer === "canonical")?.fragment).toMatchObject({
    primary: "worker",
    events: { "post-start": [{ cmd: "echo ready", service: "worker" }] },
  });
  const effective = mergeLandofiles(layers);
  expect(effective).not.toHaveProperty("primary");
  expect(effective).not.toHaveProperty("services.worker.primary");
  expect(effective.events).toEqual({ "post-start": [{ cmd: "echo ready", service: "first" }] });
});

test("elects the first converted claimant and reports each omitted legacy claim", async () => {
  const input = documentSet([
    document(
      ".lando.yml",
      `services:
  bad/name: {api: 4, image: alpine, primary: true}
  blocked: {api: 4, image: {ssh: true}, primary: true}
  worker: {api: 4, image: alpine, primary: true}
  web: {api: 4, image: alpine, primary: true}
`,
    ),
  ]);

  const { outputs, diagnostics } = await Effect.runPromise(testTranslator.translate(input));

  expect(outputs[0]?.fragment).toHaveProperty("primary", "worker");
  expect(
    diagnostics
      .filter(({ kind, keyPath }) => kind === "dropped" && keyPath.at(-1) === "primary")
      .map(({ sourceId, keyPath }) => [String(sourceId), keyPath]),
  ).toEqual(["bad/name", "blocked", "web"].map((name) => [".lando.yml", ["services", name, "primary"]]));
});

test("keeps bare event steps on the legacy primary even when its service was blocked", async () => {
  const input = documentSet([
    document(
      ".lando.yml",
      `services:
  blocked: {api: 4, image: {ssh: true}, primary: true}
  worker: {api: 4, image: alpine, primary: true}
events: {post-start: [echo ready]}
`,
    ),
  ]);

  const { outputs } = await Effect.runPromise(testTranslator.translate(input));

  expect(outputs[0]?.fragment).toMatchObject({
    primary: "worker",
    events: { "post-start": [{ cmd: "echo ready", service: "blocked" }] },
  });
});
