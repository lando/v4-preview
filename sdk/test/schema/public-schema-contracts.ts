import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { Result, Schema } from "effect";

import {
  JSON_SCHEMA_NAMES,
  type JsonSchemaName,
  getJsonSchema,
  publicSchemaRegistry,
} from "../../src/schema/index.ts";
import { checkpointContractFixtures } from "./app-checkpoint-fixtures.ts";

const ISO_TIMESTAMP = "2026-06-14T00:00:00.000Z";
const PUBLIC_SCHEMA_CONTRACT_TEST_FILE = "sdk/test/schema/public-schema-contracts.test.ts";

export type PublicSchemaContractFixture = {
  readonly testFile: `sdk/test/${string}.test.ts`;
};

export const PUBLIC_SCHEMA_CONTRACT_FIXTURES = {
  AppCheckpointInfo: "sdk/test/schema/app-checkpoints.test.ts",
  AppPlan: "sdk/test/schema/app-plan.test.ts",
  ExecutionArtifactRef: "sdk/test/execution/contracts.test.ts",
  ExecutionObservation: "sdk/test/execution/contracts.test.ts",
  ExecutionOperationMetadata: "sdk/test/execution/contracts.test.ts",
  ExecutionPolicy: "sdk/test/execution/contracts.test.ts",
  ExecutionProcessRequest: "sdk/test/execution/contracts.test.ts",
  ExecutionProcessResult: "sdk/test/execution/contracts.test.ts",
  ExecutionSessionOptions: "sdk/test/execution/contracts.test.ts",
  AppMountInput: "sdk/test/schema/named-contract-examples.test.ts",
  MountInput: "sdk/test/schema/named-contract-examples.test.ts",
  StorageInput: "sdk/test/schema/named-contract-examples.test.ts",
  RouteObjectInput: "sdk/test/schema/route-filter.test.ts",
  ServiceConfigInput: "sdk/test/schema/service-config-compose-spellings.test.ts",
  ServiceDotenvConfig: "sdk/test/schema/service-dotenv.test.ts",
  ScheduleJob: "sdk/test/schema/schedule.test.ts",
  CheckResult: "sdk/test/schema/check-result.test.ts",
  StartedService: "sdk/test/schema/service-info.test.ts",
  LandofileEventsOutcome: "sdk/test/schema/app-results.test.ts",
  StartAppResult: "sdk/test/schema/app-results.test.ts",
  StopAppResult: "sdk/test/schema/app-results.test.ts",
  RestartAppResult: "sdk/test/schema/app-results.test.ts",
  RebuildAppResult: "sdk/test/schema/app-results.test.ts",
  DestroyAppResult: "sdk/test/schema/app-results.test.ts",
  DestroyPreview: "sdk/test/schema/app-destroy-preview.test.ts",
  InfoAppResult: "sdk/test/schema/app-results.test.ts",
  CheckAppResult: "sdk/test/schema/app-results.test.ts",
  PreviewAppResult: "sdk/test/schema/app-results.test.ts",
  PreviewedSecret: "sdk/test/schema/app-results.test.ts",
  ExecAppResult: "sdk/test/schema/app-results.test.ts",
  ToolingResult: "sdk/test/schema/app-results.test.ts",
  ShareStopAppResult: "sdk/test/schema/app-results.test.ts",
  AppRemoteEntry: "sdk/test/schema/app-results.test.ts",
  AppRemoteMutationResult: "sdk/test/schema/app-results.test.ts",
  TunnelSession: "sdk/test/schema/tunnel.test.ts",
  WorkspaceAction: "sdk/test/schema/workspace.test.ts",
  WorkspaceClaim: "sdk/test/schema/workspace.test.ts",
  WorkspaceExport: "sdk/test/schema/workspace.test.ts",
  WorkspaceFetch: "sdk/test/schema/workspace.test.ts",
  WorkspaceHeadroom: "sdk/test/schema/workspace.test.ts",
  WorkspaceInfo: "sdk/test/schema/workspace.test.ts",
  WorkspacePlacement: "sdk/test/schema/workspace.test.ts",
  WorkspaceReceipt: "sdk/test/schema/workspace.test.ts",
  WorkspaceRemoveResult: "sdk/test/schema/workspace.test.ts",
  WorkspaceStatus: "sdk/test/schema/workspace.test.ts",
  RecipeSource: "sdk/test/recipes/source-compiler.test.ts",
  TemplateSource: "sdk/test/schema/template-source.test.ts",
  AdminerServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  DesktopServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  DotnetServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  LocalStackServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  MailhogServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  MailpitServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  MinIOServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  MssqlServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  MysqlServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  PhpMyAdminServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  PhpServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  RabbitMQServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  TomcatServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  VarnishServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
  XhguiServiceConfig: "sdk/test/schema/catalog-service-configs.test.ts",
} satisfies Partial<Record<JsonSchemaName, PublicSchemaContractFixture["testFile"]>>;

export const publicSchemaContractTestFile = (
  schemaName: JsonSchemaName,
): PublicSchemaContractFixture["testFile"] => {
  const overrides: Partial<Record<JsonSchemaName, PublicSchemaContractFixture["testFile"]>> =
    PUBLIC_SCHEMA_CONTRACT_FIXTURES;
  return overrides[schemaName] ?? PUBLIC_SCHEMA_CONTRACT_TEST_FILE;
};

type JsonObject = Record<string, unknown>;
type JsonSchemaNode = JsonObject & {
  readonly $ref?: string;
  readonly const?: unknown;
  readonly default?: unknown;
  readonly enum?: ReadonlyArray<unknown>;
  readonly anyOf?: ReadonlyArray<JsonSchemaNode>;
  readonly oneOf?: ReadonlyArray<JsonSchemaNode>;
  readonly allOf?: ReadonlyArray<JsonSchemaNode>;
  readonly type?: string;
  readonly format?: string;
  readonly pattern?: string;
  readonly examples?: ReadonlyArray<unknown>;
  readonly properties?: Record<string, JsonSchemaNode>;
  readonly required?: ReadonlyArray<string>;
  readonly items?: JsonSchemaNode;
  readonly additionalProperties?: boolean | JsonSchemaNode;
};

const decodeRefToken = (token: string): string => token.replace(/~1/g, "/").replace(/~0/g, "~");

const resolveRef = (root: JsonSchemaNode, node: JsonSchemaNode): JsonSchemaNode => {
  let current = node;
  const seen = new Set<string>();
  while (current.$ref !== undefined) {
    if (seen.has(current.$ref)) throw new Error(`Circular JSON Schema ref: ${current.$ref}`);
    seen.add(current.$ref);
    const path = current.$ref.replace(/^#\//, "").split("/").map(decodeRefToken);
    const next = path.reduce<unknown>(
      (value, part) =>
        value !== null && typeof value === "object" ? (value as JsonObject)[part] : undefined,
      root,
    );
    if (next === null || typeof next !== "object")
      throw new Error(`Unresolvable JSON Schema ref: ${current.$ref}`);
    current = next as JsonSchemaNode;
  }
  return current;
};

const nonEmptyStringForKey = (key: string, node: JsonSchemaNode): string => {
  if (
    node.format === "date-time" ||
    /^(timestamp|resolvedAt|startedAt|finishedAt|lastUpdatedAt|createdAt)$/i.test(key)
  ) {
    return ISO_TIMESTAMP;
  }
  if (node.format === "uri" || node.format === "url" || /url$/i.test(key))
    return "https://example.test/value";
  if (/^(since|removeIn|version)$/i.test(key)) return "4.2.0";
  if (/path|root|source|target|file|cwd/i.test(key)) return "/tmp/lando-app";
  if (/port/i.test(key)) return "3000";
  if (/ip/i.test(key)) return "127.0.0.1";
  if (/reason|justification|description|note|message|body|summary|label|title/i.test(key)) {
    return "documented value";
  }
  return "alpha";
};

const materializeJsonSchemaFixture = (root: JsonSchemaNode, node: JsonSchemaNode, key: string): unknown => {
  const resolved = resolveRef(root, node);
  if (resolved.const !== undefined) return resolved.const;
  if (resolved.default !== undefined) return resolved.default;
  if (Array.isArray(resolved.examples) && resolved.examples.length > 0) return resolved.examples[0];
  if (Array.isArray(resolved.enum)) return resolved.enum[0];
  if (Array.isArray(resolved.anyOf)) return materializeJsonSchemaFixture(root, resolved.anyOf[0] ?? {}, key);
  if (Array.isArray(resolved.oneOf)) return materializeJsonSchemaFixture(root, resolved.oneOf[0] ?? {}, key);
  if (Array.isArray(resolved.allOf)) {
    const { allOf, ...base } = resolved;
    const baseValue = materializeJsonSchemaFixture(root, base, key);
    const values = allOf.map((child) => materializeJsonSchemaFixture(root, child, key));
    if (baseValue !== null && typeof baseValue === "object" && !Array.isArray(baseValue)) {
      return Object.assign(
        {},
        baseValue,
        ...values.filter((v): v is JsonObject => v !== null && typeof v === "object" && !Array.isArray(v)),
      );
    }
    return baseValue ?? values.find((value) => value !== null) ?? null;
  }
  if (resolved.type === "string" || resolved.pattern !== undefined || resolved.format !== undefined) {
    return nonEmptyStringForKey(key, resolved);
  }
  if (resolved.type === "number" || resolved.type === "integer") return 1;
  if (resolved.type === "boolean") return false;
  if (resolved.type === "array") return [materializeJsonSchemaFixture(root, resolved.items ?? {}, key)];
  if (
    resolved.type === "object" ||
    resolved.properties !== undefined ||
    resolved.additionalProperties !== undefined
  ) {
    const object: JsonObject = {};
    for (const property of resolved.required ?? []) {
      object[property] = materializeJsonSchemaFixture(
        root,
        resolved.properties?.[property] ??
          (typeof resolved.additionalProperties === "object" ? resolved.additionalProperties : {}),
        property,
      );
    }
    return object;
  }
  return null;
};

const fixtureOverrides: Partial<Record<JsonSchemaName, unknown>> = {
  ...checkpointContractFixtures,
  ExecutionArtifactRef: {
    artifactId: "artifact-1",
    digest: `sha256:${"a".repeat(64)}`,
    producer: { sessionId: "session-1", operationId: "operation-1" },
    retained: false,
    sizeBytes: 1,
  },
  ServiceDotenvConfig: { seed: ".env.example", values: { DB_HOST: "database", DB_PORT: 3306 } },
  MountInput: "./src:/app",
  StorageInput: "/data",
  ScheduleJob: { name: "tick", every: "@hourly", run: "true" },
  WorkspaceAction: {
    kind: "inspect",
    id: "apps:workspace:status",
    args: { workspace: "ws_1" },
    flags: {},
    on: "client",
    reason: "learn-outcome",
  },
  WorkspaceClaim: { cpus: 1, memoryBytes: 268_435_456, enforcement: "pending" },
  WorkspaceExport: {
    path: "/tmp/workspace.patch",
    sha256: "a".repeat(64),
    baseCommit: "b".repeat(40),
    headCommit: "c".repeat(40),
    bytes: 123,
    complete: true,
    omitted: [],
  },
  WorkspaceFetch: {
    workspaceId: "ws_1",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    commits: 1,
    ref: "refs/lando/workspaces/fix-cart-01jd8z4k",
    kept: [],
    failed: [],
    left: 0,
  },
  WorkspaceInfo: {
    workspaceId: "ws_1",
    name: "fix-cart",
    project: "cart",
    machine: "local",
    state: "stopped",
    commit: "a".repeat(40),
    expired: false,
    fresh: false,
  },
  WorkspacePlacement: { mode: "auto", candidates: [] },
  WorkspaceReceipt: { requestId: "r1", workspaceId: "w1", method: "create", delivery: "unknown", next: [] },
  WorkspaceRemoveResult: { workspaceId: "ws_1", kept: [], removed: [] },
  WorkspaceStatus: { workspaceId: "ws_1", next: [] },
  ConfigUpgrade: {
    id: "plugin.change",
    reason: "documented value",
    changes: [{ op: "set", path: "environment.FOO", value: "1" }],
  },
  ConfigUpgradeCommandResult: {
    upgrades: [
      {
        id: "plugin.change",
        reason: "documented value",
        status: "pending",
        changes: [{ op: "set", path: "services.web.environment.FOO", value: "1" }],
        command: "lando app:config:upgrade plugin.change",
      },
    ],
  },
};

export const publicSchemaHappyPathFixture = (schemaName: JsonSchemaName): unknown => {
  const override = fixtureOverrides[schemaName];
  if (override !== undefined) return override;
  const jsonSchema = getJsonSchema(schemaName) as JsonSchemaNode;
  return materializeJsonSchemaFixture(jsonSchema, jsonSchema, schemaName);
};

export const assertPublicSchemaContractCoverage = (
  repoRoot = resolve(import.meta.dirname, "../../.."),
): void => {
  const registryNames: ReadonlySet<string> = new Set(JSON_SCHEMA_NAMES);
  const unknownNames = Object.keys(PUBLIC_SCHEMA_CONTRACT_FIXTURES).filter(
    (name) => !registryNames.has(name),
  );
  if (unknownNames.length > 0) {
    throw new Error(`Unknown public schema contract fixture overrides: ${unknownNames.join(", ")}`);
  }

  const missingFiles = [...new Set(JSON_SCHEMA_NAMES.map(publicSchemaContractTestFile))].filter(
    (testFile) => !existsSync(resolve(repoRoot, testFile)),
  );
  if (missingFiles.length > 0) {
    throw new Error(`Public schema contract test files are missing: ${missingFiles.join(", ")}`);
  }

  const failingSchemas: string[] = [];
  for (const schemaName of JSON_SCHEMA_NAMES) {
    const schema: Schema.Codec<unknown, unknown> = Schema.make(publicSchemaRegistry[schemaName].ast);
    const happy = Schema.decodeUnknownResult(schema)(publicSchemaHappyPathFixture(schemaName), {
      onExcessProperty: "error",
    });
    const error = Schema.decodeUnknownResult(schema)(undefined, { onExcessProperty: "error" });

    if (Result.isSuccess(error)) failingSchemas.push(`${schemaName} error path accepted undefined`);
    if (Result.isFailure(happy)) {
      failingSchemas.push(`${schemaName} happy path: ${String(happy.failure)}`);
      continue;
    }
    const encoded = Schema.encodeResult(schema)(happy.success);
    if (Result.isFailure(encoded)) {
      failingSchemas.push(`${schemaName} encode: ${String(encoded.failure)}`);
      continue;
    }
    const decodedAgain = Schema.decodeUnknownResult(schema)(encoded.success, {
      onExcessProperty: "error",
    });
    if (Result.isFailure(decodedAgain)) {
      failingSchemas.push(`${schemaName} decode encoded: ${String(decodedAgain.failure)}`);
    }
  }

  if (failingSchemas.length > 0) {
    throw new Error(`Public schema contract checks failed:\n${failingSchemas.join("\n")}`);
  }
};
