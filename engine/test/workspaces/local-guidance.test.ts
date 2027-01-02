import { expect, test } from "bun:test";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { guidance } from "../../src/workspaces/guidance.ts";
import { uncertain } from "../../src/workspaces/receipts.ts";

const receipt: WorkspaceReceipt = {
  requestId: "req_one",
  workspaceId: "ws_one",
  method: "create",
  delivery: "settled",
  next: [],
  workspace: {
    workspaceId: "ws_one",
    name: "fix-cart",
    project: "project",
    machine: "local",
    state: "stopped",
    commit: "a".repeat(40),
    expired: false,
    fresh: false,
  },
};

test.each([
  [
    "over-budget",
    "The workspace claim exceeds the remaining budget.",
    "Stop a workspace you don't need with `lando workspace:stop <name>` (`lando workspace:list` shows them), or create this one with a smaller --cpus and --memory.",
  ],
  [
    "host-pressure",
    "The target does not have enough available memory for this claim.",
    "Free memory, stop a workspace you don't need with `lando workspace:stop <name>` (`lando workspace:list` shows them), or create a smaller one with --memory.",
  ],
] as const)(
  "admission guidance for %s names workspace:stop and the fitting flags",
  (reason, message, text) => {
    expect(guidance({ tag: "admission", reason }, receipt)).toEqual([message, text]);
  },
);

test("source guidance gives app-plugins its own message and fix", () => {
  expect(guidance({ tag: "source", reason: "app-plugins" }, receipt)).toEqual([
    "The commit or the workspace folder contains .lando/plugins, which a workspace does not allow.",
    "Remove .lando/plugins from the commit or workspace folder, then run the command again.",
  ]);
});

test("source guidance for a broken Landofile names the fix, and the request when unfinished", () => {
  expect(guidance({ tag: "source", reason: "not-an-app" }, receipt)).toEqual([
    "The target could not verify the workspace source.",
    "Fix the project's Landofile, then create the workspace again.",
  ]);
  const unfinished = { ...receipt, delivery: "unfinished" as const };
  expect(guidance({ tag: "source", reason: "not-an-app" }, unfinished)).toEqual([
    "The target could not verify the workspace source.",
    "Fix the reported problem, then run `lando workspace:create --request req_one`.",
  ]);
});

test("an unfinished name-in-use failure names the request to resume", () => {
  expect(guidance({ tag: "request", reason: "name-in-use" }, { ...receipt, delivery: "unfinished" })).toEqual(
    [
      "Another folder or a link is at the workspace's path.",
      "Move that folder or link away on the host, then run `lando workspace:create --request req_one`.",
    ],
  );
});

test.each(["start", "owner"] as const)(
  "a %s approval-required failure names workspace:start and never app:trust",
  (tag) => {
    const failure =
      tag === "start"
        ? ({ tag: "start", reason: "approval-required" } as const)
        : ({
            tag: "owner",
            owner: "HostApprovalRequiredError",
            reason: "approval-required",
          } as const);
    const [message, remediation] = guidance(failure, receipt);
    expect(message).toBe("The workspace still needs host approval.");
    expect(remediation).toBe(
      "Run `lando workspace:start fix-cart` in a terminal on the hosting installation.",
    );
    expect(remediation).not.toContain("app:trust");
    expect(guidance(failure, { ...receipt, machine: { alias: "local", installationId: "here" } })).toEqual([
      "The workspace needs your approval before it can start.",
      "Run `lando workspace:start fix-cart` in a terminal.",
    ]);
  },
);

test("local activation uncertainty offers a fresh start without remote advice", () => {
  expect(
    uncertain({
      ...receipt,
      machine: { alias: "local", installationId: "here" },
      next: [
        {
          id: "apps:workspace:start",
          kind: "supersede",
          args: { workspace: receipt.workspaceId },
          flags: {},
          reason: "finish-partial",
          on: "client",
        },
      ],
    }),
  ).toMatchObject({
    message: "Lando can't tell whether the interrupted step finished.",
    remediation: "Run `lando workspace:start fix-cart` to finish it.",
  });
});

test("an uncertain local outcome names a status command that runs as printed", () => {
  const unknown = {
    ...receipt,
    delivery: "unknown" as const,
    machine: { alias: "local", installationId: "i" },
  };
  const { workspace: _workspace, ...unrecorded } = unknown;
  expect(uncertain(unknown).remediation).toContain("Run `lando workspace:status fix-cart`");
  expect(uncertain(unrecorded).remediation).toContain("Run `lando workspace:status ws_one`");
});
