import type { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { MalformedCliFlagValueError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import type { DoctorOptions } from "../commands/doctor";
import { resilientDoctorReport } from "../commands/doctor-bootstrap";
import { DOCTOR_SECTION_IDS } from "../commands/doctor-contract";
import { doctorNdjsonReport } from "../commands/doctor-render-ndjson";
import {
  type DoctorReport,
  DoctorReportSchema,
  doctorCompletion,
  renderDoctorReport,
} from "../commands/doctor-report";
import { type DoctorViewOptions, selectDoctorView } from "../commands/doctor-view";
import type { RenderedResult } from "../diagnostic-report";
import type { RenderContext } from "../renderer-boundary";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../spec/command-spec";
import { isMachineResultFormat } from "../spec/format-capabilities";
import { commandResultFormat, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";

export const inputDoctorOptions = (input: unknown): DoctorOptions & DoctorViewOptions => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const sections = stringArrayFlag(flags, "section");
  const statuses = stringArrayFlag(flags, "status").map((status) => {
    if (status === "pass" || status === "warn" || status === "fail") return status;
    throw new MalformedCliFlagValueError({
      message: "--status has a malformed value.",
      flag: "status",
      issue: "invalid_option",
      remediation: "Supply --status with one of: pass, warn, fail.",
    });
  });
  const rawLimit = flags.limit;
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000))
    throw new MalformedCliFlagValueError({
      message: "--limit has a malformed value.",
      flag: "limit",
      issue: "invalid_integer",
      remediation: "Supply --limit with a whole integer from 1 to 1000.",
    });
  const after = stringFlag(flags, "after");
  if (
    after !== undefined &&
    (limit === undefined || !DOCTOR_SECTION_IDS.some((id) => id === after.split("/", 1)[0]))
  )
    throw new MalformedCliFlagValueError({
      message: "--after has a malformed value.",
      flag: "after",
      issue: "invalid_option",
      remediation: "Supply --after with a check id beginning with a valid section id, together with --limit.",
    });
  if (sections.some((id) => !DOCTOR_SECTION_IDS.some((valid) => valid === id)))
    throw new MalformedCliFlagValueError({
      message: "--section has a malformed value.",
      flag: "section",
      issue: "invalid_option",
      remediation: `Supply --section with one of: ${DOCTOR_SECTION_IDS.join(", ")}.`,
    });
  const provider = stringFlag(flags, "provider");
  const fix = flags?.fix === true;
  const app = flags?.app === true;
  const deprecations = flags?.deprecations === true;
  const all = flags?.all === true;
  return {
    ...(statuses.length === 0 ? {} : { statuses }),
    ...(limit === undefined ? {} : { limit }),
    ...(after === undefined ? {} : { after }),
    ...(sections.length === 0 ? {} : { sections }),
    ...(provider === undefined || provider.length === 0 ? {} : { flagProviderId: provider }),
    ...(fix ? { fix: true } : {}),
    ...(app ? { app: true } : {}),
    ...(deprecations ? { deprecations: true } : {}),
    ...(all ? { all: true } : {}),
    ...(signal instanceof AbortSignal ? { signal } : {}),
  };
};

const renderDoctorReportForInput = (
  report: DoctorReport,
  input: unknown,
  ctx?: RenderContext,
): RenderedResult => {
  const options = inputDoctorOptions(input);
  const renderOptions = {
    all: options.all || options.statuses !== undefined || options.limit !== undefined,
    allSelectionInputs: options.all === true,
    selection: [
      ...(options.sections ?? []).flatMap((section) => ["--section", section]),
      ...(options.app === true ? ["--app"] : []),
      ...(options.deprecations === true ? ["--deprecations"] : []),
      ...(options.flagProviderId === undefined ? [] : ["--provider", options.flagProviderId]),
      ...(options.statuses ?? []).flatMap((status) => ["--status", status]),
    ],
  };
  if (
    !report.checks.some(
      (check) =>
        check.details !== undefined &&
        "_tag" in check.details &&
        check.details._tag === "ConfigError" &&
        (check.details.issues?.length ?? 0) > 0,
    )
  ) {
    return renderDoctorReport(report, ctx, renderOptions);
  }
  return {
    _tag: "DiagnosticReport",
    compose: (redact) => {
      const safe = redactValueWithPolicy(
        { redactString: redact },
        structuralRedaction(DoctorReportSchema, "type"),
        report,
      ) as DoctorReport;
      return renderDoctorReport(safe, ctx, renderOptions);
    },
  };
};

const suppressDeprecationDiagnosticsForInput = (input: unknown): boolean =>
  isMachineResultFormat(commandResultFormat(input));

/**
 * Doctor bootstraps at `none` and builds the `provider` runtime inside its own
 * program (see `doctor-bootstrap.ts`) so a bootstrap failure is reported as a
 * self check instead of leaving the user with no diagnostics.
 */
export const metaDoctorSpec: LandoCommandSpec<DoctorReport, unknown, RuntimeLayerFactory> = {
  ...builtInMeta("meta:doctor"),
  resultSchema: DoctorReportSchema,
  ndjsonReport: doctorNdjsonReport,
  run: (input) =>
    Effect.try({
      try: () => inputDoctorOptions(input),
      catch: (error) => error,
    }).pipe(
      Effect.flatMap((options) =>
        resilientDoctorReport(options).pipe(Effect.map((report) => selectDoctorView(report, options))),
      ),
    ),
  render: (result, input, ctx) => renderDoctorReportForInput(result, input, ctx),
  completion: doctorCompletion,
  suppressDeprecationDiagnostics: suppressDeprecationDiagnosticsForInput,
};
