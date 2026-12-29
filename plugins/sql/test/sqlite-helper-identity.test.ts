import { afterEach, expect, test } from "bun:test";
import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { withSqliteHelper } from "../src/sqlite-helper.ts";
import { cleanupSqlTestDeps } from "./support/fakes.ts";
import { sqlitePayloadFixture } from "./support/sqlite-payload.ts";

afterEach(cleanupSqlTestDeps);

const writer = { user: "501:200" };
const projectUser = { name: "www-data", uid: 33, gid: 34 };
const renumbered = {
  user: "33:34",
  projectUser: { name: "501", uid: 501, gid: 20 },
  processUser: { source: "project-user", user: "501:20" },
  extensions: { [PROJECT_USER_MAPPING_EXTENSION_KEY]: "image-renumber" },
} as const;

const checkpointCases = [
  { plan: writer, expected: "501:200" },
  { plan: writer, exists: true, expected: "100:200" },
  { plan: {}, refused: true },
  { plan: { user: "www-data" }, refused: true },
  { plan: { user: "501" }, refused: true },
  { plan: {}, exists: true, expected: "100:200" },
  { plan: { user: "www-data" }, exists: true, expected: "100:200" },
  { plan: { user: "0:0" }, expected: "100:200" },
  { plan: { projectUser }, expected: "33:34", namespace: "keep-id:uid=33,gid=34" },
  { plan: { projectUser }, exists: true, expected: "100:200" },
  { plan: renumbered, expected: "501:20" },
];

test.each([
  ...checkpointCases.map((row) => ({ ...row, mutation: "checkpoint-restore" as const })),
  ...checkpointCases.map((row) => ({ ...row, mutation: "fresh-bind" as const })),
  ...[writer, { user: "501" }].map((plan) => ({
    plan,
    mutation: true as const,
    exists: false,
    refused: false,
    expected: "100:200",
    namespace: undefined,
  })),
])("SQLite uses the service writer only for new checkpoint files (%p)", async (row) => {
  const { deps, target } = await sqlitePayloadFixture({ exists: row.exists === true });
  const sqlite = deps.sqlite;
  const service = deps.plan.services[target.name];
  if (sqlite === undefined || service === undefined) throw new TypeError("Expected a SQLite service.");
  const planned = makeServicePlanFixture({ name: ServiceName.make(target.name), ...row.plan });
  const identity = withSqliteHelper(
    { ...sqlite, applied: { ...sqlite.applied, services: { [planned.name]: planned } } },
    service,
    target,
    ({ spec }) => Effect.succeed({ user: spec.user, namespace: spec.usernsMode }),
    { mutation: row.mutation },
  );
  if (row.refused) {
    expect(await Effect.runPromise(identity.pipe(Effect.flip))).toBeInstanceOf(SqlRecoveryUnavailableError);
    return;
  }
  expect(await Effect.runPromise(identity)).toEqual({ user: row.expected, namespace: row.namespace });
});
