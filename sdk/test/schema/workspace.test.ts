import { describe, expect, test } from "bun:test";
import {
  WorkspaceAdmissionError,
  WorkspaceExecError,
  WorkspaceMachineError,
  WorkspacePreviewError,
  WorkspaceRunError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import {
  WorkspaceAction,
  WorkspaceClaim,
  WorkspaceInfo,
  type WorkspaceReceipt,
  WorkspaceStatus,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const strict = { onExcessProperty: "error" } as const;
const request = { requestId: "req_01JD8Z4K7Q", method: "create" } as const;
const workspaceId = "ws_01JD8Z4K6M";
const info = {
  workspaceId,
  name: "spike",
  project: "project_1",
  machine: "local",
  state: "pending",
  commit: "a".repeat(40),
  expired: false,
  fresh: false,
} satisfies WorkspaceInfo;
const requested = { cpus: 0.125, memoryBytes: 256 * 1024 * 1024 };
const failureFields = { message: "Request failed.", remediation: "Check workspace status." };

describe("workspace recovery contracts", () => {
  test("a lost create response preserves the chosen installation and exact resume inputs", () => {
    const receipt = {
      ...request,
      workspaceId,
      delivery: "unknown",
      machine: { alias: "builder", installationId: "inst_7c1e52" },
      placement: {
        mode: "auto",
        chosen: "builder",
        candidates: [
          { machine: "local", verdict: "unreachable", reason: "timeout" },
          {
            machine: "builder",
            verdict: "fits-after-reconcile",
            reason: "expired",
            budget: { cpus: 2, memoryBytes: 4_294_967_296 },
            claimed: requested,
            reclaimable: requested,
            requested,
            headroom: { availableMemoryBytes: 0, effectiveAvailableMemoryBytes: 0, loadAverage1m: 1.5 },
          },
        ],
      },
      warnings: ["stop-failed"],
      next: [
        {
          kind: "inspect",
          id: "apps:workspace:status",
          args: { workspace: workspaceId },
          flags: {},
          on: "client",
          reason: "learn-outcome",
        },
        {
          kind: "resume",
          id: "apps:workspace:create",
          args: {},
          flags: { request: request.requestId },
          on: "client",
          reason: "resume-same-machine",
        },
      ],
    } satisfies WorkspaceReceipt;
    const failure = new WorkspaceUncertainError({
      ...failureFields,
      reason: "response-lost",
      context: { receipt },
    });

    const wire = Schema.encodeSync(WorkspaceUncertainError)(failure);
    expect(Schema.decodeUnknownSync(WorkspaceUncertainError)(wire, strict).context?.receipt).toEqual(receipt);
  });

  test("a new stop supersedes a request, while a stop with --request resumes it", () => {
    const stop = { id: "apps:workspace:stop", on: "client", reason: "release-held-claim" };
    const fresh = { ...stop, args: { workspace: workspaceId }, flags: {} };
    const retry = { ...stop, args: {}, flags: { request: "req_stop" }, reason: "resume-same-machine" };
    const decode = Schema.decodeUnknownResult(WorkspaceAction);
    expect(Result.isSuccess(decode({ ...fresh, kind: "supersede" }, strict))).toBe(true);
    expect(Result.isSuccess(decode({ ...retry, kind: "resume" }, strict))).toBe(true);
    for (const invalid of [
      fresh,
      { ...fresh, kind: "inspect" },
      { ...fresh, kind: "resume" },
      { ...retry, kind: "supersede" },
      { ...retry, kind: "resume", id: "apps:workspace:status" },
    ]) {
      expect(Result.isFailure(decode(invalid, strict))).toBe(true);
    }
  });

  test("host approval and preserving commits are prerequisites, not read-only inspections", () => {
    const decode = Schema.decodeUnknownResult(WorkspaceAction);
    for (const command of [
      { id: "app:trust", on: "target", args: {}, reason: "approval-required" },
      { id: "apps:workspace:fetch", on: "client", args: { workspace: workspaceId }, reason: "unmerged" },
    ]) {
      expect(Result.isSuccess(decode({ ...command, kind: "prerequisite", flags: {} }, strict))).toBe(true);
      expect(Result.isFailure(decode({ ...command, kind: "inspect", flags: {} }, strict))).toBe(true);
    }
  });

  test.each([40, 64])("preserves full %d-character commit IDs for the base and HEAD", (length) => {
    const observed = {
      ...info,
      state: "running",
      commit: "a".repeat(length),
      headCommit: "b".repeat(length),
    } satisfies WorkspaceInfo;
    expect(Schema.decodeUnknownSync(WorkspaceInfo)(observed, strict)).toEqual(observed);
  });

  test("a workspace observation preserves an underscore-prefixed sandbox service name", () => {
    const observed = { ...info, state: "running", sandbox: "_worker" };
    expect(Schema.decodeUnknownSync(WorkspaceInfo)(observed, strict).sandbox).toBe("_worker");
  });

  test.each(["_worker", "8.3", `${"a".repeat(63)}.${"b".repeat(63)}.db`])(
    "a recorded partial workspace retains service %s, timestamps, and checkpoint progress on the wire",
    (service) => {
      const status = {
        workspaceId,
        workspace: {
          ...info,
          machine: "builder",
          state: "partial",
          generation: 2,
          services: [service],
          claim: { ...requested, enforcement: "advisory", enforcementReason: "provider-unsupported" },
          routes: ["https://spike.lndo.site"],
          observedAt: "2026-06-14T00:00:00.000Z",
          expiresAt: "2026-06-14T08:00:00Z",
          uses: {},
          pending: request,
        },
        pending: { ...request, delivery: "unfinished", outcome: "start-failed", completed: ["import"] },
        next: [],
      } satisfies WorkspaceStatus;

      expect(Schema.decodeUnknownSync(WorkspaceStatus)(status, strict)).toEqual(status);
    },
  );

  test("only advisory claims require and allow the unsupported-provider reason", () => {
    const isClaim = Schema.is(WorkspaceClaim);
    const unsupported = { enforcementReason: "provider-unsupported" };
    for (const enforcement of ["pending", "per-container"]) {
      expect(isClaim({ ...requested, enforcement })).toBe(true);
      expect(isClaim({ ...requested, enforcement, ...unsupported })).toBe(false);
    }
    expect(isClaim({ ...requested, enforcement: "advisory" })).toBe(false);
    expect(isClaim({ ...requested, enforcement: "advisory", enforcementReason: "unknown" })).toBe(false);
  });

  test.each([{ cpus: 0 }, { cpus: 0.1234 }, { memoryBytes: requested.memoryBytes - 1 }])(
    "rejects out-of-range or imprecise claims: %j",
    (invalid) => {
      expect(Schema.is(WorkspaceClaim)({ ...requested, ...invalid, enforcement: "pending" })).toBe(false);
    },
  );

  test.each([
    { workspaceId: "../other" },
    { project: "" },
    { machine: "user@host" },
    { generation: -1 },
    { commit: "main" },
    { commit: "a".repeat(41) },
    { commit: "A".repeat(40) },
    { headCommit: "deadbee" },
    { headCommit: "g".repeat(64) },
    { headCommit: "F".repeat(64) },
    { services: ["bad..key"] },
    { services: ["web", "web"] },
    { sandbox: "bad..key" },
    { uses: { run: 0.5 } },
    { uses: { export: 1 } },
    { observedAt: "yesterday" },
    { state: "removed" },
  ])("rejects invalid workspace observations: %j", (invalid) => {
    const result = Schema.decodeUnknownResult(WorkspaceInfo)({ ...info, ...invalid }, strict);
    expect(Result.isFailure(result)).toBe(true);
  });

  test("a busy admission reports the concurrent use kinds but cannot carry a foreign error reason", () => {
    const busy = {
      ...failureFields,
      _tag: "WorkspaceAdmissionError",
      reason: "busy",
      uses: { attach: 1, run: 2 },
    };
    expect(Schema.decodeUnknownSync(WorkspaceAdmissionError)(busy, strict).uses).toEqual(busy.uses);
    const invalid = Schema.decodeUnknownResult(WorkspaceAdmissionError)({ ...busy, reason: "stale" });
    expect(Result.isFailure(invalid)).toBe(true);
  });

  test("only a denied machine request carries a closed denial reason", () => {
    const denied = { ...failureFields, _tag: "WorkspaceMachineError", reason: "denied" };
    const decode = Schema.decodeUnknownResult(WorkspaceMachineError);
    expect(Result.isSuccess(decode({ ...denied, denial: "stale-offer" }))).toBe(true);
    expect(Result.isFailure(decode(denied))).toBe(true);
    expect(Result.isFailure(decode({ ...denied, denial: "other" }))).toBe(true);
    expect(Result.isFailure(decode({ ...denied, reason: "unreachable", denial: "revoked" }))).toBe(true);
  });

  test.each([
    ["run", WorkspaceRunError, { _tag: "WorkspaceRunError", reason: "sensitive-input" }, "no-sandbox"],
    [
      "exec/attach",
      WorkspaceExecError,
      { _tag: "WorkspaceExecError", reason: "no-sandbox" },
      "preview-unavailable",
    ],
    [
      "preview",
      WorkspacePreviewError,
      { _tag: "WorkspacePreviewError", reason: "preview-unavailable" },
      "sensitive-input",
    ],
  ] as const)(
    "the %s error round-trips its receipt and refuses reason codes from other operations",
    (_operation, schema, failure, foreign) => {
      const receipt = { ...request, workspaceId, delivery: "unknown", next: [] } satisfies WorkspaceReceipt;
      const wire = { ...failureFields, ...failure, context: { receipt } };
      const decoded = Schema.decodeUnknownSync(schema)(wire, strict);

      expect(Schema.encodeSync(schema)(decoded, strict)).toEqual(wire);
      expect(Result.isFailure(Schema.decodeUnknownResult(schema)({ ...wire, reason: foreign }, strict))).toBe(
        true,
      );
    },
  );
});
