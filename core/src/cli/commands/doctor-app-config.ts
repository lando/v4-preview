import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import {
  type ConfigLintResult,
  type ConfigLintViolation,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import type { DoctorFinding, DoctorSectionResult } from "./doctor-contract";

export const appConfigForReport = () =>
  appConfigLint().pipe(
    Effect.catchTag("LandofileNotFoundError", (error) =>
      Effect.succeed({
        app: "",
        file: "(none)",
        landofile: "(none)",
        valid: false,
        violations: [
          {
            rule: "landofile.discovery",
            severity: "error",
            path: [],
            scopes: ["fragment"],
            message: error.message,
          },
        ],
      } satisfies ConfigLintResult),
    ),
    Effect.catchTag("LandofileFormConflictError", (error) =>
      Effect.succeed({
        app: "",
        file: error.yamlPath,
        landofile: error.yamlPath,
        valid: false,
        violations: [
          {
            rule: "landofile.discovery",
            severity: "error",
            path: [],
            scopes: ["fragment"],
            message: error.message,
          },
        ],
      } satisfies ConfigLintResult),
    ),
  );

const violationLocation = (violation: ConfigLintViolation): string => {
  const formatted = formatValidationIssuePath(violation.path);
  return formatted.length === 0 ? "(root)" : formatted;
};

const findingStatus = { error: "fail", warning: "warn", info: "pass" } as const;

export const appConfigFindings = (result: ConfigLintResult): ReadonlyArray<DoctorFinding> => {
  if (result.violations.length === 0)
    return [
      {
        name: "app-config-lint",
        status: "pass",
        severity: "info",
        context: { file: result.landofile },
        solutions: [],
      },
    ];
  return result.violations.map((violation) => {
    const location = violationLocation(violation);
    const file =
      violation.source !== undefined && "file" in violation.source
        ? (violation.source.file ?? result.landofile)
        : result.landofile;
    return {
      name: violation.rule,
      subject: `${file}#${location}`,
      status: findingStatus[violation.severity],
      severity: violation.severity === "warning" ? "warn" : violation.severity,
      context: {
        file,
        location,
        message: [violation.message, ...(violation.detail ?? [])].join("\n"),
        ...(violation.reason === undefined ? {} : { reason: violation.reason }),
        ...(violation.line === undefined ? {} : { line: String(violation.line) }),
        ...(violation.column === undefined ? {} : { column: String(violation.column) }),
        ...(violation.source === undefined ? {} : { source: violation.source.layer }),
      },
      solutions:
        violation.suggestion === undefined ? [] : [{ kind: "manual", description: violation.suggestion }],
      details: violation,
    };
  });
};

export const appConfigSection = (result: ConfigLintResult): DoctorSectionResult => ({
  checks: appConfigFindings(result),
  ...(result.skipped?.length
    ? {
        skipped: result.skipped.map(({ stage, path, message }) => ({
          check: path === undefined ? stage : `${stage} [${formatValidationIssuePath(path)}]`,
          reason: message,
        })),
      }
    : {}),
});
