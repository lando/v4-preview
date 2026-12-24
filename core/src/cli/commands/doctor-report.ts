import { CurrentEngineDiagnosis, makeEngineDiagnosis } from "@lando/container-runtime/engine-liveness";
import { Context, Duration, Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { interruptOnAbort } from "../interrupt-on-abort";
import type { DoctorOptions, DoctorSectionResult } from "./doctor";
import type {
  DoctorProvider,
  DoctorReport,
  DoctorSectionFinding,
  DoctorSectionId,
  DoctorSkip,
} from "./doctor-contract";
import type { DoctorDeferredFix, DoctorSectionRun } from "./doctor-host-fix";
import {
  DOCTOR_SECTION_LABELS,
  type DoctorSectionOutcome,
  checksOutcome,
  doctorTreeSummary,
  makeDoctorTree,
  settleDoctorSection,
} from "./doctor-progress";
import { makeDoctorReport } from "./doctor-report-model";
import {
  type DoctorContexts,
  type DoctorSection,
  type DoctorSectionSpec,
  doctorSections,
  selectedDoctorSections,
} from "./doctor-sections";
import { doctorSectionBudgetMs, isolateDoctorSection } from "./doctor-self";
import { resolveSecretsRedactor } from "./secrets-redactor";

export type { DoctorReport } from "./doctor-contract";
export { DoctorReportSchema } from "./doctor-contract";
export { buildDoctorReportSummary, renderDoctorReport } from "./doctor-render-text";
export { doctorCompletion, makeDoctorReport } from "./doctor-report-model";

/** A section's deferred fix, attributed to its report section. */
interface DoctorSectionFix extends DoctorDeferredFix {
  readonly section: DoctorSectionId;
}

export interface DoctorSectionOutput {
  readonly checks: ReadonlyArray<DoctorSectionFinding>;
  readonly skipped: ReadonlyArray<DoctorSkip>;
  readonly provider?: DoctorProvider;
  readonly fixes: ReadonlyArray<DoctorSectionFix>;
}

const stampSection = (section: DoctorSectionId, result: DoctorSectionRun): DoctorSectionOutput => ({
  checks: result.checks.map((finding) => ({ section, ...finding })),
  skipped: (result.skipped ?? []).map((skip) => ({ section, ...skip })),
  ...(result.provider === undefined ? {} : { provider: result.provider }),
  fixes: (result.fixes ?? []).map((fix) => ({ section, ...fix })),
});

const runDoctorSection = <R>(
  spec: DoctorSectionSpec<R>,
  input: { readonly budgetMs: number; readonly redact: (value: string) => string },
): Effect.Effect<DoctorSectionOutput, never, R> =>
  spec.isolate === false
    ? spec.run.pipe(Effect.map((result) => stampSection(spec.id, result)))
    : isolateDoctorSection({
        section: spec.id,
        effect: spec.run,
        fallback: { checks: [] } satisfies DoctorSectionResult,
        budgetMs: input.budgetMs,
        redact: input.redact,
      }).pipe(
        Effect.map((isolated) => {
          const output = stampSection(spec.id, isolated.value);
          return isolated.self === undefined
            ? output
            : { ...output, checks: [...output.checks, isolated.self] };
        }),
      );

export interface CollectDoctorReportInput {
  readonly options: DoctorOptions;
  readonly contexts: DoctorContexts;
  readonly initialChecks?: ReadonlyArray<DoctorSectionFinding>;
  readonly table?: ReadonlyArray<DoctorSection>;
}

const unavailable = (id: DoctorSectionId, reason: string): Effect.Effect<DoctorSectionOutput> =>
  Effect.succeed({ checks: [], skipped: [{ section: id, reason }], fixes: [] });

const collectSection = (
  spec: DoctorSection,
  contexts: DoctorContexts,
  input: Parameters<typeof runDoctorSection>[1],
) => {
  const configReason = "Requires a valid global config; see the global-config check.";
  switch (spec.requires) {
    case "none":
      return runDoctorSection(spec, input).pipe(
        Effect.provide(contexts.runtime ?? contexts.config ?? Context.empty()),
      );
    case "config": {
      const context = contexts.runtime ?? contexts.config;
      return context === undefined
        ? unavailable(spec.id, configReason)
        : runDoctorSection(spec, input).pipe(Effect.provide(context));
    }
    case "runtime": {
      if (contexts.runtime !== undefined)
        return runDoctorSection(spec, input).pipe(Effect.provide(contexts.runtime));
      return unavailable(
        spec.id,
        contexts.config === undefined
          ? configReason
          : "Requires the provider runtime; see the provider-bootstrap check.",
      );
    }
    default: {
      const unreachable: never = spec;
      return unreachable;
    }
  }
};

export const collectDoctorReport = Effect.fn("Doctor.collectReport")(
  (input: CollectDoctorReportInput): Effect.Effect<DoctorReport> =>
    collectWithTree(input).pipe((effect) => interruptOnAbort(effect, input.options.signal)),
);

const collectWithTree = Effect.fnUntraced(function* (input: CollectDoctorReportInput) {
  const options = input.options;
  const sourceEnv = { ...(options.env ?? (yield* CliInvocation).env) };
  const { redact } = yield* resolveSecretsRedactor({ sourceEnv }).pipe(
    Effect.provide(input.contexts.runtime ?? input.contexts.config ?? Context.empty()),
  );
  const budgetMs = doctorSectionBudgetMs(sourceEnv);
  // Half a section, so the provider section can still report an engine that never answers.
  const diagnosis = makeEngineDiagnosis(Duration.millis(Math.min(5_000, budgetMs / 2)));
  const initial = input.initialChecks ?? [];
  const checks: DoctorSectionFinding[] = [...initial];
  const skipped: DoctorSkip[] = [];
  const table = input.table ?? doctorSections({ options, sourceEnv, budgetMs, redact });
  const enabled = selectedDoctorSections(table, options);
  // Bootstrap's global-config finding gets the first row, so a config problem is visible live.
  const configChecks = initial.filter((check) => check.section === "global-config");
  const configRow: ReadonlyArray<DoctorSectionId> = configChecks.length === 0 ? [] : ["global-config"];
  const tree = yield* makeDoctorTree([...configRow, ...enabled.map((spec) => spec.id)]);
  const fixes: DoctorSectionFix[] = [];
  const inspected = yield* Effect.gen(function* () {
    yield* tree.start;
    if (configChecks.length > 0) {
      yield* tree.startTask("global-config");
      yield* settleDoctorSection(
        tree,
        "global-config",
        sectionOutcomeFor("global-config", { checks: configChecks, skipped: [] }),
      );
    }
    let provider: DoctorProvider | undefined;
    for (const spec of enabled) {
      yield* tree.startTask(spec.id);
      const output = yield* collectSection(spec, input.contexts, { budgetMs, redact }).pipe(
        Effect.provideService(CurrentEngineDiagnosis, diagnosis),
      );
      if (spec.id === "provider") provider = output.provider;
      checks.push(...output.checks);
      skipped.push(...output.skipped);
      fixes.push(...output.fixes);
      // Findings recorded before collection (a provider-bootstrap self check) settle their section's row too.
      const prior = initial.filter((check) => check.section === spec.id);
      yield* settleDoctorSection(
        tree,
        spec.id,
        sectionOutcomeFor(spec.id, { ...output, checks: [...prior, ...output.checks] }),
      );
    }
    const report = makeDoctorReport({ provider, checks, skipped });
    yield* tree.close(doctorTreeSummary(report.summary));
    return { report, provider };
  }).pipe(Effect.onInterrupt(() => tree.settleInterrupt("doctor · interrupted")));
  if (fixes.length === 0) return inspected.report;
  // Fixes that ask run once the tree has closed, so their questions own the terminal.
  let fixed: ReadonlyArray<DoctorSectionFinding> = checks;
  for (const fix of fixes) {
    const findings = (yield* fix.run).map((finding) => ({ section: fix.section, ...finding }));
    fixed = replaceFindings(fixed, fix, findings);
  }
  return makeDoctorReport({ provider: inspected.provider, checks: fixed, skipped });
});

/** `fix`'s findings take the place of the ones it settles, keeping the report's order. */
const replaceFindings = (
  checks: ReadonlyArray<DoctorSectionFinding>,
  fix: DoctorSectionFix,
  findings: ReadonlyArray<DoctorSectionFinding>,
): ReadonlyArray<DoctorSectionFinding> => {
  const settles = (check: DoctorSectionFinding) => check.section === fix.section && check.name === fix.check;
  const at = checks.findIndex(settles);
  const kept = checks.filter((check) => !settles(check));
  const index = at === -1 ? kept.length : at;
  return [...kept.slice(0, index), ...findings, ...kept.slice(index)];
};

const sectionOutcomeFor = (
  id: DoctorSectionId,
  output: Pick<DoctorSectionOutput, "checks" | "skipped">,
): DoctorSectionOutcome => {
  if (output.checks.length === 0 && output.skipped.length > 0)
    return { summary: `${DOCTOR_SECTION_LABELS[id]} · skipped`, skipped: true };
  return checksOutcome(id, output.checks);
};
