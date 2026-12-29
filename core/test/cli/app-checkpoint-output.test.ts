import { expect, test } from "bun:test";
import { AppCheckpointInfo, appIdentityKey } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Schema } from "effect";
import {
  renderCheckpointCreated,
  renderCheckpointList,
  renderCheckpointRestore,
} from "../../src/cli/commands/app-checkpoint.ts";

const ownerKey = appIdentityKey("owner", "/shop");
const checkpoint = Schema.decodeUnknownSync(AppCheckpointInfo)({
  id: "2144d2f4-c53d-4fbb-8263-ba513782ec2a",
  owner: { appRoot: "/shop", ownerKey },
  dataName: "shop",
  createdAt: "2026-08-15T00:00:00Z",
  recoveryReason: "manual",
  note: "migration\n\u001b[2Jpassword=private-value",
  members: [
    {
      service: "web",
      store: "uploads",
      handle: { ownerKey, id: "snapshot", store: { app: "shop", store: "uploads" } },
    },
  ],
});
const redact = createRedactor("secrets").redactString;

test("creation and listing redact and escape the note without inventing a legacy size", () => {
  for (const report of [
    renderCheckpointCreated(checkpoint),
    renderCheckpointList({ checkpoints: [checkpoint] }),
  ]) {
    const text = report.compose(redact);
    expect(text).toContain("migration\\u000a\\u001b[2J");
    expect(text).not.toContain("private-value");
    expect(text).not.toContain("0 bytes");
  }
});

test("list displays the recorded byte count and treats restore diagnostics as untrusted text", () => {
  const report = renderCheckpointList({
    checkpoints: [
      {
        ...checkpoint,
        selection: "explicit",
        archiveBytes: 1536,
        restoreIssue: { reason: "store-selection", message: "uploads\r\u001b[2J" },
      },
    ],
  }).compose(redact);
  expect(report).toContain("1536 bytes");
  expect(report).toContain("uploads\\u000d\\u001b[2J");
  expect(report).not.toContain("\u001b");
});

test("restore offers the exact recovery command only when a backup was made", () => {
  const receipt = { checkpoint, restored: ["uploads"] };
  const recovery = {
    ...checkpoint,
    id: "bd67eed6-e967-413c-b8d6-050d318771e2",
    recoveryReason: "pre-restore",
  } as const;
  const undoCommand = `lando app:checkpoint:restore ${recovery.id}`;
  expect(renderCheckpointRestore({ ...receipt, recovery, undoCommand }).compose(redact)).toContain(
    undoCommand,
  );
  expect(renderCheckpointRestore(receipt).compose(redact)).not.toContain("checkpoint:restore");
});
