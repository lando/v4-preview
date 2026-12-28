import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { isMailHog } from "./catalog.ts";
import { type ServiceLoweringContext, type V4Wire, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { droppedServiceKey } from "./service-diagnostics.ts";

const PROGRAM: ReadonlySet<string> = new Set(["image", "build", "command", "entrypoint"]);

/** A MailHog service without its own image and command, which Mailpit can't run. */
export const withoutMailHogProgram = (
  service: unknown,
  ctx: ServiceLoweringContext,
  diagnostics: ConfigTranslateDiagnostic[],
): unknown => {
  if (!hasPlainObjectPrototype(service) || service.api === 4 || !isMailHog(service.type)) return service;
  const without = (settings: V4Wire, ...parent: readonly string[]): V4Wire =>
    Object.fromEntries(
      Object.entries(settings).filter(([key]) => {
        // `build` on the service itself holds build steps.
        if (!PROGRAM.has(key) || (key === "build" && parent.length === 0)) return true;
        diagnostics.push(
          droppedServiceKey({
            ctx,
            relative: [...parent, key],
            message: `${key} ran MailHog, and Lando 4 runs Mailpit in its place.`,
            remediation: "Remove it, or set one that runs Mailpit.",
          }),
        );
        return false;
      }),
    );
  return Object.fromEntries(
    Object.entries(without(service)).map(([key, value]) => [
      key,
      (key === "overrides" || key === "services") && hasPlainObjectPrototype(value) && !isLegacyTagged(value)
        ? without(value, key)
        : value,
    ]),
  );
};
