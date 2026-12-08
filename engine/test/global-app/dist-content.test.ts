import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { parseLandofile } from "@lando/sdk/landofile";
import { ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { parse } from "yaml";
import { renderGlobalDist } from "../../src/global-app/dist-content.ts";

test("encodes global dist endpoints and filters as kind and reloads them through the shared loader", async () => {
  // Given decoded service configs produced from authored wire.
  const services = {
    mail: Schema.decodeUnknownSync(ServiceConfig)({
      type: "compose",
      image: "axllent/mailpit:latest",
      endpoints: ["http:8025", { kind: "internal", protocol: "tcp", port: 1025, name: "smtp" }],
      sysctls: { ratio: 1e-7 },
    }),
    edge: Schema.decodeUnknownSync(ServiceConfig)({
      type: "nginx",
      routes: [
        {
          hostname: "mail.lndo.site",
          filters: [
            { kind: "stripPrefix", prefix: "/api" },
            { kind: "addPrefix", prefix: "/v1" },
          ],
        },
      ],
    }),
  };

  // When the managed dist is rendered and loaded with the ordinary Landofile path.
  const yaml = renderGlobalDist(services);
  expect(yaml).toContain("kind: internal");
  expect(yaml).toContain("kind: stripPrefix");
  expect(yaml).not.toContain("_tag:");
  expect(yaml).not.toMatch(/type:\s*stripPrefix/);

  const root = await mkdtemp(join(tmpdir(), "lando-global-dist-"));
  try {
    const file = join(root, ".lando.dist.yml");
    const body = yaml.split(/\r?\n/).slice(3).join("\n");
    const parsed = await Effect.runPromise(parseLandofile({ file, cwd: root, content: body }));
    const loaded = await Effect.runPromise(
      loadAuthoredDocuments([{ file, value: parsed }], { appRoot: root, file }),
    );

    // Then decoded endpoints and filters round-trip without a second codec.
    expect(loaded.document.services?.[ServiceName.make("mail")]?.endpoints).toEqual([
      { kind: "internal", protocol: "http", port: 8025 },
      { kind: "internal", protocol: "tcp", port: 1025, name: "smtp" },
    ]);
    expect(loaded.document.services?.[ServiceName.make("mail")]?.sysctls).toEqual({ ratio: 1e-7 });
    expect(loaded.document.services?.[ServiceName.make("edge")]?.routes?.[0]).toMatchObject({
      filters: [
        { kind: "stripPrefix", prefix: "/api" },
        { kind: "addPrefix", prefix: "/v1" },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("quotes global dist strings and keys that YAML would type or reject, so they reload as written", async () => {
  // Given text values and keys that YAML 1.2 reads as booleans, null, numbers, tags, or aliases.
  const services = {
    tools: Schema.decodeUnknownSync(ServiceConfig)({
      type: "compose",
      image: "busybox:1.37",
      environment: {
        BOOL: "True",
        NONE: "~",
        SIZE: "1e3",
        HEX: "0x1F",
        RATIO: "1.5",
        TAG: "!important",
        CRON: "*/5 * * * *",
        ANCHOR: "&x",
      },
      labels: { "007": "agent", "1.0": "release" },
    }),
  };

  // When the managed dist is rendered and parsed as a Landofile.
  const body = renderGlobalDist(services).split(/\r?\n/).slice(3).join("\n");
  const parsed = await Effect.runPromise(
    parseLandofile({ file: ".lando.dist.yml", cwd: "/", content: body }),
  );

  // Then every value and key reloads as the text it was.
  expect(parsed).toMatchObject({
    services: {
      tools: {
        environment: {
          BOOL: "True",
          NONE: "~",
          SIZE: "1e3",
          HEX: "0x1F",
          RATIO: "1.5",
          TAG: "!important",
          CRON: "*/5 * * * *",
          ANCHOR: "&x",
        },
        labels: { "007": "agent", "1.0": "release" },
      },
    },
  });
});

const oversizedKey = "A".repeat(1025);

test.each([
  { environment: { [oversizedKey]: "nested", Z: "sibling" } },
  { "x-items": [{ [oversizedKey]: "list item", Z: "sibling" }] },
])("round-trips an oversized key in the global dist", async (fields) => {
  const service = Schema.decodeUnknownSync(ServiceConfig)({
    type: "compose",
    image: "busybox:1.37",
    ...fields,
  });
  const document = renderGlobalDist({ tools: service });
  const expected = {
    name: "global",
    runtime: 4,
    services: { tools: Schema.encodeSync(ServiceConfig)(service) },
  };
  expect(parse(document)).toEqual(expected);
  expect(Bun.YAML.parse(document)).toEqual(expected);
  const parsed = await Effect.runPromise(
    parseLandofile({ file: ".lando.dist.yml", cwd: "/", content: document }),
  );
  expect(parsed).toEqual(expected);
});
