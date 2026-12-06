import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { ClaimCursor } from "./claims.ts";
import { type V4Wire, hasPlainObjectPrototype } from "./lowering-contract.ts";
import type { Report } from "./lowering-report.ts";

/** Preserve the declaration order before checking which services converted. */
export const legacyPrimaryClaims = (services: Readonly<Record<string, unknown>>): readonly string[] =>
  Object.entries(services).flatMap(([name, service]) =>
    hasPlainObjectPrototype(service) &&
    !isLegacyTagged(service) &&
    service.api === 4 &&
    service.primary === true
      ? [name]
      : [],
  );

export const accountPrimary = (cursor: ClaimCursor, diagnostics: ConfigTranslateDiagnostic[]): void => {
  const path = ["primary"];
  const value = cursor.peek(path);
  if (value === undefined) return;
  if (typeof value === "boolean") cursor.acceptNoOp(path);
  else diagnostics.push(cursor.rejectTree(path, "Expected a boolean primary claim.", "Use true or false."));
};

export const lowerPrimary = (
  claims: readonly string[],
  converted: ReadonlyMap<string, V4Wire>,
  report: Report,
): string | undefined => {
  let winner: string | undefined;
  for (const name of claims) {
    const path = ["services", name, "primary"];
    if (!converted.has(name)) {
      report(
        "dropped",
        path,
        "The primary claim was omitted because its service could not be converted.",
        "Set top-level primary: after repairing the service.",
      );
    } else if (winner === undefined) {
      winner = name;
    } else {
      report(
        "dropped",
        path,
        `The primary claim was omitted because ${winner} is the first converted service that claims it.`,
        "Set top-level primary: to the intended default service.",
      );
    }
  }
  return winner;
};
