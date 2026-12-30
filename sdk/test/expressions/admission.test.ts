import { describe, expect, test } from "bun:test";
import {
  type ExpressionAdmissionPolicy,
  LANDOFILE_EXPRESSION_SCOPES,
  admitExpression,
  expressionTouchesOnlyScopes,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import { Result } from "effect";

const parse = (source: string) => {
  const parsed = parseExpressionEither(source, {
    filePath: "/app/.lando.yml",
    bareShellParameters: "preserve",
  });
  if (Result.isFailure(parsed)) throw parsed.failure;
  return parsed.success;
};

// The loader's shape: every Landofile scope is known, a few are admitted, helpers must be pure.
const loadSite: ExpressionAdmissionPolicy = {
  knownScopes: LANDOFILE_EXPRESSION_SCOPES,
  admittedScopes: ["env", "app"],
  helpers: "pure",
  shellParameters: "reject",
  secretReferences: "reject",
};
// The fragment's shape: every known scope and helper is admitted, shell and secret text too.
const fragmentSite: ExpressionAdmissionPolicy = {
  ...loadSite,
  admittedScopes: LANDOFILE_EXPRESSION_SCOPES,
  helpers: "known",
  shellParameters: "admit",
  secretReferences: "admit",
};

describe("admitExpression", () => {
  test.each([
    ["{{ lowr(info.x) }}-${FOO}", loadSite, { _tag: "UnknownHelper", names: ["lowr"] }],
    ["{{ which(info.x) }}-${FOO}", loadSite, { _tag: "ShellParameter", name: "FOO", operator: "plain" }],
    [
      "{{ which(info.x) }}",
      loadSite,
      { _tag: "ScopeNotAdmitted", names: ["info"], admitted: ["env", "app"] },
    ],
    ['{{ map(env.LIST | split(","), "nope") }}', fragmentSite, { _tag: "UnknownHelper", names: ["nope"] }],
    ["{{ map(env.LIST, env.HELPER) }}", loadSite, { _tag: "DynamicHelper" }],
    ["{{ env.A }}-${secret:TOKEN}", loadSite, { _tag: "SecretNotAdmitted" }],
  ] as const)("reports %s first for its most fundamental cause", (source, policy, cause) => {
    // When
    const admission = admitExpression(parse(source), policy);
    // Then
    expect(admission._tag === "Rejected" ? admission.causes[0] : admission).toEqual(cause);
  });

  test.each([["{{ map(env.LIST, env.HELPER) }}-${FOO}-${secret:TOKEN}"], ["{{ which(info.x) }}"]])(
    "admits %s where the site allows every read",
    (source) => {
      // When
      const admission = admitExpression(parse(source), fragmentSite);
      // Then
      expect(admission._tag).toBe("Admitted");
    },
  );
});

test("inspects both ends of a long parsed chain before admission", () => {
  const ast = parse(`{{ services.web.url ${"|| 'fallback' ".repeat(20000)} || env.URL }}`);
  expect(expressionTouchesOnlyScopes(ast, ["env"])).toBe(false);
  expect(expressionTouchesOnlyScopes(ast, ["services", "env"])).toBe(true);
  expect(admitExpression(ast, loadSite)).toMatchObject({
    _tag: "Rejected",
    causes: [{ _tag: "ScopeNotAdmitted", names: ["services"] }],
  });
  expect(
    admitExpression(ast, {
      ...fragmentSite,
      value: { kind: "string", planTimeScopes: ["services"] },
    })._tag,
  ).toBe("Admitted");
});
