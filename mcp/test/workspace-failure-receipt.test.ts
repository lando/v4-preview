import { expect, test } from "bun:test";
import { dispatchTool } from "@lando/mcp/dispatch";
import { outcomeFromExit } from "@lando/mcp/execute";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { inspectMcpCommandOutcome } from "@lando/mcp/result-inspector";
import { MAX_OUTBOUND_QUEUED_BYTES } from "@lando/mcp/stdio-limits";
import {
  annotateWorkspaceReceipt,
  buildCommandResultEnvelope,
  identityRedactor,
} from "@lando/sdk/command-result";
import { WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Cause, Effect, Schema } from "effect";

const receipt = {
  requestId: "start-1",
  workspaceId: "fix-cart",
  method: "start",
  delivery: "unfinished",
  next: [
    {
      kind: "resume",
      id: "apps:workspace:start",
      args: {},
      flags: { request: "start-1" },
      on: "client",
      reason: "resume-same-machine",
    },
  ],
} as const satisfies WorkspaceReceipt;

test.each(["annotation", "diagnostic", "both"] as const)(
  "MCP dispatch exposes recovery choices from %s without the host worktree directory",
  async (source) => {
    const directory = "/host/worktrees/fix-cart";
    const secret = "private-workspace-token";
    const workspaceReceipt = {
      ...receipt,
      warnings: [`Reconciliation failed for ${secret}`],
      workspace: {
        workspaceId: "fix-cart",
        name: "fix-cart",
        project: "store",
        machine: "local",
        state: "partial",
        commit: "a".repeat(40),
        expired: false,
        fresh: false,
        directory,
      },
    } satisfies WorkspaceReceipt;
    const detail = { machineHint: "local" };
    const diagnostic = new WorkspaceUncertainError({
      message: "Cannot prove the start outcome.",
      remediation: "Check status.",
      reason: "outcome-unknown",
      context: {
        receipt:
          source === "both" ? { ...workspaceReceipt, warnings: ["older observation"] } : workspaceReceipt,
      },
    });
    if (diagnostic.context !== undefined) Object.assign(diagnostic.context, detail);
    const failure = Cause.fail(
      source === "annotation" ? { _tag: "ServiceStartError", message: "Start failed." } : diagnostic,
    );
    const command = Effect.failCause(
      source === "diagnostic" ? failure : annotateWorkspaceReceipt(failure, workspaceReceipt),
    );
    const entry: McpCommandEntry = {
      kind: "command",
      spec: { id: "app:start", summary: "Start app", resultSchema: Schema.Void, run: () => command },
    };
    const redactor = createRedactor("secrets", { values: [secret] });

    const result = await Effect.runPromise(
      dispatchTool(
        { toolId: entry.spec.id },
        {
          registry: new Map([[entry.spec.id, entry]]),
          effective: new Set([entry.spec.id]),
          allowlistSource: "defaults",
          redactor,
          resultRedactor: () => Effect.succeed(redactor),
          execute: () => Effect.flatMap(Effect.exit(command), outcomeFromExit),
        },
      ),
    );

    expect(result.envelope).toMatchObject({
      ok: false,
      error: {
        _tag: source === "annotation" ? "ServiceStartError" : "WorkspaceUncertainError",
        context: {
          ...(source === "annotation" ? {} : detail),
          receipt: {
            ...receipt,
            warnings: ["Reconciliation failed for [redacted]"],
            workspace: { workspaceId: "fix-cart", state: "partial" },
          },
        },
      },
    });
    expect(result.text).not.toContain(directory);
  },
);

test("MCP preserves non-workspace diagnostic receipts", () => {
  const otherReceipt = { workspace: { directory: "resource-namespace" }, transaction: "restore-1" };
  const envelope = Effect.runSync(
    inspectMcpCommandOutcome({
      _tag: "failure",
      error: { _tag: "RestoreError", message: "Restore failed.", context: { receipt: otherReceipt } },
      additionalErrors: [],
    }).pipe(
      Effect.flatMap((outcome) =>
        buildCommandResultEnvelope({
          command: "db:restore",
          resultSchema: Schema.Void,
          outcome,
          redactor: identityRedactor,
        }),
      ),
    ),
  );

  expect(envelope.error?.context).toEqual({ receipt: otherReceipt });
});

test.each(["annotation", "nested field"] as const)(
  "MCP rejects a receipt %s accessor without invoking it",
  (location) => {
    let calls = 0;
    const outcome = {
      _tag: "failure" as const,
      error: "start failed",
      additionalErrors: [],
      workspaceReceipt: { ...receipt },
    };
    Object.defineProperty(
      location === "annotation" ? outcome : outcome.workspaceReceipt,
      location === "annotation" ? "workspaceReceipt" : "warnings",
      {
        enumerable: true,
        get: () => {
          calls += 1;
          return location === "annotation" ? receipt : ["unsafe"];
        },
      },
    );

    const result = Effect.runSync(Effect.result(inspectMcpCommandOutcome(outcome)));

    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "McpTransportError" } });
    expect(calls).toBe(0);
  },
);

test("MCP charges recovery receipts to the combined failure byte budget", () => {
  const text = "x".repeat(MAX_OUTBOUND_QUEUED_BYTES / 2);
  const result = Effect.runSync(
    Effect.result(
      inspectMcpCommandOutcome({
        _tag: "failure",
        error: { _tag: "ServiceStartError", message: text },
        additionalErrors: [],
        workspaceReceipt: { ...receipt, warnings: [text] },
      }),
    ),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "McpTransportError" } });
});
