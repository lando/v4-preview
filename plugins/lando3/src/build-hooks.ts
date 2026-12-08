import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  emptyPatch,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import {
  droppedServiceKey,
  needsReviewServiceKey,
  rewrittenServiceKey,
  unsupportedServiceKey,
} from "./service-diagnostics.ts";

export interface BuildHookOptions {
  readonly meUser?: string;
}

type HookStep = { readonly run: string; readonly user?: string };

// Lando 3 ran every build hook before the service started and every run hook
// after it, each project-mounted; the order is root before user, internal
// before authored.
const HOOKS = [
  ["build_as_root_internal", true],
  ["build_as_root", true],
  ["build_internal", false],
  ["build", false],
  ["run_as_root_internal", true],
  ["run_as_root", true],
  ["run_internal", false],
  ["run", false],
] as const;

export const lowerBuildHooks = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
  options: BuildHookOptions,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const steps: { readonly artifact: HookStep[]; readonly app: HookStep[] } = { artifact: [], app: [] };
  const meUser = options.meUser === "" ? undefined : options.meUser;
  let blocked = false;

  const lowerCommands = (value: unknown, relative: Lando3Path, user: string | undefined): HookStep[] => {
    if (value === undefined) return [];
    cursor.take(relative);
    const commands: readonly unknown[] = Array.isArray(value) ? value : [value];
    return commands.flatMap((command, index): HookStep[] => {
      if (typeof command === "string") {
        cursor.take(Array.isArray(value) ? [...relative, index] : relative);
        return [user === undefined ? { run: command } : { run: command, user }];
      }
      blocked = true;
      diagnostics.push(
        unsupportedServiceKey({
          ctx,
          relative: Array.isArray(value) ? [...relative, index] : relative,
          message: "Build and run hooks must be plain command strings; tagged references are not read.",
          remediation: "Replace this hook with an explicit command string before translating.",
        }),
      );
      return [];
    });
  };

  const build = service.build;
  const api4Build = hasPlainObjectPrototype(build) && !("tag" in build) ? build : undefined;
  let preStartSteps = false;
  for (const [hook, root] of HOOKS) {
    if (hook === "build" && api4Build !== undefined) {
      steps.artifact.push(...lowerCommands(api4Build.image, ["build", "image"], meUser));
    } else {
      const lowered = lowerCommands(service[hook], [hook], root ? "root" : meUser);
      preStartSteps ||= hook.startsWith("build") && lowered.length > 0;
      steps.app.push(...lowered);
    }
  }
  if (api4Build !== undefined) {
    cursor.take(["build"]);
    steps.app.push(...lowerCommands(api4Build.app, ["build", "app"], meUser));
    if (Object.hasOwn(api4Build, "dockerfile")) {
      diagnostics.push(
        droppedServiceKey({
          ctx,
          relative: ["build", "dockerfile"],
          message: "The API-4 build.dockerfile hook setting is not carried into Lando build steps.",
          remediation:
            "Review the Dockerfile intent and configure a separate Compose-family build if needed.",
        }),
      );
    }
  }

  const hasSteps = steps.artifact.length > 0 || steps.app.length > 0;
  if (preStartSteps) {
    diagnostics.push(
      needsReviewServiceKey({
        ctx,
        relative: ["build"],
        message:
          "Build and run hooks became ordered build.app steps that run with the project mounted: root before user, internal before authored commands. Lando 3 ran build and build_as_root hooks before the service started; build.app steps run after its command starts.",
        remediation:
          "Check that the service keeps running without the work of its build hooks, or move that work into its command.",
      }),
    );
  } else if (hasSteps) {
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative: ["build"],
        message:
          "Build and run phases collapsed into ordered artifact and app steps: root before user, internal before authored commands.",
        remediation: "Review the ordered steps and their users before building the app.",
      }),
    );
  }
  if (!hasSteps && diagnostics.length === 0) return emptyPatch;
  return {
    patch: hasSteps
      ? {
          build: {
            ...(steps.artifact.length > 0 ? { artifact: steps.artifact } : {}),
            ...(steps.app.length > 0 ? { app: steps.app } : {}),
          },
        }
      : {},
    diagnostics,
    claims: cursor.claims,
    ...(blocked ? { blocked: true } : {}),
  };
};
