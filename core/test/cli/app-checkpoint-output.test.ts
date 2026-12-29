import { expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import {
  renderCheckpointCreated,
  renderCheckpointList,
  renderCheckpointRestore,
} from "../../src/cli/commands/app-checkpoint.ts";
import { checkpoint, checkpointList, checkpointRestore } from "./app-checkpoint-fixture.ts";

const redact = createRedactor("secrets").redactString;

test("creation and listing redact and escape the note without inventing a legacy size", () => {
  for (const report of [renderCheckpointCreated(checkpoint), renderCheckpointList(checkpointList)]) {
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
  const recovery = {
    ...checkpoint,
    id: "bd67eed6-e967-413c-b8d6-050d318771e2",
    recoveryReason: "pre-restore",
  } as const;
  const undoCommand = `lando app:checkpoint:restore ${recovery.id}`;
  expect(renderCheckpointRestore({ ...checkpointRestore, recovery, undoCommand }).compose(redact)).toContain(
    undoCommand,
  );
  expect(renderCheckpointRestore(checkpointRestore).compose(redact)).not.toContain("checkpoint:restore");
});
