import {
  type CommandResultOutcome,
  type ProjectedFailure,
  buildCommandResultEnvelope,
  identityRedactor,
  taggedErrorJson,
} from "@lando/sdk/command-result";
import { McpTransportError } from "@lando/sdk/errors";
import { FailureRole, WorkspaceReceipt } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { BoundedDataInspector, inspectionFailure } from "./bounded-data-inspector";
import { isRuntimeProxy } from "./runtime-proxy";
import { stdioTransportError } from "./stdio-limits";

export const MAX_ADDITIONAL_FAILURE_COUNT = 128;

export interface McpProgressData {
  readonly _tag: "stdout" | "stderr";
  readonly chunk: string;
  readonly service?: string;
  readonly source?: string;
}

export const projectMcpProgressFrame = (value: unknown): McpProgressData => {
  const context = "MCP progress payload";
  if (value === null || typeof value !== "object" || isRuntimeProxy(value)) throw inspectionFailure(context);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw inspectionFailure(context);
  if (Object.getOwnPropertyDescriptor(value, "toJSON") !== undefined) throw inspectionFailure(context);
  const tag = Object.getOwnPropertyDescriptor(value, "_tag")?.value;
  const chunk = Object.getOwnPropertyDescriptor(value, "chunk")?.value;
  const serviceDescriptor = Object.getOwnPropertyDescriptor(value, "service");
  const sourceDescriptor = Object.getOwnPropertyDescriptor(value, "source");
  if ((tag !== "stdout" && tag !== "stderr") || typeof chunk !== "string") throw inspectionFailure(context);
  if (serviceDescriptor !== undefined && typeof serviceDescriptor.value !== "string")
    throw inspectionFailure(context);
  if (sourceDescriptor !== undefined && typeof sourceDescriptor.value !== "string")
    throw inspectionFailure(context);
  return {
    _tag: tag,
    chunk,
    ...(serviceDescriptor === undefined ? {} : { service: serviceDescriptor.value }),
    ...(sourceDescriptor === undefined ? {} : { source: sourceDescriptor.value }),
  };
};

const ownString = (value: object, key: string): string | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw inspectionFailure("MCP command failure");
  return typeof descriptor.value === "string" && descriptor.value.length > 0 ? descriptor.value : undefined;
};

const inspectWorkspaceReceipt = (value: unknown): WorkspaceReceipt => {
  const context = "MCP command failure";
  const inspected = new BoundedDataInspector(context).inspect(value);
  const decoded = Schema.decodeUnknownResult(WorkspaceReceipt)(inspected);
  if (Result.isFailure(decoded)) throw inspectionFailure(context);
  const receipt = decoded.success;
  if (receipt.workspace === undefined) return receipt;
  // Only the native CLI on the hosting machine may disclose this directory.
  const { directory: _directory, ...workspace } = receipt.workspace;
  return { ...receipt, workspace };
};

const resemblesWorkspaceReceipt = (receipt: unknown): boolean => {
  if (receipt === null || typeof receipt !== "object" || isRuntimeProxy(receipt)) return false;
  if (["requestId", "workspaceId", "method", "delivery", "next"].every((key) => Object.hasOwn(receipt, key)))
    return true;
  const workspace: unknown = Object.getOwnPropertyDescriptor(receipt, "workspace")?.value;
  return (
    workspace !== null &&
    typeof workspace === "object" &&
    !isRuntimeProxy(workspace) &&
    Object.hasOwn(workspace, "directory") &&
    (Object.hasOwn(receipt, "workspaceId") || Object.hasOwn(workspace, "workspaceId"))
  );
};

const inspectDiagnosticReceipt = (error: object): WorkspaceReceipt | undefined => {
  const context: unknown = Object.getOwnPropertyDescriptor(error, "context")?.value;
  if (context === null || typeof context !== "object" || isRuntimeProxy(context)) return undefined;
  const receipt = Object.getOwnPropertyDescriptor(context, "receipt");
  // Workspace errors own this key; other errors may carry a workspace receipt or unrelated data.
  if (
    receipt === undefined ||
    !(/^Workspace.*Error$/u.test(ownString(error, "_tag") ?? "") || resemblesWorkspaceReceipt(receipt.value))
  )
    return undefined;
  return inspectWorkspaceReceipt(receipt.value);
};

const projectDiagnosticReceipts = (diagnostic: unknown, workspaceReceipt?: WorkspaceReceipt): unknown => {
  if (diagnostic === null || typeof diagnostic !== "object") return diagnostic;
  // The SDK projection already bounded and normalized the nested diagnostics.
  const cause: unknown = Object.getOwnPropertyDescriptor(diagnostic, "cause")?.value;
  const failures: unknown = Object.getOwnPropertyDescriptor(diagnostic, "failures")?.value;
  const context: unknown = Object.getOwnPropertyDescriptor(diagnostic, "context")?.value;
  const receipt = workspaceReceipt ?? inspectDiagnosticReceipt(diagnostic);
  return {
    ...diagnostic,
    ...(receipt !== undefined && context !== null && typeof context === "object"
      ? { context: { ...context, receipt } }
      : {}),
    ...(cause === undefined ? {} : { cause: projectDiagnosticReceipts(cause) }),
    ...(Array.isArray(failures)
      ? { failures: failures.map((failure: unknown) => projectDiagnosticReceipts(failure)) }
      : {}),
  };
};

const projectFailure = (error: unknown): unknown => {
  if (error === null || typeof error !== "object") return taggedErrorJson(error);
  if (isRuntimeProxy(error)) throw inspectionFailure("MCP command failure");
  for (const field of ["_tag", "message", "remediation", "reason"]) ownString(error, field);
  // Inspect the raw receipt before the SDK can omit it as unsafe.
  const receipt = inspectDiagnosticReceipt(error);
  return projectDiagnosticReceipts(taggedErrorJson(error), receipt);
};

const inspectAdditionalFailures = (
  errors: ProjectedFailure["additionalErrors"],
): ProjectedFailure["additionalErrors"] => {
  const context = "MCP command failure";
  if (isRuntimeProxy(errors)) throw inspectionFailure(context);
  if (Object.getPrototypeOf(errors) !== Array.prototype || Object.hasOwn(errors, "toJSON"))
    throw inspectionFailure(context);
  if (errors.length > MAX_ADDITIONAL_FAILURE_COUNT)
    throw stdioTransportError(
      `MCP command failure exceeded the ${MAX_ADDITIONAL_FAILURE_COUNT} additional failure count limit.`,
    );
  const additionalErrors: Array<{ readonly role: FailureRole; readonly error: unknown }> = [];
  for (let index = 0; index < errors.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(errors, String(index));
    if (descriptor === undefined || !("value" in descriptor)) throw inspectionFailure(context);
    const entry: unknown = descriptor.value;
    if (entry === null || typeof entry !== "object" || isRuntimeProxy(entry))
      throw inspectionFailure(context);
    const role = ownString(entry, "role");
    const error = Object.getOwnPropertyDescriptor(entry, "error");
    if (!Schema.is(FailureRole)(role) || error === undefined || !("value" in error))
      throw inspectionFailure(context);
    additionalErrors.push({ role, error: projectFailure(error.value) });
  }
  return additionalErrors;
};

const inspectAnnotatedReceipt = (outcome: ProjectedFailure): WorkspaceReceipt | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(outcome, "workspaceReceipt");
  if (descriptor === undefined) return undefined;
  const context = "MCP command failure";
  if (!("value" in descriptor)) throw inspectionFailure(context);
  if (descriptor.value === undefined) return undefined;
  return inspectWorkspaceReceipt(descriptor.value);
};

export const inspectMcpCommandOutcome = (
  outcome: CommandResultOutcome,
): Effect.Effect<CommandResultOutcome, McpTransportError> =>
  Effect.try({
    try: (): CommandResultOutcome => {
      if (isRuntimeProxy(outcome)) throw inspectionFailure("MCP command result");
      // A void command has no result to inspect; its envelope omits `result`, as the CLI's does.
      if (outcome._tag === "success")
        return outcome.value === undefined
          ? outcome
          : { _tag: "success", value: new BoundedDataInspector("MCP command result").inspect(outcome.value) };
      const workspaceReceipt = inspectAnnotatedReceipt(outcome);
      const inspected = {
        _tag: "failure",
        error: projectFailure(outcome.error),
        additionalErrors: inspectAdditionalFailures(outcome.additionalErrors),
        ...(workspaceReceipt === undefined ? {} : { workspaceReceipt }),
        ...(Object.hasOwn(outcome, "value")
          ? { value: new BoundedDataInspector("MCP command result").inspect(outcome.value) }
          : {}),
      } as const;
      const envelope = Effect.runSync(
        buildCommandResultEnvelope({
          command: "mcp:inspect",
          resultSchema: Schema.Unknown,
          outcome: inspected,
          redactor: identityRedactor,
        }),
      );
      new BoundedDataInspector("MCP command failure").inspect(envelope.error);
      return inspected;
    },
    catch: (cause) => (cause instanceof McpTransportError ? cause : inspectionFailure("MCP command result")),
  });
