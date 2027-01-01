import { Effect } from "effect";
import { type TemplateDataPackage, decodeTemplateDataPackage } from "../schema/template-data.ts";
import { ContractFailure } from "./_shared.ts";

/**
 * Inspect a parsed package.json fixture without reading directories or loading code.
 * These are proposed locators. The runtime still rejects these keys on install and link.
 */
export const inspectTemplateDataContributions = Effect.fnUntraced(function* (
  packageJson: unknown,
): Effect.fn.Return<TemplateDataPackage["contributions"], ContractFailure> {
  const decoded = yield* Effect.result(decodeTemplateDataPackage(packageJson));
  if (decoded._tag === "Failure") {
    const { assertion } = decoded.failure;
    return yield* new ContractFailure({ message: `Template data contract failed: ${assertion}`, assertion });
  }
  return decoded.success.contributions;
});
