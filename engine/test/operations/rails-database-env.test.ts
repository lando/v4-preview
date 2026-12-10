import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  COMMAND_WARNING_CODES,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import {
  parseRailsDatabaseYaml,
  truncatePostgresIdentifier,
} from "../../src/operations/rails-database-env.ts";
import { publishStartWarnings } from "../../src/operations/start-warnings.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const metadata = { resolvedAt: "2026-12-05T00:00:00Z", source: ".lando.yml", runtime: 4 } as const;
type EncodedServicePlan = Schema.Codec.Encoded<typeof ServicePlan>;

const railsService = (
  name: string,
  environment: EncodedServicePlan["environment"],
  provenance?: EncodedServicePlan["provenance"],
): EncodedServicePlan => ({
  name: name as ServicePlan["name"],
  type: "ruby:3.3",
  provider: "lando" as ServicePlan["provider"],
  environment,
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: { "lando-service-ruby": { framework: "rails", version: "3.3", port: 3000 } },
  ...(provenance === undefined ? {} : { provenance }),
});

const postgresService = (name: string, database: string): EncodedServicePlan => ({
  name: name as ServicePlan["name"],
  type: "postgres",
  provider: "lando" as ServicePlan["provider"],
  environment: {},
  connection: {
    family: "postgres",
    creds: { user: "lando", password: "lando", database },
    port: 5432,
  },
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const planWith = (input: {
  readonly root: string;
  readonly kind?: "user" | "scratch" | "global";
  readonly primaryService?: ServicePlan["name"];
  readonly services: Readonly<Record<string, EncodedServicePlan>>;
}): AppPlan => {
  const kind = input.kind ?? "user";
  return Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id: kind === "global" ? "global" : "rails-app",
    name: kind === "global" ? "global" : "rails-app",
    slug: kind === "global" ? "global" : "rails-app",
    root: input.root,
    provider: "lando",
    ...(input.primaryService === undefined ? {} : { primaryService: input.primaryService }),
    services: input.services,
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: kind === "scratch" ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
  });
};

const publish = (plan: AppPlan) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const warnings = makeCommandWarnings();
      yield* publishStartWarnings(plan).pipe(Effect.provideService(CommandWarnings, warnings));
      return yield* warnings.list;
    }).pipe(Effect.provide(Layer.merge(eventServiceLayer, BunFileSystem.layer))),
  );

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-rails-db-env-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const writeDatabaseYml = async (root: string, content: string): Promise<string> => {
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  const file = join(configDir, "database.yml");
  await writeFile(file, content);
  return file;
};

const STOCK_RAILS_8_POSTGRES_YML = `
default: &default
  adapter: postgresql
  encoding: unicode
  max_connections: <%= ENV.fetch("RAILS_MAX_THREADS") { 5 } %>

development:
  <<: *default
  database: app_development

test:
  <<: *default
  database: app_test

production:
  primary: &primary_production
    <<: *default
    database: app_production
    username: app
    password: <%= ENV["APP_DATABASE_PASSWORD"] %>
`;

describe("rails database config warnings", () => {
  test("parses stock Rails 8 PostgreSQL config/database.yml with YAML merge keys and ERB expressions", () => {
    const parsed = parseRailsDatabaseYaml("/app/config/database.yml", STOCK_RAILS_8_POSTGRES_YML);
    expect(parsed).toEqual({
      file: "/app/config/database.yml",
      hasTestSection: true,
      development: { adapter: "postgresql", database: "app_development", hasUrl: false },
      test: { adapter: "postgresql", database: "app_test", hasUrl: false },
    });
  });

  test("parses 3-tier multi-database sections and ignores dynamic ERB database values", () => {
    const parsed = parseRailsDatabaseYaml(
      "/app/config/database.yml",
      `
default: &default
  note: O'Brien's config
development:
  primary:
    <<: *default
    adapter: postgresql
    database: <%= ENV.fetch("DEV_DB", "app") %>_development
test:
  primary:
    <<: *default
    adapter: postgresql
    database: app_test<%= ENV['TEST_ENV_NUMBER'] %>
`,
    );
    expect(parsed).toEqual({
      file: "/app/config/database.yml",
      hasTestSection: true,
      development: { adapter: "postgresql", database: undefined, hasUrl: false },
      test: { adapter: "postgresql", database: undefined, hasUrl: false },
    });
  });

  test("returns undefined when ERB control flow is present", () => {
    const parsed = parseRailsDatabaseYaml(
      "/app/config/database.yml",
      `
<% if ENV["CUSTOM"] %>
development:
  adapter: postgresql
  database: custom_dev
<% end %>
`,
    );
    expect(parsed).toBeUndefined();
  });

  test("truncates PostgreSQL identifiers on UTF-8 byte boundaries at 63 bytes", () => {
    const ascii63 = "a".repeat(63);
    expect(truncatePostgresIdentifier(ascii63)).toBe(ascii63);
    expect(truncatePostgresIdentifier(`${ascii63}_test`)).toBe(ascii63);
    // 31 two-byte chars = 62 bytes; adding another two-byte char would be 64 bytes, so it stops at 31 chars.
    const utf8Over = "é".repeat(32);
    expect(Buffer.byteLength(truncatePostgresIdentifier(utf8Over), "utf8")).toBe(62);
    expect(truncatePostgresIdentifier(utf8Over)).toBe("é".repeat(31));
  });

  test("emits no warning for the stock Rails recipe layout", async () => {
    await withRoot(async (root) => {
      await writeDatabaseYml(root, STOCK_RAILS_8_POSTGRES_YML);
      const warnings = await publish(
        planWith({
          root,
          services: {
            web: railsService("web", {
              PGHOST: "database",
              PGPORT: "5432",
              PGUSER: "lando",
              PGPASSWORD: "lando",
              RAILS_LOG_TO_STDOUT: "true",
            }),
            database: postgresService("database", "app_development"),
          },
        }),
      );
      expect(warnings).toEqual([]);
    });
  });

  test("warns on DATABASE_URL and RAILS_ENV=development on an authored Rails service, skipping companions and non-user plans", async () => {
    await withRoot(async (root) => {
      const file = await writeDatabaseYml(root, STOCK_RAILS_8_POSTGRES_YML);
      const warnings = await publish(
        planWith({
          root,
          services: {
            web: railsService("web", {
              DATABASE_URL: "postgresql://lando:lando@database:5432/app_development",
              RAILS_ENV: "development",
            }),
            "web-helper": railsService(
              "web-helper",
              { DATABASE_URL: "postgresql://lando:lando@database:5432/app_development" },
              { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "web" } },
            ),
            staging: railsService("staging", { RAILS_ENV: "staging" }),
            database: postgresService("database", "app_development"),
          },
        }),
      );

      expect(warnings).toHaveLength(2);
      expect(warnings.map((warning) => warning.code)).toEqual([
        "LANDO_RAILS_DATABASE_CONFIG",
        "LANDO_RAILS_DATABASE_CONFIG",
      ]);
      expect(warnings[0]?.context).toEqual({
        service: "web",
        issue: "database-url-shadows-test",
        name: "DATABASE_URL",
        file,
      });
      expect(warnings[1]?.context).toEqual({
        service: "web",
        issue: "rails-env-shadows-test",
        name: "RAILS_ENV",
        file,
      });

      const descriptor = COMMAND_WARNING_CODES.LANDO_RAILS_DATABASE_CONFIG;
      for (const warning of warnings) {
        for (const key of Object.keys(warning.context ?? {})) {
          expect(Object.hasOwn(descriptor.context, key)).toBe(true);
        }
      }

      const scratchWarnings = await publish(
        planWith({
          root,
          kind: "scratch",
          services: {
            web: railsService("web", { DATABASE_URL: "postgresql://x", RAILS_ENV: "development" }),
          },
        }),
      );
      expect(scratchWarnings).toEqual([]);
    });
  });

  test("warns on 63-byte PostgreSQL truncation collision and development database mismatch", async () => {
    await withRoot(async (root) => {
      const longDev = "d".repeat(63);
      const longTest = `${longDev}_test`;
      const file = await writeDatabaseYml(
        root,
        `
default: &default
  adapter: postgresql
development:
  <<: *default
  database: ${longDev}
test:
  <<: *default
  database: ${longTest}
`,
      );
      const warnings = await publish(
        planWith({
          root,
          primaryService: "web" as ServicePlan["name"],
          services: {
            api: railsService("api", { PGHOST: "database" }),
            web: railsService("web", { PGHOST: "database" }),
            database: postgresService("database", "app_development"),
          },
        }),
      );
      expect(warnings.map((warning) => warning.context)).toEqual([
        {
          service: "web",
          issue: "postgres-name-truncation",
          name: longTest,
          file,
        },
        {
          service: "database",
          issue: "dev-database-mismatch",
          name: longDev,
          file,
        },
      ]);
    });
  });
});
