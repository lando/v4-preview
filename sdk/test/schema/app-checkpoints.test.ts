import { expect, test } from "bun:test";
import { AppCheckpointInfo, AppCheckpointListResult } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { checkpointContractFixtures } from "./app-checkpoint-fixtures.ts";

const checkpointManifestFixture = checkpointContractFixtures.AppCheckpointInfo;
const [member] = checkpointManifestFixture.members;
const otherOwnerKey = "0".repeat(64);

test.each([
  ["path-like checkpoint ID", { id: "../checkpoint" }],
  ["noncanonical checkpoint ID", { id: checkpointManifestFixture.id.toUpperCase() }],
  ["negative archive size", { archiveBytes: -1 }],
  ["fractional archive size", { archiveBytes: 1.5 }],
  ["a filtered restore marked manual", { selection: "filtered" }],
  ["a recovery point marked all eligible", { recoveryReason: "pre-restore", selection: "all-eligible" }],
  ["no members", { members: [] }],
  ["repeated snapshot handle", { members: [member, { ...member, service: "worker" }] }],
  [
    "two snapshots for one store",
    { members: [member, { ...member, handle: { ...member.handle, id: "different-snapshot" } }] },
  ],
  [
    "root/owner key mismatch",
    { owner: { appRoot: "/another/app", ownerKey: checkpointManifestFixture.owner.ownerKey } },
  ],
  [
    "foreign snapshot owner",
    { members: [{ ...member, handle: { ...member.handle, ownerKey: otherOwnerKey } }] },
  ],
  [
    "foreign snapshot app",
    {
      members: [{ ...member, handle: { ...member.handle, store: { ...member.handle.store, app: "beta" } } }],
    },
  ],
  ["different snapshot store", { members: [{ ...member, store: "another-store" }] }],
  ["escaping snapshot ID", { members: [{ ...member, handle: { ...member.handle, id: "../snapshot" } }] }],
  [
    "escaping snapshot store",
    {
      members: [
        {
          ...member,
          store: "..",
          handle: { ...member.handle, store: { ...member.handle.store, store: ".." } },
        },
      ],
    },
  ],
] as const)("rejects a persisted checkpoint with %s", (_case, patch) => {
  const decoded = Schema.decodeUnknownResult(AppCheckpointInfo)({ ...checkpointManifestFixture, ...patch });

  expect(Result.isFailure(decoded)).toBe(true);
});

test("accepts distinct stores belonging to the same service", () => {
  const store = "database-files";
  const additionalMember = {
    ...member,
    store,
    handle: { ...member.handle, id: "other-snapshot", store: { ...member.handle.store, store } },
  };

  const decoded = Schema.decodeUnknownResult(AppCheckpointInfo)({
    ...checkpointManifestFixture,
    members: [member, additionalMember],
  });

  expect(Result.isSuccess(decoded)).toBe(true);
});

test("listing adds transient restore warnings without dropping manifest ownership checks", () => {
  const checkpoint = {
    ...checkpointManifestFixture,
    selection: "explicit",
    archiveBytes: 1234,
    restoreIssue: { reason: "data-identity", message: "The app data identity changed." },
  } satisfies (typeof AppCheckpointListResult.Encoded.checkpoints)[number];
  const decode = Schema.decodeUnknownResult(AppCheckpointListResult);
  const result = decode({ checkpoints: [checkpoint] });
  if (Result.isFailure(result)) throw result.failure;
  expect(Schema.encodeSync(AppCheckpointListResult)(result.success)).toEqual({ checkpoints: [checkpoint] });
  const foreign = { ...checkpoint, owner: { ...checkpoint.owner, ownerKey: otherOwnerKey } };
  expect(Result.isFailure(decode({ checkpoints: [foreign] }))).toBe(true);
});
