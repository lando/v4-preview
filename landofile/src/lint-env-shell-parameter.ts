import { EnvironmentAssignment } from "@lando/sdk/landofile";
import type { ConfigLintViolation } from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Schema } from "effect";
import { bareShellParameterName, hostEnvMember } from "./host-env-suggestions.ts";
import { authoredNamedLiterals, isLocalAuthoredYaml } from "./lint-authored-literals.ts";
import { attributeLintIssue } from "./lint-source.ts";
import type { SourceDocument } from "./provenance.ts";

const isEnvironmentAssignment = Schema.is(EnvironmentAssignment);

export const envShellParameterWarnings = (source: SourceDocument): readonly ConfigLintViolation[] => {
  if (!isLocalAuthoredYaml(source)) return [];
  const findings: ConfigLintViolation[] = [];
  for (const { path, name: entryName, value } of authoredNamedLiterals(
    source.document,
    (path) =>
      path.length === 4 && path[0] === "services" && typeof path[1] === "string" && path[2] === "environment",
  )) {
    const name = bareShellParameterName(value);
    if (name === undefined) continue;
    const expression = hostEnvMember(name);
    const prefix = typeof path[3] === "number" ? `${entryName}=` : "";
    const suggestion =
      expression !== undefined && (prefix === "" || isEnvironmentAssignment(prefix + value))
        ? `If you meant your host's value, write ${quoteYamlScalar(prefix + expression)}.`
        : undefined;
    findings.push(
      attributeLintIssue(
        {
          rule: "env.literal-shell-parameter",
          severity: "warning",
          path,
          message: `\`${value}\` is literal text here. Lando does not expand it in an environment value.`,
          ...(suggestion === undefined ? {} : { suggestion }),
          source: { file: source.file, layer: source.layer, path },
          coordinateTarget: "value",
        },
        "fragment",
        [source],
      ),
    );
  }
  return findings;
};
