import { expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles, reset, validateConfigTranslateResult } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Result, Schema } from "effect";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { LANDO3_PHP_APACHE } from "./fixtures/lando3-defaults.ts";
import { makeTestTranslator as makeLando3ConfigTranslator } from "./fixtures/test-ports.ts";

const translate = (text: string) => {
  const fake = fakeDecomposers();
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    redactor: createRedactor("secrets"),
  });
  return Effect.runPromise(translator.translate(documentSet([document(".lando.yml", text)])));
};

test("replaces a versioned MailHog with Mailpit, keeping mail wiring and its UI publication", async () => {
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator().translate(
      documentSet([
        document(
          ".lando.yml",
          `
name: dev-mail
services:
  appserver: {type: php:8.3}
  mail: {type: 'mailhog:v1.0.0', hogfrom: [appserver], services: {image: 'old/arm64:latest'}}
proxy: {mail: ['mail.demo:80']}
`,
        ),
        document(
          ".lando.local.yml",
          `
services:
  mail:
    overrides: {image: 'other/arm64:latest', entrypoint: [before], command: [MailHog], ports: ['9001:80']}
`,
        ),
      ]),
    ),
  );
  const effective = mergeLandofiles(
    result.outputs.map(({ fragment }) => Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment)),
  );
  expect(effective).toMatchObject({
    services: {
      mail: {
        type: "mailpit",
        mailFrom: ["appserver"],
        ports: ["9001:8025"],
        routes: [{ hostname: "mail.demo" }],
      },
    },
  });
  expect(effective).not.toHaveProperty("services.mail.image");
  expect(effective).not.toHaveProperty("services.mail.command");
  expect(effective).not.toHaveProperty("services.mail.entrypoint");
  expect(
    result.diagnostics.filter(({ kind, keyPath }) => kind === "needs-review" && keyPath.at(-1) === "type"),
  ).toContainEqual(expect.objectContaining({ keyPath: ["services", "mail", "type"] }));
  for (const [sourceId, section, key] of [
    [".lando.yml", "services", "image"],
    [".lando.local.yml", "overrides", "image"],
    [".lando.local.yml", "overrides", "entrypoint"],
    [".lando.local.yml", "overrides", "command"],
  ]) {
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "dropped",
        sourceId,
        keyPath: ["services", "mail", section, key],
      }),
    );
  }
});

test.each(["", ", hogfrom: false"])("does not wire MailHog without senders (%s)", async (senders) => {
  const result = await translate(`services: {appserver: {type: php:8.3}, mail: {type: mailhog${senders}}}`);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.mail", { type: "mailpit", mailFrom: false });
});

test("does not convert MailHog already authored in a Lando 4 file", async () => {
  const dist = { lando: "^4", services: { mail: { type: "mailhog" } } };
  const result = await Effect.runPromise(
    makeLando3ConfigTranslator().translate({
      ...documentSet([
        document(".lando.dist.yml", 'lando: "^4"\nservices: {mail: {type: mailhog}}\n'),
        document(".lando.yml", "services: {mail: {overrides: {environment: {MH_UI_WEB_PATH: /mail}}}}"),
      ]),
      currentLowerV4Fragments: [{ layerId: "dist", fragment: dist }],
    }),
  );
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["canonical"]);
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.mail.type");
  expect(result.outputs[0]?.fragment).toHaveProperty("services.mail.environment.MH_UI_WEB_PATH", "/mail");
});

test("publishes the port the web server has now for a type that left port 80", async () => {
  const { outputs, diagnostics } = await translate(`
services:
  java: {type: 'tomcat:10', overrides: {ports: ['9002:80', '127.0.0.1:9003:80/tcp', '9004:8009']}}
  web: {type: 'php:8.3', overrides: {ports: ['9005:80']}}
`);
  expect(outputs[0]?.fragment).toMatchObject({
    services: {
      java: { ports: ["9002:8080", "127.0.0.1:9003:8080/tcp", "9004:8009"] },
      web: { ports: ["9005:80"] },
    },
  });
  expect(diagnostics.filter(({ keyPath }) => keyPath.at(-1) === "ports")).toEqual([
    expect.objectContaining({ kind: "rewritten", keyPath: ["services", "java", "overrides", "ports"] }),
  ]);
});

test("keeps only honored credentials when translating catalog services", async () => {
  const result = await translate(`services:
  cache: {type: "redis:7", password: actual, creds: {user: ignored, password: ignored}}
  admin: {type: "phpmyadmin:5", creds: {user: root, password: kept, database: ignored}}
  db: {type: "mysql:8.0", creds: {password: actual}}
  empty: {type: "mysql:8.0", creds: {}}
`);

  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        cache: { type: "redis:7", creds: { password: "actual" } },
        // Lando 4 refuses phpMyAdmin over databases whose logins differ, and root's is the same everywhere.
        admin: { type: "phpmyadmin:5", creds: { user: "root", password: "lando" } },
        db: { type: "mysql:8.0", creds: { user: "mysql", password: "actual", database: "database" } },
        empty: { type: "mysql:8.0", creds: { user: "mysql", password: "mysql", database: "database" } },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => [kind, keyPath])).toEqual([
    ["dropped", ["services", "cache", "creds", "user"]],
    ["dropped", ["services", "cache", "creds", "password"]],
    ["dropped", ["services", "admin", "creds", "user"]],
    ["dropped", ["services", "admin", "creds", "password"]],
    ["dropped", ["services", "admin", "creds", "database"]],
    ["needs-review", ["services", "db", "creds"]],
    ["needs-review", ["services", "empty", "creds"]],
  ]);
});

test.each(["api: 4, type: lando", "type: lando, services: {image: 'alpine:3.21'}"])(
  "carries legacy healthcheck identity through %s",
  async (service) => {
    // Given
    const text = `services: {web: {${service}, healthcheck: {command: "id -u", user: "1001:1002", retry: 3, delay: 1000}}}`;
    // When
    const result = await translate(text);
    // Then
    expect(result.outputs).toHaveLength(1);
    const fragment = result.outputs[0]?.fragment;
    expect(
      Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(fragment),
    ).toMatchObject({
      services: {
        web: { readiness: { command: "id -u", user: "1001:1002", retries: 3, intervalSeconds: 1 } },
      },
    });
    expect(result.diagnostics.filter((entry) => entry.kind === "dropped")).toEqual([]);
  },
);

test.each(["api: 4, type: lando", "type: lando, services: {image: 'alpine:3.21'}"])(
  "reports an invalid legacy healthcheck identity through %s",
  async (service) => {
    // Given
    const text = `services: {web: {${service}, healthcheck: {command: "id -u", user: "bad user"}}}`;
    // When
    const result = await translate(text);
    // Then
    expect(result.outputs).toEqual([]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "unsupported", keyPath: ["services", "web", "healthcheck", "user"] }),
    );
  },
);

test.each([
  ["overrides: {privileged: maybe}", ["overrides", "privileged"], "privileged"],
  ["overrides: {shm_size: 0}", ["overrides", "shm_size"], "greater than 0"],
  ["overrides: {deploy: {resources: {limits: {cpus: half}}}}", ["overrides", "deploy"], "limits.cpus"],
])(
  "reports a legacy Compose knob value Lando 4 cannot realize at its source: %s",
  async (overrides, path, detail) => {
    // Given
    const text = `services: {web: {type: "php:8.3", ${overrides}}}`;
    const input = documentSet([document(".lando.yml", text)]);
    const translator = makeLando3ConfigTranslator({
      decomposers: fakeDecomposers().decomposers,
      redactor: createRedactor("secrets"),
    });
    // When
    const result = await Effect.runPromise(translator.translate(input));
    // Then the conversion writes nothing, and core's final validator accepts the located diagnostic.
    expect(result.outputs).toEqual([]);
    const finding = result.diagnostics.find((entry) => entry.kind === "unsupported");
    expect(finding).toMatchObject({ sourceId: ".lando.yml", keyPath: ["services", "web", ...path] });
    expect(finding?.span).toBeDefined();
    expect(finding?.message).toContain(detail);
    expect(Result.isSuccess(validateConfigTranslateResult(input, result))).toBe(true);
  },
);

test.each([
  ["'test -r /root/check'", { command: "test -r /root/check", user: "root" }],
  ['["test", "-r", "/root/check"]', { command: ["test", "-r", "/root/check"], user: "root" }],
  ["{command: id, delay: 250}", { command: "id", user: "root", intervalSeconds: 0.25 }],
  ["{command: id, user: '1002', delay: 250}", { command: "id", user: "1002", intervalSeconds: 0.25 }],
])("preserves Lando 3 readiness identity and delay for %s", async (healthcheck, readiness) => {
  const { outputs } = await translate(
    `services: {db: {type: mysql:8.0, user: '1001', healthcheck: ${healthcheck}}}`,
  );
  expect(outputs[0]?.fragment).toMatchObject({ services: { db: { user: "1001", readiness } } });
});

test.each([
  {
    firstCheck: "'id -u'",
    later: "meUser: www-data",
    expected: { user: "www-data", readiness: { command: "id -u", user: "root" } },
  },
  {
    firstCheck: "{command: id, user: www-data}",
    later: "healthcheck: {delay: 1000}",
    expected: { readiness: { command: "id", user: "www-data", intervalSeconds: 1 } },
  },
  {
    firstCheck: "{command: id, user: www-data, retry: 2}",
    later: "healthcheck: ping",
    expected: { readiness: { command: "ping", user: "root" } },
  },
])("keeps the probe identity when converting $later separately", async ({ firstCheck, later, expected }) => {
  const base = document(
    ".lando.yml",
    `name: app\nservices: {web: {type: php:8.3, healthcheck: ${firstCheck}}}`,
  );
  const local = document(".lando.local.yml", `services: {web: {${later}}}`);
  const translator = makeLando3ConfigTranslator();
  const first = await Effect.runPromise(translator.translate(documentSet([base])));
  const canonical = first.outputs[0]?.fragment;
  if (!canonical) throw new Error("expected a converted canonical layer");
  const second = await Effect.runPromise(
    translator.translate({
      ...documentSet([document(".lando.yml", "name: app\nlando: ^4\n"), local]),
      mode: "single-layer",
      selectedSourceIds: [local.sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: [{ layerId: "canonical", fragment: canonical }],
    }),
  );
  const effective = mergeLandofiles(
    [canonical, ...second.outputs.map(({ fragment }) => fragment)].map((fragment) =>
      Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment),
    ),
  );
  expect(effective).toMatchObject({ services: { web: expected } });
  expect(effective).not.toHaveProperty("services.web.readiness.retries");
});

test("runs the check as root on a service whose user comes from meUser", async () => {
  const { outputs } = await translate(
    "services: {web: {type: 'php:8.3', meUser: www-data, healthcheck: 'id -u'}}",
  );
  expect(outputs[0]?.fragment).toMatchObject({
    services: { web: { user: "www-data", readiness: { command: "id -u", user: "root" } } },
  });
});

test.each([
  ["certs: true", "true", ["certs"]],
  ["", "true", ["command"]],
  ["certs: false", "false", null],
])("reports an API 4 certificate path change when configured as %s", async (certs, enabled, path) => {
  const { outputs, diagnostics } = await translate(`
services:
  web:
    api: 4
    type: lando
    image: alpine:3
    command: [test, -r, /etc/lando/certs/cert.crt]
    ${certs}
`);
  expect(outputs[0]?.fragment).toMatchObject({ services: { web: { tls: { cert: enabled === "true" } } } });
  const notes = diagnostics.filter(({ remediation }) => remediation?.includes("LANDO_SERVICE_CERT"));
  expect(notes.map(({ kind, keyPath }) => [kind, keyPath])).toEqual(
    path === null ? [] : [["needs-review", ["services", "web", ...path]]],
  );
});

test("runs a catalog service healthcheck once at start, not as a container monitor", async () => {
  // Given
  const text = 'services: {web: {type: "php:8.3", healthcheck: {command: "exit 7", user: "root"}}}';
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toMatchObject({ services: { web: { type: "php:8.3" } } });
  const fragment = Schema.decodeUnknownSync(LandofileAuthoringFragment)(result.outputs[0]?.fragment);
  expect(fragment).not.toHaveProperty("services.web.healthcheck");
  expect(fragment).toMatchObject({
    services: { web: { readiness: { command: "exit 7", user: "root" } } },
  });
});

for (const service of ["api: 4, type: lando", "type: lando, services: {image: 'alpine:3.21'}"]) {
  test.each([
    { authored: "false", expected: false },
    { authored: '"test -f ready"', expected: { command: "test -f ready", user: "root" } },
    {
      authored: '["ready", "literal argument"]',
      expected: { command: ["ready", "literal argument"], user: "root" },
    },
    {
      authored: '{command: ["ready"], retry: 0, delay: 0}',
      expected: { command: ["ready"], user: "root", retries: 0, intervalSeconds: 0 },
    },
  ])(
    `maps lifecycle healthcheck forms to readiness for ${service}: $authored`,
    async ({ authored, expected }) => {
      // Given
      const text = `services: {web: {${service}, healthcheck: ${authored}, overrides: {healthcheck: {test: [CMD, native], interval: 1s, timeout: 2s}}}}`;
      // When
      const result = await translate(text);
      // Then
      expect(result.outputs).toHaveLength(1);
      const fragment = Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(
        result.outputs[0]?.fragment,
      );
      expect(fragment).toMatchObject({
        services: {
          web: {
            readiness: expected,
            healthcheck: { test: ["CMD", "native"], interval: "1s", timeout: "2s" },
          },
        },
      });
    },
  );
}

test.each([
  ["", "webapps/ROOT", "type"],
  [', webroot: "."', "webapps/ROOT", "webroot"],
  [', webroot: "/site"', "site/webapps/ROOT", "webroot"],
])("translates the legacy Tomcat ROOT webapp with options %s", async (options, webroot, authored) => {
  // Given / When: a complete Lando 3 document deploys webapps under its source webroot.
  const result = await translate(`services: {java: {type: "tomcat:10"${options}}}`);
  // Then: the translated service selects ROOT and flags other webapps for review.
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        java: {
          type: "tomcat:10",
          webroot,
        },
      },
    },
  ]);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ kind: "needs-review", keyPath: ["services", "java", authored] }),
  ]);
});

test("lowers catalog services when a document declares database and node", async () => {
  // Given / When
  const result = await translate(
    'services:\n  database: {type: "mysql:8.0", portforward: true}\n  node: {type: "node:22", globals: {pnpm: "latest-10"}}\n',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        database: {
          type: "mysql:8.0",
          ports: ["3306"],
          creds: { user: "mysql", password: "mysql", database: "database" },
        },
        node: { type: "node:22", globals: { pnpm: "latest-10" } },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "needs-review", keyPath: ["services", "database"] },
    { kind: "rewritten", keyPath: ["services", "database", "portforward"] },
    { kind: "rewritten", keyPath: ["services", "node", "globals"] },
  ]);
});

test("blocks a service when a Compose override is rejected", async () => {
  // Given / When
  const result = await translate('services: {node: {type: "node:22", overrides: {tty: true}}}');
  // Then
  expect(result.outputs).toEqual([]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "unsupported", keyPath: ["services", "node", "overrides", "tty"] },
  ]);
});

test("drops the suffix for a type with no versions without manufacturing an image", async () => {
  // Given / When
  const result = await translate('services: {cache: {type: "memcached:1.6"}}');
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.cache.type", "memcached");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.cache.image");
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "rewritten", keyPath: ["services", "cache", "type"] },
  ]);
});

test("flattens a raw service when nested Compose fields are authored", async () => {
  // Given / When
  const result = await translate(
    'services:\n  web:\n    type: lando\n    services: {image: "nginx:latest", command: nginx, ports: ["8080:80"]}\n    meUser: www-data\n    ssl: true\n',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        web: {
          type: "compose",
          image: "nginx:latest",
          command: ["nginx"],
          ports: ["8080:80"],
          user: "www-data",
          tls: { cert: true },
        },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "rewritten", keyPath: ["services", "web", "services", "command"] },
    { kind: "rewritten", keyPath: ["services", "web", "meUser"] },
    { kind: "needs-review", keyPath: ["services", "web", "ssl"] },
  ]);
});

test("uses Compose fallback when an unknown type has an image", async () => {
  // Given / When
  const result = await translate('services: {custom: {type: frobnicator, overrides: {image: "custom:1"}}}');
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    { services: { custom: { type: "compose", image: "custom:1" } } },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "needs-review", keyPath: ["services", "custom", "type"] },
  ]);
});

test("blocks an unknown type when it has no image", async () => {
  // Given / When
  const result = await translate("services: {custom: {type: frobnicator}}");
  // Then
  expect(result.outputs).toEqual([]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "unsupported", keyPath: ["services", "custom"] },
  ]);
});

test("sends root build hooks to the image and user build hooks to the prepare job", async () => {
  // Given / When
  const result = await translate(
    'services: {node: {type: "node:22", build: ["npm install"], build_as_root: ["mkdir /cache"]}}',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        node: {
          type: "node:22",
          build: { artifact: [{ run: "mkdir /cache", user: "root" }], prepare: [{ run: "npm install" }] },
        },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "needs-review", keyPath: ["services", "node", "build"] },
  ]);
});

test("keeps build and run hooks beside a Lando 3 Dockerfile build", async () => {
  // Given / When
  const result = await translate(
    "services:\n  appserver:\n    type: lando\n    meUser: www-data\n    services:\n      command: sleep infinity\n    overrides:\n      build: ./php\n    build_as_root:\n      - apt-get -y update\n    build:\n      - composer install\n    run:\n      - php artisan migrate\n",
  );
  // Then
  const fragment = result.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.appserver.build", {
    context: "./php",
    artifact: [{ run: "apt-get -y update", user: "root" }],
    prepare: [{ run: "composer install", user: "www-data" }],
    app: [{ run: "php artisan migrate", user: "www-data" }],
  });
  Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(fragment);
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", keyPath: ["services", "appserver", "build"] }),
  );
});

test("resets a removed service when a higher layer disables it", async () => {
  // Given
  const fake = fakeDecomposers();
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    redactor: createRedactor("secrets"),
  });
  const input = documentSet([
    document(".lando.base.yml", 'services: {redis: {type: "redis:7"}}'),
    document(".lando.yml", "services: {redis: false}"),
  ]);
  // When
  const result = await Effect.runPromise(translator.translate(input));
  // Then
  const fragments = result.outputs.map(({ fragment }) =>
    Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment),
  );
  expect(fragments.at(-1)).toEqual({ services: reset() });
  expect(mergeLandofiles(fragments.filter(isPlainRecord))).toEqual({});
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([]);
});

test("moves Compose includes without turning top-level excludes into mount masks", async () => {
  // Given / When
  const result = await translate(
    'compose: [docker-compose.yml]\nexcludes: [vendor]\nservices: {node: {type: "node:22"}}',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      includes: [{ source: "docker-compose.yml", kind: "compose" }],
      services: {
        node: {
          type: "node:22",
        },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "rewritten", keyPath: ["compose", 0] },
    { kind: "dropped", keyPath: ["excludes"] },
  ]);
});

test("overlays authored services while preserving recipe siblings", async () => {
  // Given / When
  const result = await translate(
    'recipe: wordpress\nconfig: {redis: true}\nservices: {appserver: {type: compose, services: {image: "custom:1", command: serve}}}',
  );
  // Then
  const fragment = result.outputs[0]?.fragment;
  expect(isPlainRecord(fragment) ? fragment.services : undefined).toEqual({
    appserver: { type: "compose", image: "custom:1", command: ["serve"] },
    database: {
      type: "mysql:8.0",
      creds: { user: "wordpress", password: "wordpress", database: "wordpress" },
      ports: ["3306"],
    },
    redis: { image: "redis:7" },
  });
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "generated", keyPath: ["recipe"] },
    { kind: "needs-review", keyPath: ["recipe"] },
    { kind: "needs-review", keyPath: ["recipe"] },
    { kind: "needs-review", keyPath: ["recipe"] },
    { kind: "rewritten", keyPath: ["services", "appserver", "services", "command"] },
  ]);
});

test("is deterministic when translating the same document set twice", async () => {
  // Given
  const fake = fakeDecomposers();
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    redactor: createRedactor("secrets"),
  });
  const input = documentSet([
    document(".lando.yml", 'services: {database: {type: "mysql:8.0", portforward: true}}'),
  ]);
  // When
  const results = await Promise.all([
    Effect.runPromise(translator.translate(input)),
    Effect.runPromise(translator.translate(input)),
  ]);
  // Then
  expect(results[1]).toEqual(results[0]);
});

test("keeps diagnostics once when an authored key survives higher prefixes", async () => {
  // Given
  const fake = fakeDecomposers();
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    redactor: createRedactor("secrets"),
  });
  const input = documentSet([
    document(".lando.base.yml", 'services: {database: {type: "mysql:8.0", portforward: true}}'),
    document(".lando.yml", "name: app"),
  ]);
  // When
  const result = await Effect.runPromise(translator.translate(input));
  // Then
  expect(
    result.diagnostics.map(({ kind, keyPath, sourceId }) => ({ kind, keyPath, sourceId: String(sourceId) })),
  ).toEqual([
    { kind: "needs-review", keyPath: ["services", "database"], sourceId: ".lando.base.yml" },
    { kind: "rewritten", keyPath: ["services", "database", "portforward"], sourceId: ".lando.base.yml" },
  ]);
});

test("keeps authored services when a generated PHP companion collides", async () => {
  // Given / When
  const result = await translate(
    'services:\n  app: {type: "php:8.3", via: nginx}\n  app-nginx: {type: "node:22"}',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        app: { type: "php:8.3", via: "fpm" },
        "app-nginx": { type: "node:22" },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "unsupported", keyPath: ["services", "app"] },
    { kind: "generated", keyPath: ["services", "app", "via"] },
    { kind: "needs-review", keyPath: ["services", "app", "via"] },
  ]);
});

test("dispatches API-4 services with hooks and Compose overrides", async () => {
  // Given / When
  const result = await translate(
    'services: {app: {api: 4, image: "alpine:3", build: {image: ["touch /ready"]}, overrides: {command: serve}}}',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        app: {
          type: "lando",
          image: "alpine:3",
          build: { artifact: [{ run: "touch /ready" }] },
          command: ["serve"],
          tls: { cert: true },
        },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "rewritten", keyPath: ["services", "app", "build"] },
    { kind: "rewritten", keyPath: ["services", "app", "overrides", "command"] },
  ]);
});

test("drops top-level excludes without masking folders on any catalog service", async () => {
  // Given / When
  const result = await translate(
    'excludes: [vendor, "!vendor/keep"]\nservices:\n  appserver: {type: "php:8.3"}\n  database: {type: "mysql:8.0"}\n  cache: {type: "redis:7"}\n',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        appserver: {
          type: "php:8.3",
          ...LANDO3_PHP_APACHE,
        },
        database: { type: "mysql:8.0", creds: { user: "mysql", password: "mysql", database: "database" } },
        cache: { type: "redis:7" },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "dropped", keyPath: ["excludes"] },
    { kind: "needs-review", keyPath: ["services", "database"] },
  ]);
});

test("keeps API-4 app mount targets without applying top-level excludes", async () => {
  // Given / When
  const result = await translate(
    "excludes: [vendor]\nservices:\n  leet:\n    api: 4\n    image: custom:1\n  rooted:\n    api: 4\n    image: custom:1\n    appMount: /srv/app\n  quiet:\n    api: 4\n    image: custom:1\n    appMount: false\n",
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        leet: {
          type: "lando",
          image: "custom:1",
          tls: { cert: true },
        },
        rooted: {
          type: "lando",
          image: "custom:1",
          tls: { cert: true },
          appMount: { target: "/srv/app" },
        },
        quiet: { type: "lando", image: "custom:1", appMount: false, tls: { cert: true } },
      },
    },
  ]);
});

test("writes MySQL authentication into cnf beside authored build steps", async () => {
  // Given / When
  const result = await translate(
    "services:\n  database:\n    type: mysql:8.0\n    authentication: mysql_native_password\n    build:\n      - echo user\n",
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        database: {
          type: "mysql:8.0",
          creds: { user: "mysql", password: "mysql", database: "database" },
          cnf: { default_authentication_plugin: "mysql_native_password" },
          build: { prepare: [{ run: "echo user" }] },
        },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "needs-review", keyPath: ["services", "database"] },
    { kind: "rewritten", keyPath: ["services", "database", "authentication"] },
    { kind: "needs-review", keyPath: ["services", "database", "build"] },
  ]);
});

const translateDatabase = async (text: string) => {
  const result = await translate(`services:\n  database:\n${text}`);
  const { services } = Schema.decodeUnknownSync(
    Schema.Struct({ services: Schema.Struct({ database: Schema.Record(Schema.String, Schema.Unknown) }) }),
  )(result.outputs[0]?.fragment);
  return {
    cnf: services.database.cnf,
    build: services.database.build,
    authentication: result.diagnostics.filter(({ keyPath }) => keyPath.at(-1) === "authentication"),
  };
};
const legacyDefault = { default_authentication_plugin: "mysql_native_password" };
const looseDefault = { loose_default_authentication_plugin: "mysql_native_password" };

test.each([
  { runs: "type: mysql:8.0", plugin: "mysql_native_password", kind: "rewritten", cnf: legacyDefault },
  {
    runs: "type: mysql:8.0",
    plugin: "caching_sha2_password",
    kind: "rewritten",
    cnf: { default_authentication_plugin: "caching_sha2_password" },
  },
  {
    runs: "type: mysql:8.4",
    plugin: "mysql_native_password",
    kind: "rewritten",
    cnf: { mysql_native_password: true },
  },
  { runs: "type: mysql:8.4", plugin: "caching_sha2_password", kind: "dropped", cnf: undefined },
  { runs: "type: mysql:8.4", plugin: "sha256_password", kind: "unsupported", cnf: undefined },
  { runs: "type: mysql:9.7", plugin: "mysql_native_password", kind: "dropped", cnf: undefined },
  { runs: "type: mysql:9.7", plugin: "caching_sha2_password", kind: "dropped", cnf: undefined },
  { runs: "type: mysql:9.7", plugin: "sha256_password", kind: "unsupported", cnf: undefined },
  // Without a version, Lando 4 runs the release that conversion writes.
  { runs: "type: mysql", plugin: "mysql_native_password", kind: "rewritten", cnf: legacyDefault },
  // The image wins over the type.
  {
    runs: "type: mysql:8.4\n    overrides: {image: 'mysql:5.7.44'}",
    plugin: "mysql_native_password",
    kind: "rewritten",
    cnf: legacyDefault,
  },
  {
    runs: "type: mysql:8.0\n    overrides: {image: 'mysql:8.4.3-oraclelinux9'}",
    plugin: "mysql_native_password",
    kind: "rewritten",
    cnf: { mysql_native_password: true },
  },
  {
    runs: "type: mysql:8.0\n    overrides: {image: 'mysql:9'}",
    plugin: "mysql_native_password",
    kind: "dropped",
    cnf: undefined,
  },
  // An unknown release gets an option every release starts with.
  ...[
    "type: mysql\n    overrides: {image: 'mysql:8'}",
    "type: mysql:8.0\n    overrides: {image: 'mysql:8'}",
    "type: mysql:8.0\n    overrides: {image: 'mysql:lts'}",
  ].map((runs) => ({ runs, plugin: "mysql_native_password", kind: "rewritten", cnf: looseDefault })),
])("converts authentication: $plugin on $runs to options that release accepts", async (row) => {
  // Given / When
  const converted = await translateDatabase(`    ${row.runs}\n    authentication: ${row.plugin}\n`);
  // Then
  expect(converted).toEqual({
    cnf: row.cnf,
    build: undefined,
    authentication: [expect.objectContaining({ kind: row.kind })],
  });
});

test("writes authentication into a custom MySQL image as an option any release starts with", async () => {
  // Given / When: the tag of an unofficial image proves nothing, and Lando 4 refuses cnf on it.
  const converted = await translateDatabase(
    "    type: mysql:8.4\n    overrides: {image: 'bitnamilegacy/mysql:8.0.36'}\n    authentication: mysql_native_password\n",
  );
  // Then
  expect(converted.cnf).toBeUndefined();
  expect(converted.build).toEqual({
    artifact: [
      {
        user: "root",
        run: "mkdir -p /etc/mysql/conf.d && printf '%s\\n' '[mysqld]' 'loose_default_authentication_plugin=mysql_native_password' > /etc/mysql/conf.d/99-lando.cnf",
      },
    ],
  });
});

test("replaces the inherited authentication option when a higher layer changes the MySQL release", async () => {
  // Given
  const fake = fakeDecomposers();
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    redactor: createRedactor("secrets"),
  });
  // When
  const result = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(
          ".lando.yml",
          "services:\n  database:\n    type: mysql:8.0\n    authentication: mysql_native_password\n",
        ),
        {
          ...document(".lando.local.yml", "services:\n  database:\n    type: mysql:8.4\n"),
          layerId: "local",
        },
      ]),
    ),
  );
  // Then
  expect(result.outputs.at(-1)?.fragment).toEqual({
    services: {
      database: {
        type: "mysql:8.4",
        cnf: { default_authentication_plugin: { _tag: "LandofileReset" }, mysql_native_password: true },
      },
    },
  });
});

test("preserves app-relative webroots across a service and its companion", async () => {
  // Given / When
  const result = await translate(
    "services:\n  appserver:\n    type: php:8.3\n    via: nginx\n    webroot: web\n  legacy:\n    type: apache\n    webroot: ./public/\n",
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    {
      services: {
        appserver: { type: "php:8.3", via: "fpm", webroot: "web" },
        "appserver-nginx": { type: "nginx", backend: "appserver", webroot: "web" },
        legacy: { type: "apache", allowOverride: true, webroot: "./public/" },
      },
    },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "generated", keyPath: ["services", "appserver", "via"] },
    { kind: "needs-review", keyPath: ["services", "appserver", "via"] },
  ]);
});

test("keeps the preview when a catalog service authors scanner, home, and meUser", async () => {
  // Given / When
  const result = await translate(
    'plugins: {"@lando/mailpit": "^1"}\nservices:\n  appserver:\n    type: "php:8.3"\n    meUser: www-data\n    scanner: false\n    home: true\n    moreHttpPorts: ["8888"]\n',
  );
  // Then
  expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
    { services: { appserver: { type: "php:8.3", ...LANDO3_PHP_APACHE, user: "www-data", scanner: false } } },
  ]);
  expect(result.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
    { kind: "dropped", keyPath: ["plugins"] },
    { kind: "rewritten", keyPath: ["services", "appserver", "meUser"] },
    { kind: "dropped", keyPath: ["services", "appserver", "home"] },
    { kind: "dropped", keyPath: ["services", "appserver", "moreHttpPorts"] },
  ]);
  expect<unknown>(result.expectations).toEqual([
    {
      _tag: "PersistedHome",
      sourceId: ".lando.yml",
      keyPath: ["services", "appserver"],
      service: "appserver",
    },
  ]);
});

test("narrows an exact Lando 3 release to the shipped release line and asks for review", async () => {
  // Given
  const text = 'services: {appserver: {type: "php:8.2.10"}}';
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toMatchObject({ services: { appserver: { type: "php:8.2" } } });
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "appserver", "type"],
      message: expect.stringContaining("php:8.2.10 became php:8.2"),
    }),
  );
});

test("gives raw Compose named volumes and networks without settings their default settings", async () => {
  // Given
  const text =
    "services: {data: {type: compose, services: {image: 'minio/minio'}, volumes: {data_minio: null}, networks: {backend: null}}}";
  // When
  const result = await translate(text);
  // Then
  const fragment = result.outputs[0]?.fragment;
  expect(fragment).toMatchObject({ volumes: { data_minio: {} }, networks: { backend: {} } });
  expect(() =>
    Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(fragment),
  ).not.toThrow();
});

test("a service with an image and no type says so instead of naming an empty type", async () => {
  const { diagnostics } = await translate('services: {web: {overrides: {image: "example/web:1"}}}');
  expect(diagnostics.map(({ kind, message }) => [kind, message])).toEqual([
    ["needs-review", expect.stringContaining("names no type")],
  ]);
});
