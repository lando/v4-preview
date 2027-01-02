import { isLegacyTagged, override } from "@lando/sdk/landofile";
import { ContainerUser } from "@lando/sdk/schema";
import { Schema } from "effect";
import { serviceCursor } from "./claims.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { unsupportedServiceKey } from "./service-diagnostics.ts";

/** The words Lando 3 read as off. */
const DISABLED = /^(?:0|false|off|disabled?)$/iu;

export const lowerHealthcheck = (service: V4Wire, ctx: ServiceLoweringContext): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const patch: Record<string, unknown> = {};
  const diagnostics: LoweringPatch["diagnostics"][number][] = [];
  let blocked = false;
  const health = cursor.take(["healthcheck"]);
  const earlier = ctx.inheritedFromRecipe ? undefined : ctx.inherited?.readiness;
  if (isLegacyTagged(health)) {
    blocked = true;
    diagnostics.push(
      cursor.rejectTree(
        ["healthcheck"],
        "Tagged healthchecks cannot be converted; referenced files are never read during conversion.",
        "Replace the reference with an explicit readiness command.",
      ),
    );
  } else if (service.type === "l337" && health !== undefined) {
    diagnostics.push(
      cursor.dropTree(
        ["healthcheck"],
        "Lando 3 never ran healthchecks for l337 services.",
        "Configure readiness by hand in Lando 4 if this service needs it.",
      ),
    );
  } else if (health === true) {
    diagnostics.push(
      cursor.dropTree(
        ["healthcheck"],
        "healthcheck: true names no command, so Lando 3 checked nothing.",
        "Configure an explicit readiness command in Lando 4 if needed.",
      ),
    );
  } else if (health === false || (typeof health === "string" && DISABLED.test(health)))
    patch.readiness = false;
  else if (typeof health === "string" || Array.isArray(health)) {
    cursor.mapTo(["healthcheck"]);
    // A later layer can change the service user. Pin Lando 3's default on the check itself.
    // A string or argv replaces the whole earlier check, including any timing settings.
    const check = { command: health, user: "root" };
    patch.readiness = hasPlainObjectPrototype(earlier) ? override(check) : check;
  } else if (hasPlainObjectPrototype(health)) {
    for (const key of ["command", "cmd", "user", "retry", "delay"]) cursor.mapTo(["healthcheck", key]);
    if (health.user !== undefined && !Schema.is(ContainerUser)(health.user)) {
      blocked = true;
      diagnostics.push(
        unsupportedServiceKey({
          ctx,
          relative: ["healthcheck", "user"],
          message: "The healthcheck user is not a valid container identity.",
          remediation: "Use a container username, numeric uid, or user:group identity.",
        }),
      );
    }
    const command = health.command ?? health.cmd;
    // Timing-only overlays inherit the whole probe identity, including a host target.
    const inherited = hasPlainObjectPrototype(earlier) ? earlier : undefined;
    const keepUser = health.user === undefined && (command === undefined || inherited?.user !== undefined);
    const check = {
      ...(command === undefined ? {} : { command }),
      ...(keepUser ? {} : { user: health.user ?? "root" }),
      ...(health.retry === undefined ? {} : { retries: health.retry }),
      ...(typeof health.delay === "number" ? { intervalSeconds: health.delay / 1000 } : {}),
    };
    // A legacy command runs inside the service, even above an existing host check.
    patch.readiness = command !== undefined && inherited?.target === "host" ? override(check) : check;
  }
  return { patch, diagnostics, claims: cursor.claims, ...(blocked ? { blocked: true as const } : {}) };
};
