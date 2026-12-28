import { describe, expect, test } from "bun:test";
import {
  WorkspaceAction,
  WorkspaceInfo,
  WorkspaceReceipt,
  WorkspaceStatus,
  getJsonSchema,
} from "@lando/sdk/schema";
import Ajv2020 from "ajv/dist/2020.js";
import { Result, Schema } from "effect";
import { ajvOptions } from "./landofile-parity-harness.ts";

const ajv = new Ajv2020(ajvOptions);
const strict = { onExcessProperty: "error" } as const;

describe.each([
  [
    "WorkspaceInfo",
    WorkspaceInfo,
    (workspaceId: string): WorkspaceInfo => ({
      workspaceId,
      name: "NUL",
      project: "client.project",
      machine: "build.host",
      state: "pending",
      commit: "a".repeat(40),
      expired: false,
      fresh: false,
    }),
  ],
  [
    "WorkspaceReceipt",
    WorkspaceReceipt,
    (workspaceId: string): WorkspaceReceipt => ({
      workspaceId,
      requestId: "req.create",
      method: "create",
      delivery: "unknown",
      next: [],
    }),
  ],
  ["WorkspaceStatus", WorkspaceStatus, (workspaceId: string): WorkspaceStatus => ({ workspaceId, next: [] })],
  [
    "WorkspaceAction",
    WorkspaceAction,
    (workspaceId: string): WorkspaceAction => ({
      kind: "inspect",
      id: "apps:workspace:status",
      args: { workspace: workspaceId },
      flags: {},
      on: "client",
      reason: "learn-outcome",
    }),
  ],
] as const)("%s workspace ID", (name, schema, makeInput) => {
  const decode = Schema.decodeUnknownResult(schema);
  const validate = ajv.compile(getJsonSchema(name));

  test.each(["0", "ws_01JD8Z4K6M", "CoN-safe", `a${"B_-".repeat(42)}9`])("preserves portable ID %j", (id) => {
    const input = makeInput(id);
    expect(Result.getOrThrow(decode(input, strict))).toEqual(input);
    expect(validate(input)).toBe(true);
  });

  test.each([
    "",
    "a".repeat(129),
    "_leading",
    "-leading",
    "ws.with.dot",
    "../ws",
    "ws\\other",
    "ws\n",
    "wsé",
    "cOn",
    "PrN",
    "AuX",
    "nUl",
    "CoM1",
    "LpT9",
  ])("rejects nonportable ID %j in SDK and JSON Schema", (id) => {
    const input = makeInput(id);
    expect({
      sdk: Result.isSuccess(decode(input, strict)),
      jsonSchema: validate(input),
    }).toEqual({ sdk: false, jsonSchema: false });
  });
});
