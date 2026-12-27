import { MATCHER_OPERATORS } from "../../core/src/docs/guide-compiler/command-matchers.ts";
import { SERVICE_LOGS_TIMEOUT_MS } from "../../core/src/testing/scenario-service-logs.ts";
import { type GuideHost, scenarioDisposition } from "./disposition.ts";
import type { GuideScenarioAst, GuideScenarioNode, GuideVariant } from "./model.ts";
import { resolveScenario } from "./resolve.ts";
import {
  renderCleanupFinalizer,
  renderStepComponent,
  renderVariableSetup,
  sourceComment,
} from "./test-components.ts";

export const renderScenarioTest = (
  guide: GuideScenarioAst,
  scenario: GuideScenarioNode,
  requestedVariant: GuideVariant | undefined,
  host: GuideHost,
  repoPrefix = "../../../../..",
): string => {
  const body = scenario.caseSource;
  const resolved = resolveScenario(guide, scenario, requestedVariant);
  const disposition = scenarioDisposition(guide, scenario, requestedVariant, host);
  const variant = resolved.variant;
  const axes =
    body && variant?.pairs.length
      ? `, variant: ${JSON.stringify(Object.fromEntries(variant.pairs.map(({ axis, value }) => [axis, value])))}`
      : "";
  const timeout = scenario.timeout ?? guide.frontmatter.timeout;
  const usesLibraryRuntime = resolved.runMode === "library";
  const usesE2eRuntime = disposition.layer === "e2e";
  const variableSetup = renderVariableSetup(resolved.variables);
  const finalizers = resolved.steps.map((step, index) =>
    renderCleanupFinalizer(step, guide.sourcePath, index),
  );
  const cleanupFinalizers = finalizers.filter(Boolean).join("\n");
  const interruptible = body !== undefined || cleanupFinalizers !== "";
  const teardownBudget = Math.max(1, Math.min(120_000, Math.floor(timeout / 4)));
  const deadlineMs = body === undefined ? timeout - teardownBudget : timeout;
  // A failed e2e scenario reads its service logs before teardown, so that time comes on top of the budget.
  const hardTimeoutMs =
    (body === undefined ? timeout : timeout + teardownBudget) +
    (usesE2eRuntime ? SERVICE_LOGS_TIMEOUT_MS : 0);
  const timeoutError =
    body === undefined
      ? "The scenario ran out of time; its cleanup steps ran before the test timeout."
      : "The case ran out of time.";
  const caseSetup =
    body === undefined
      ? ""
      : `  const { cases } = await import(${JSON.stringify(`${repoPrefix}/${body.path}`)});
  const selected: import("${repoPrefix}/scripts/guides/guide-case.ts").GuideCase | undefined = cases[${body.index}];
  if (selected?.id !== ${JSON.stringify(scenario.id)}) throw new Error("Case changed. Regenerate the guide tests.");
`;
  const steps = resolved.steps
    .map((step, index) => {
      const isCleanup = finalizers[index] !== "";
      const components = isCleanup
        ? `    cleanup${index}();`
        : step.components
            .map((component) => renderStepComponent(component, guide.sourcePath))
            .filter(Boolean)
            .join("\n");
      const header = `${sourceComment(guide.sourcePath, step.line)}\n    // @step: ${step.stepName}`;
      if (step.hidden) {
        const hiddenHeader = `${header}\n    // @hidden: ${step.hiddenReason ?? ""}`;
        return components === ""
          ? hiddenHeader
          : isCleanup
            ? `${hiddenHeader}\n${components}`
            : `${hiddenHeader}\n    yield* context.hidden(Effect.gen(function* () {\n${components}\n    }));`;
      }
      return `${header}${components === "" ? "" : `\n${components}`}`;
    })
    .join("\n");
  const variantHeader =
    variant === undefined
      ? "// @variant:"
      : `// @variant: ${variant.pairs.map((pair) => `${pair.axis}=${pair.value}`).join(" ")}`;
  const effectiveTags = disposition.tags;
  const effectivePlatforms = resolved.platforms;
  const platformSkip = disposition.platformSkip;
  const annotationLines = [
    ...(effectiveTags.length === 0 ? [] : [`// @tags: ${effectiveTags.join(",")}`]),
    ...(usesE2eRuntime ? ["// @layer: e2e"] : []),
    ...(effectivePlatforms === undefined ? [] : [`// @platforms: ${effectivePlatforms.join(",")}`]),
    ...(variant?.skip === undefined ? [] : [`// @variant-skip: ${variant.skip.reason}`]),
    ...(resolved.skipOnly ? [`// @skip: ${resolved.skipReason}`] : []),
  ];
  const variantAnnotations = annotationLines.length === 0 ? "" : `\n${annotationLines.join("\n")}`;
  const skips =
    disposition.variantSkip === undefined && disposition.authoredSkip === undefined
      ? disposition.stepSkips
          .map((skip) => `// @skip: ${skip.reason}\ntest.skip(${JSON.stringify(skip.stepName)}, () => {});`)
          .join("\n")
      : "";
  const forcedSkip = disposition.skip !== undefined;
  const label =
    variant === undefined || variant.pairs.length === 0
      ? ""
      : ` (${[...variant.pairs]
          .sort((a, b) => a.axis.localeCompare(b.axis))
          .map((pair) => `${pair.axis}=${pair.value}`)
          .join(" ")})`;
  const taggedTestName = `${effectiveTags.length === 0 ? "" : `${effectiveTags.join(" ")} `}${guide.frontmatter.id}:${scenario.id}${label}${usesE2eRuntime ? " [e2e]" : ""}`;
  const runnableTestName = JSON.stringify(
    platformSkip !== undefined
      ? `${taggedTestName} (${platformSkip})`
      : resolved.skipOnly
        ? `${taggedTestName} (skipped: ${resolved.skipReason})`
        : taggedTestName,
  );
  const skippedE2eTestName = JSON.stringify(
    `${taggedTestName} (skipped: set LANDO_GUIDE_E2E=1, LANDO_SCENARIO_E2E_BINARY, and LANDO_TEST_PODMAN_SOCKET to a live provider socket)`,
  );
  const testNameExpression =
    usesE2eRuntime && !forcedSkip
      ? `(e2eGateEnabled ? ${runnableTestName} : ${skippedE2eTestName})`
      : runnableTestName;
  const testFnExpression = forcedSkip
    ? "test.skip"
    : usesE2eRuntime
      ? "(e2eGateEnabled ? test : test.skip)"
      : "test";
  const contextRunner = usesE2eRuntime
    ? "ScenarioContextFactory.e2e"
    : usesLibraryRuntime
      ? "LandoTesting.withScenarioContext"
      : "withScenarioContext";
  return `// @generated
// @source: ${body?.path ?? guide.sourcePath}:${scenario.line}${body ? `\n// @source-end: ${body.endLine}` : ""}
// @scenario: ${scenario.id}
${scenario.render === false ? "// @render: false\n" : ""}${variantHeader}${variantAnnotations}
// @guide: ${guide.frontmatter.id}

import { join } from "node:path";

import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Result, Schema } from "effect";
import * as eventSchemas from "@lando/sdk/events";
import { publicSchemaRegistry } from "@lando/sdk/schema";
import type { ScenarioRunResult } from "@lando/core/testing";
${usesLibraryRuntime ? 'import * as LandoCore from "@lando/core";\nimport * as LandoTesting from "@lando/core/testing";' : usesE2eRuntime ? 'import { ScenarioContextFactory, hasLiveProviderSocket } from "@lando/core/testing";' : 'import { withScenarioContext } from "@lando/core/testing";'}

${usesE2eRuntime ? 'const e2eGateEnabled = process.env.LANDO_GUIDE_E2E === "1";' : ""}

const schemas: Readonly<Record<string, unknown>> = { ...eventSchemas, ...publicSchemaRegistry };
const machineError = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
});
const decodeMachineFailure = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({
  error: Schema.optionalKey(machineError),
  errors: Schema.optionalKey(Schema.Array(machineError)),
  code: Schema.optionalKey(Schema.String),
})));
// A streaming command's machine output is a frame sequence that ends in one result frame.
const decodeResultFrame = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({
  _tag: Schema.Literal("result"),
  envelope: Schema.Struct({ error: Schema.optionalKey(machineError) }),
})));
const errorTagFromRun = (run: ScenarioRunResult | undefined): string | undefined => {
  if (run === undefined || run.exitCode === 0) return undefined;
  if (run._tag !== undefined) return run._tag;
  for (const output of [run.stdout, run.stderr]) {
    const decoded = decodeMachineFailure(output);
    if (Result.isSuccess(decoded)) {
      const tag = decoded.success.error?._tag ?? decoded.success.errors?.[0]?.code ?? decoded.success.code;
      if (tag !== undefined) return tag;
    }
    const frame = decodeResultFrame(output.trimEnd().split("\\n").at(-1) ?? "");
    if (Result.isSuccess(frame) && frame.success.envelope.error?._tag !== undefined)
      return frame.success.envelope.error._tag;
  }
  return /^code:[ \\t]*([A-Za-z0-9_]+)[ \\t]*$/m.exec(run.stderr)?.[1];
};

const matchesExpected = (actual: unknown, expected: unknown): boolean => {
  if (expected === undefined) return actual !== undefined;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((value, index) => matchesExpected(actual[index], value));
  }
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    const record = expected as Record<string, unknown>;
    const keys = Object.keys(record);
    const operators = keys.filter((key) => MATCHER_OPERATORS.has(key));
    if (operators.length > 0) {
      if (operators.length !== keys.length) throw new Error(\`A matcher mixes operators (\${operators.join(", ")}) with object keys.\`);
      return operators.every((operator) => matchesOperator(actual, operator, record[operator]));
    }
    if (actual === null || typeof actual !== "object") return false;
    return Object.entries(record).every(([key, value]) => matchesExpected((actual as Record<string, unknown>)[key], value));
  }
  return Object.is(actual, expected);
};

// An object of operators is their conjunction: { regex, not } needs both to hold.
const MATCHER_OPERATORS = new Set(${JSON.stringify(MATCHER_OPERATORS)});
const matchesOperator = (actual: unknown, operator: string, value: unknown): boolean => {
  switch (operator) {
    case "regex":
      return typeof value === "string" && new RegExp(value).test(String(actual));
    case "schema": {
      const schema = typeof value === "string" && Object.hasOwn(schemas, value) ? schemas[value] : undefined;
      return Schema.isSchema(schema) && Schema.is(Schema.toEncoded(schema))(actual);
    }
    case "anyOf":
      return Array.isArray(value) && value.some((item) => matchesExpected(actual, item));
    default:
      return !matchesExpected(actual, value);
  }
};

${testFnExpression}(${testNameExpression}, async () => {
${
  usesE2eRuntime
    ? `  if (!hasLiveProviderSocket()) throw new Error("LANDO_GUIDE_E2E=1 requires an answering LANDO_TEST_PODMAN_SOCKET; configure the job-owned runtime before running e2e guides.");
  if (process.env.LANDO_SCENARIO_E2E_BINARY === undefined) throw new Error("LANDO_GUIDE_E2E=1 requires LANDO_SCENARIO_E2E_BINARY.");
`
    : ""
}${
  !interruptible
    ? ""
    : `  const controller = new AbortController();
  // The first signal interrupts the case or triggers scenario cleanup.
  const interrupt = () => {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    controller.abort();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  // Bun records a timeout without stopping the test body, so stop it first and keep time to tear down.
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ${deadlineMs});
  try {
`
}${caseSetup}  const exit = await Effect.runPromiseExit(
    ${contextRunner}({ guideId: ${JSON.stringify(guide.frontmatter.id)}, scenarioId: ${JSON.stringify(scenario.id)}, render: ${scenario.render}${axes}${scenario.faults === undefined ? "" : `, faults: ${JSON.stringify(scenario.faults)}`}${scenario.projectUserMapping === undefined ? "" : `, projectUserMapping: ${JSON.stringify(scenario.projectUserMapping)}`} }, (context) =>
      Effect.gen(function* () {
        let lastRun: ScenarioRunResult | undefined;
        // <Verify event> asserts on what the most recent CLI invocation published.
        let lastEvents: ScenarioRunResult["events"] = [];
${variableSetup === "" ? "" : `${variableSetup}\n`}${cleanupFinalizers === "" ? "" : `${cleanupFinalizers}\n`}${body === undefined ? steps : "        yield* selected.run(context);"}
      }),
    ),${!interruptible ? "" : "\n    { signal: controller.signal },"}
  );
${
  !interruptible
    ? ""
    : `  if (timedOut) throw new Error(${JSON.stringify(timeoutError)});
`
}  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause), { cause: exit.cause });
  expect.hasAssertions();${
    !interruptible
      ? ""
      : `
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }`
  }
}, ${hardTimeoutMs});
${skips === "" ? "" : `\n${skips}\n`}`;
};
