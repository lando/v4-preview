import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLandofile } from "@lando/sdk/landofile";
import { compileRecipeSource, renderCompiledRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath, NamedLandofile } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { loadCompiledLandofile } from "../src/compiled-loader.ts";
import { consumeSites } from "../src/compiled-sites.ts";
import { loadAuthoredDocuments } from "../src/root-compile.ts";
import { emitCompiledLandofileYaml } from "../src/serializer.ts";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts } from "./support.ts";

test("compiled input reports independent assignment errors at their list indexes", async () => {
  const error = await Effect.runPromise(
    Effect.flip(
      loadCompiledLandofile({
        stage: "composed",
        context: { appRoot: AbsolutePath.make("/app"), env: {} },
        document: {
          services: { web: { environment: ["A=1", "BARE"] } },
          tooling: { task: { cmd: "echo ok", env: ["=bad"] } },
        },
        pendingSites: [],
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "LandofileLoadError",
    failures: [
      { issues: [{ path: ["services", "web", "environment", 1], reason: "environment.bare-entry" }] },
      { issues: [{ path: ["tooling", "task", "env", 0], reason: "environment.empty-name" }] },
    ],
  });
});

test("retains origins across dependency shorthand, label lists and build-argument lists", async () => {
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: "/app/.lando.yml",
          value: {
            services: {
              web: {
                depends_on: ["{{ app.name }}"],
                labels: ["LABEL={{ app.name }}", "bare"],
                build: { context: ".", args: ["ARG={{ app.name }}"] },
              },
            },
          },
        },
      ],
      { appRoot: "/app", file: "/app/.lando.yml" },
    ),
  );
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([
    ["services", "web", "depends_on", 0, "service"],
    ["services", "web", "labels", "LABEL"],
    ["services", "web", "build", "args", "ARG"],
  ]);
  const resolved = consumeSites({
    document: compiled.document,
    pendingSites: compiled.pendingSites,
    context: { app: { name: "resolved" } },
    scopes: ["app"],
  });
  if (Result.isFailure(resolved)) throw resolved.failure;
  expect(resolved.success.document).toMatchObject({
    services: {
      web: {
        depends_on: [{ service: "resolved" }],
        labels: { LABEL: "resolved", bare: "" },
        build: { args: { ARG: "resolved" } },
      },
    },
  });
});

test.each(["SecretRef", "BoundText"])("rejects loaded %s objects at the load site", async (_tag) => {
  const root = await mkdtemp(join(tmpdir(), "lando-loaded-binding-"));
  try {
    await Bun.write(join(root, "payload.json"), JSON.stringify({ _tag, reference: "DB" }));
    await Bun.write(join(root, ".lando.yml"), "x-loaded: \"{{ load('./payload.json') }}\"\n");
    const result = await Effect.runPromise(
      Effect.result(
        loadLandofileLayers(root, join(root, ".lando.yml"), {
          ports: makeTestLandofilePorts(root),
          templates: { modules: [] },
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [{ path: ["x-loaded"], source: { file: join(root, ".lando.yml") } }],
      });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("serializes pending ASTs and typed references as source intent without activating literal data", async () => {
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: "/app/.lando.yml",
          value: {
            "x-pending": "{{ app.name }}",
            "x-foreign": "echo ${{ github.sha }} / $${HOME} / {{{{ literal",
            "x-legacy": "$${{ github.sha }}",
            "x-mixed": "echo ${{ fromJSON('{{') }} from {{ app.name }}",
            services: {
              web: {
                environment: {
                  ESCAPED: "$${secret:X}",
                  REF: "${secret:X}",
                  COMPOSITE: '{{ concat("x-", url.encodeComponent(secrets.X)) }}',
                  CURLY: "{{{{ literal",
                  DOLLAR: "$$${literal}",
                  HASH: 'pa#ss "quoted"',
                },
              },
            },
          },
        },
      ],
      { appRoot: "/app", file: "/app/.lando.yml" },
    ),
  );
  const yaml = emitCompiledLandofileYaml(compiled);
  const root = await mkdtemp(join(tmpdir(), "lando-compiled-roundtrip-"));
  try {
    await Bun.write(join(root, ".lando.yml"), yaml);
    const reloaded = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(join(root, "cache")),
        templates: { modules: [] },
      }),
    );
    expect(reloaded.pendingSites.map((site) => site.template)).toEqual(
      compiled.pendingSites.map((site) => site.template),
    );
    const resolve = ({ document, pendingSites }: typeof compiled) =>
      Result.getOrThrow(
        consumeSites({ document, pendingSites, context: { app: { name: "demo" } }, scopes: ["app"] }),
      );
    const resolved = resolve(reloaded);
    expect(resolved.document).toEqual(resolve(compiled).document);
    expect(resolved.document).toMatchObject({
      "x-foreign": "echo ${{ github.sha }} / ${HOME} / {{ literal",
      "x-legacy": "${{ github.sha }}",
      "x-mixed": "echo ${{ fromJSON('{{') }} from demo",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads a compiled recipe carrier without compiling equal-looking option data", async () => {
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "bundled",
        packageName: "recipe",
        recipeId: "demo",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: {},
      optionTypes: {},
      assets: [],
      template: {
        expression: {
          kind: "ObjectLiteral",
          entries: [
            { key: "x-authored", value: { kind: "Literal", value: "{{ app.name }}" } },
            {
              key: "x-option",
              value: { kind: "Path", head: "options", segments: [{ type: "prop", name: "text" }] },
            },
          ],
        },
      },
    },
    { text: "{{ app.name }}" },
    { appRoot: AbsolutePath.make("/app"), env: {} },
  );
  if (Result.isFailure(rendered)) throw rendered.failure;
  const loaded = await Effect.runPromise(loadCompiledLandofile(rendered.success));
  const materialized = consumeSites({
    document: loaded.document,
    pendingSites: loaded.pendingSites,
    context: { app: { name: "resolved" } },
    scopes: ["app"],
  });
  expect(Result.isSuccess(materialized)).toBe(true);
  if (Result.isSuccess(materialized))
    expect(materialized.success).toMatchObject({
      document: { "x-authored": "resolved", "x-option": "{{ app.name }}" },
      pendingSites: [],
    });
});

test("serializes materialized route facts by their member and reloads them unchanged", async () => {
  // Given service environments that read each route fact, including an encoded concat
  const facts = (service: string) => ({
    url: { _tag: "RouteText", parts: [{ service, encoding: "raw" }] },
    hostname: { _tag: "RouteText", parts: [{ service, member: "hostname", encoding: "raw" }] },
    origin: { _tag: "RouteText", parts: [{ service, member: "origin", encoding: "raw" }] },
    publicPort: { _tag: "RouteText", parts: [{ service, member: "publicPort", encoding: "raw" }] },
    scheme: { _tag: "RouteText", parts: [{ service, member: "scheme", encoding: "raw" }] },
  });
  const context = { services: { web: facts("web"), api: facts("api") } };
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: "/app/.lando.yml",
          value: {
            services: {
              api: {},
              web: {
                environment: {
                  HOST: "{{ service.hostname }}",
                  ORIGIN: "{{ url.encodeComponent(services.api.origin) }}/x",
                  PORT: "{{ service.publicPort }}",
                  SCHEME: "{{ services.api.scheme }}",
                  URL: "{{ services.api.url }}",
                },
              },
            },
          },
        },
      ],
      { appRoot: "/app", file: "/app/.lando.yml" },
    ),
  );
  const materialize = (document: unknown, pendingSites: typeof compiled.pendingSites) =>
    Result.getOrThrow(consumeSites({ document, pendingSites, context, scopes: ["services"] }));
  const consumed = materialize(compiled.document, compiled.pendingSites);
  expect(consumed.document).toMatchObject({
    services: {
      web: {
        environment: {
          HOST: facts("web").hostname,
          ORIGIN: {
            _tag: "RouteText",
            parts: [{ service: "api", member: "origin", encoding: "uri-component" }, "/x"],
          },
          URL: facts("api").url,
          PORT: facts("web").publicPort,
          SCHEME: facts("api").scheme,
        },
      },
    },
  });
  // When
  const yaml = emitCompiledLandofileYaml({
    ...compiled,
    document: Schema.decodeUnknownSync(NamedLandofile)(consumed.document),
    pendingSites: consumed.pendingSites,
  });
  // Then each part is spelled by its member and reloading reproduces the descriptors
  expect(yaml).toContain('services["web"].hostname');
  expect(yaml).toContain('url.encodeComponent(services["api"].origin)');
  expect(yaml).toContain('services["api"].url');
  const root = await mkdtemp(join(tmpdir(), "lando-compiled-route-facts-"));
  try {
    await Bun.write(join(root, ".lando.yml"), yaml);
    const reloaded = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(join(root, "cache")),
        templates: { modules: [] },
      }),
    );
    expect(materialize(reloaded.document, reloaded.pendingSites).document).toEqual(consumed.document);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writes recipe list entries with their authored KEY= prefix and reloads them", async () => {
  // Given
  const labels = ["$${KEY}={{ app.name }}", "PLAIN={{ app.name }}", "$${LIT}=$${X}"];
  const environment = ["TOKEN=${secret:A}"];
  const config = { services: { web: { type: "nginx", labels, environment } } };
  const manifest = Result.getOrThrow(
    compileRecipeSource(
      { id: "example", title: "Example", description: "Example", version: "1.0.0", config },
      { sourceKind: "local", packageName: "example", assets: [] },
    ),
  );
  const compiled = Result.getOrThrow(
    renderCompiledRecipeSnapshot(manifest.snapshot, {}, { appRoot: AbsolutePath.make("/app"), env: {} }),
  );
  // When
  const written = await Effect.runPromise(
    parseLandofile({ file: "/app/.lando.yml", cwd: "/app", content: emitCompiledLandofileYaml(compiled) }),
  );
  const reloaded = await Effect.runPromise(
    loadAuthoredDocuments([{ file: "/app/.lando.yml", value: written }], {
      appRoot: "/app",
      file: "/app/.lando.yml",
    }),
  );
  // Then
  expect(written).toEqual(config);
  expect(reloaded.document).toMatchObject({
    services: {
      web: {
        labels: { "$${KEY}": "{{ app.name }}", PLAIN: "{{ app.name }}", "$${LIT}": "${X}" },
        environment: { TOKEN: { _tag: "SecretRef", reference: "A" } },
      },
    },
  });
  expect(reloaded.pendingSites.map((site) => site.path)).toEqual([
    ["services", "web", "labels", "$${KEY}"],
    ["services", "web", "labels", "PLAIN"],
  ]);
});

test("writes recipe extra_hosts entries as authored and reloads their load-time hostnames", async () => {
  // Given a literal hostname with a plan-time address, and a hostname read from the host environment
  const extraHosts = [
    "peer.test={{ app.name }}.internal",
    "{{ default(env.PEER_HOST, 'peer2.test') }}=192.0.2.{{ app.name | length }}",
    "lit.test:192.0.2.8",
  ];
  const config = { services: { web: { type: "nginx", extra_hosts: extraHosts } } };
  const manifest = Result.getOrThrow(
    compileRecipeSource(
      { id: "example", title: "Example", description: "Example", version: "1.0.0", config },
      { sourceKind: "local", packageName: "example", assets: [] },
    ),
  );
  const compiled = Result.getOrThrow(
    renderCompiledRecipeSnapshot(manifest.snapshot, {}, { appRoot: AbsolutePath.make("/app"), env: {} }),
  );
  // When the generated Landofile is written and loaded with a pinned host environment
  const yaml = emitCompiledLandofileYaml(compiled);
  const root = await mkdtemp(join(tmpdir(), "lando-compiled-extra-hosts-"));
  try {
    await Bun.write(join(root, ".lando.yml"), yaml);
    const reloaded = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(join(root, "cache")),
        templates: {
          modules: [],
          context: { env: { PEER_HOST: "peer2.example" }, scope: "test", bootstrapLevel: "minimal" },
        },
      }),
    );
    // Then each entry is written as one expression site in the canonical expression spelling
    expect(yaml).toBe(
      [
        "services:",
        "  web:",
        "    type: nginx",
        "    extra_hosts:",
        '      - "peer.test={{ app.name }}.internal"',
        `      - '{{ default(env.PEER_HOST, "peer2.test") }}=192.0.2.{{ length(app.name) }}'`,
        "      - lit.test:192.0.2.8",
        "",
      ].join("\n"),
    );
    // And each hostname resolves at load and each address at plan time
    const resolved = consumeSites({
      document: reloaded.document,
      pendingSites: reloaded.pendingSites,
      context: { app: { name: "demo" } },
      scopes: ["app"],
    });
    if (Result.isFailure(resolved)) throw resolved.failure;
    expect(resolved.success.document).toMatchObject({
      services: {
        web: {
          extra_hosts: {
            "peer.test": "demo.internal",
            "peer2.example": "192.0.2.4",
            "lit.test": "192.0.2.8",
          },
        },
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
