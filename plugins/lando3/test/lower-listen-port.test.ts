import { expect, test } from "bun:test";
import { type ConfigTranslateResult, LandofileAuthoringFragment } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { literalTextAt } from "./fixtures/literal-text.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const translate = (text: string) =>
  Effect.runPromise(makeTestTranslator().translate(documentSet([document(".lando.yml", text)])));

/** Lando 3's own logins, which conversion writes beside the listener these tests are about. */
const DEFAULTS: Readonly<Record<string, object>> = {
  mysql: { creds: { user: "mysql", password: "mysql", database: "database" } },
  mariadb: { creds: { user: "mariadb", password: "mariadb", database: "database" } },
  postgres: {
    creds: { user: "postgres", database: "database" },
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  },
  mssql: { creds: { password: "he11oTHERE" } },
  // Without a MySQL server in the app, Lando 4 needs the host Lando 3 looked for.
  phpmyadmin: { hosts: ["database"], creds: { user: "root", password: "" } },
  elasticsearch: { environment: { ES_JAVA_OPTS: "-Xms1025m -Xmx1025m" } },
};
const besidesLogin = ({ diagnostics }: ConfigTranslateResult) =>
  diagnostics.filter(({ message }) => !/^Kept the login|looks for a service called database/u.test(message));

test.each(["postgres:15", "postgres:17", "postgres:18", "postgres:19", "node:24", "node:26"])(
  "accepts the injected catalog version %s",
  async (type) => {
    // Given / When
    const result = await translate(`services: {server: {type: "${type}"}}`);
    // Then
    expect(result.outputs[0]?.fragment).toHaveProperty("services.server.type", type);
    expect(besidesLogin(result)).toEqual([]);
  },
);

test.each([
  ["mysql:8.0", "MYSQL_TCP_PORT", 3307],
  ["mariadb:11.4", "MYSQL_TCP_PORT", 3307],
  ["postgres:17", "PGPORT", 5433],
  ["mssql:2022", "MSSQL_TCP_PORT", 1435],
  ["rabbitmq", "RABBITMQ_NODE_PORT", 5673],
  ["phpmyadmin:5", "APACHE_PORT", 8081],
  ["node:22", "PORT", 8081],
  ["python:3.12", "PORT", 8081],
  ["ruby:3.3", "PORT", 8081],
  ["go:1.22", "PORT", 8081],
  ["dotnet:8.0", "ASPNETCORE_HTTP_PORTS", 8081],
  ["elasticsearch:8", "http.port", 9201],
  ["opensearch:2", "http.port", 9201],
] as const)("moves the native listener variable for %s", async (type, variable, port) => {
  // Given
  const text = `services: {server: {type: ${type}, environment: {${variable}: "${port}"}}}`;
  // When
  const result = await translate(text);
  // Then
  const fragment = Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(
    result.outputs[0]?.fragment,
  );
  expect(fragment).toHaveProperty("services.server", { type, port, ...DEFAULTS[type.split(":")[0] ?? type] });
  expect(besidesLogin(result)).toEqual([
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "server", "environment", variable],
    }),
  ]);
});

test("a listener assignment Lando 3 filled in from the computer needs manual repair", async () => {
  const result = await translate('services: {db: {type: postgres:17, environment: {PGPORT: "${X}"}}}');
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.db.port");
  expect(besidesLogin(result)).toContainEqual(
    expect.objectContaining({ kind: "unsupported", keyPath: ["services", "db", "environment", "PGPORT"] }),
  );
});

test.each([
  { fields: "environment: {PGPORT: 5433}", path: ["environment", "PGPORT"], retained: {} },
  { fields: 'environment: ["PGPORT=5432", "PGPORT=5433"]', path: ["environment", 1], retained: {} },
  {
    fields: "environment: {PGPORT: 5432, KEEP: yes}, overrides: {environment: {PGPORT: 5433}}",
    path: ["overrides", "environment", "PGPORT"],
    retained: { KEEP: "yes" },
  },
  {
    fields:
      'environment: {PGPORT: 5432, KEEP: yes}, overrides: {environment: ["PGPORT=5434", "PGPORT=5433"]}',
    path: ["overrides", "environment", 1],
    retained: { KEEP: "yes" },
  },
  { fields: "port: 5433, environment: {PGPORT: 5433}", path: ["environment", "PGPORT"], retained: {} },
])("uses the winning literal assignment when $fields", async ({ fields, path, retained }) => {
  // Given
  const text = `services: {db: {type: postgres:17, ${fields}}}`;
  // When
  const result = await translate(text);
  // Then
  const fragment = Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(
    result.outputs[0]?.fragment,
  );
  expect(fragment).toHaveProperty("services.db", {
    ...DEFAULTS.postgres,
    type: "postgres:17",
    port: 5433,
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust", ...retained },
  });
  expect(besidesLogin(result)).toEqual([
    expect.objectContaining({ kind: "needs-review", keyPath: ["services", "db", ...path] }),
  ]);
});

test.each([1, 65535])("accepts TCP listener boundary %d without planner validation", async (port) => {
  // Given
  const text = `services: {db: {type: postgres:17, environment: {PGPORT: "${port}"}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.db", {
    ...DEFAULTS.postgres,
    type: "postgres:17",
    port,
  });
  expect(besidesLogin(result)).toMatchObject([
    { kind: "needs-review", keyPath: ["services", "db", "environment", "PGPORT"] },
  ]);
});

test.each(["nope", "0", "65536", "5433.0", "+5433", " 5433", "{{ env.PORT }}"])(
  "keeps an unresolved listener assignment %s for manual repair",
  async (value) => {
    // Given
    const text = `services: {db: {type: postgres:17, environment: {PGPORT: ${JSON.stringify(value)}}}}`;
    // When
    const result = await translate(text);
    // Then the value is kept as the same text, which Lando 4 never reads as an expression.
    expect(literalTextAt(result.outputs[0]?.fragment, ["services", "db", "environment", "PGPORT"])).toBe(
      value,
    );
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.db.port");
    expect(besidesLogin(result)).toEqual([
      expect.objectContaining({ kind: "unsupported", keyPath: ["services", "db", "environment", "PGPORT"] }),
    ]);
  },
);

test.each([
  { fields: "environment: {PGPORT: 5433}", path: ["environment", "PGPORT"] },
  { fields: "overrides: {environment: {PGPORT: 5433}}", path: ["overrides", "environment", "PGPORT"] },
])("retains conflicting listener intent when $fields", async ({ fields, path }) => {
  // Given
  const text = `services: {db: {type: postgres:17, port: 5434, ${fields}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toMatchObject({
    services: { db: { port: 5434, environment: { PGPORT: "5433" } } },
  });
  expect(besidesLogin(result)).toEqual([
    expect.objectContaining({ kind: "unsupported", keyPath: ["services", "db", ...path] }),
  ]);
});

test.each([
  ["environment: {PGPORT: 5433}", "5433"],
  ['environment: {PGPORT: 5432}, overrides: {environment: ["PGPORT=5434", "PGPORT=5433"]}', "5433"],
  ["port: 5434", "5434"],
  ["port: 5434, environment: {PGPORT: 5433}", "5434"],
  ['environment: {PGPORT: "${X}"}', "5432"],
  ["", "5432"],
] as const)("publishes the planned listener when %s", async (fields, published) => {
  // Given
  const text = `services: {db: {type: postgres, portforward: true${fields ? `, ${fields}` : ""}}}`;
  // When
  const result = await translate(text);
  // Then
  expect(result.outputs[0]?.fragment).toHaveProperty("services.db.ports", [published]);
});

test.each([["apache", "APACHE_PORT"]] as const)(
  "leaves unrelated environment intent on %s",
  async (type, variable) => {
    // Given
    const text = `services: {web: {type: "${type}", environment: {${variable}: 8081}}}`;
    // When
    const result = await translate(text);
    // Then
    expect(result.outputs[0]?.fragment).toMatchObject({
      services: { web: { type, environment: { [variable]: "8081" } } },
    });
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web.port");
    expect(besidesLogin(result)).toEqual([]);
  },
);

test("flags a recipe port that later portforward replaces after the base was converted", async () => {
  const translator = makeTestTranslator();
  const first = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(".lando.yml", 'recipe: lamp\nservices: {database: {overrides: {ports: ["3306"]}}}'),
      ]),
    ),
  );
  const local = {
    ...document(".lando.local.yml", "services: {database: {portforward: 3307}}"),
    layerId: "local" as const,
  };
  const result = await Effect.runPromise(
    translator.translate({
      ...documentSet([document(".lando.yml", 'lando: "^4"'), local]),
      mode: "single-layer",
      selectedSourceIds: [local.sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: first.outputs.map(({ targetLayer, fragment }) => ({
        layerId: targetLayer,
        fragment,
      })),
    }),
  );
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      sourceId: local.sourceId,
      keyPath: ["services", "database"],
    }),
  );
});

test("publishes the base listener when portforward is authored only in the local layer", async () => {
  // Given
  const translator = makeTestTranslator();
  const input = documentSet([
    document(".lando.yml", "services: {db: {type: postgres, environment: {PGPORT: 5433}}}"),
    { ...document(".lando.local.yml", "services: {db: {portforward: true}}"), layerId: "local" },
  ]);
  // When
  const result = await Effect.runPromise(translator.translate(input));
  // Then
  expect(result.outputs).toHaveLength(2);
  for (const output of result.outputs) {
    const fragment = Schema.decodeUnknownSync(LandofileAuthoringFragment, { onExcessProperty: "error" })(
      output.fragment,
    );
    expect(fragment).not.toHaveProperty("services.db.environment.PGPORT");
  }
  expect(result.outputs[0]?.fragment).toHaveProperty("services.db.port", 5433);
  expect(result.outputs[1]?.fragment).toHaveProperty("services.db.ports", ["5433"]);
});

// Lando 3 ignored PORT: it routed and published the service's port, 80 when none was set.
test.each([
  { fields: "", proxy: "[a.demo]", port: 80 },
  { fields: "", proxy: "['a.demo:80']", port: 80 },
  { fields: ", portforward: true", proxy: "[]", port: 80 },
  { fields: ", overrides: {ports: ['8000:80']}", proxy: "[]", port: 80 },
  { fields: ", port: 4000", proxy: "[]", port: 4000 },
  { fields: "", proxy: "['a.demo:3000']", port: 3000 },
  { fields: "", proxy: "[a.demo, 'b.demo:3000']", port: 3000 },
  { fields: ", portforward: true, overrides: {ports: ['3001:3000/tcp']}", proxy: "[]", port: 3000 },
  { fields: ", moreHttpPorts: ['3000']", proxy: "[a.demo]", port: 3000 },
  // Nothing outside the app shows where it listens, so its own PORT decides.
  { fields: "", proxy: "[]", port: 3000 },
])("an app with PORT 3000$fields and routes $proxy listens on $port", async ({ fields, proxy, port }) => {
  for (const type of ["node:22", "python:3.12", "ruby:3.3", "go:1.22"]) {
    const result = await translate(
      `services: {web: {type: "${type}", environment: {PORT: 3000}${fields}}}\nproxy: {web: ${proxy}}`,
    );
    expect(result.outputs[0]?.fragment).toHaveProperty("services.web.port", port);
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.web.environment.PORT");
    expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
    expect(result.diagnostics.filter(({ keyPath }) => keyPath.at(-1) === "PORT")).toHaveLength(1);
    if (fields.includes("portforward: true") && port === 80)
      expect(result.outputs[0]?.fragment).toHaveProperty("services.web.ports", ["80"]);
  }
});
