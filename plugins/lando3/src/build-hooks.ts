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
  /** Nothing is mounted at `/app`, so only the service's own container keeps what a hook writes there. */
  readonly inContainer?: boolean;
}

type HookStep = { readonly run: string; readonly user?: string };

// Lando 3 ran build hooks before the service started and run hooks after it,
// each project-mounted; the order is root before user, internal before
// authored. Root build hooks install into the image, user build hooks run in
// the prepare job before the service starts, and run hooks run in the service.
const HOOKS = [
  ["build_as_root_internal", "artifact", true],
  ["build_as_root", "artifact", true],
  ["build_internal", "prepare", false],
  ["build", "prepare", false],
  ["run_as_root_internal", "app", true],
  ["run_as_root", "app", true],
  ["run_internal", "app", false],
  ["run", "app", false],
] as const;

export const lowerBuildHooks = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
  options: BuildHookOptions,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const steps: Record<"artifact" | "prepare" | "app", HookStep[]> = { artifact: [], prepare: [], app: [] };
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
  // A hook Lando 3 added by default has its own note at the recipe.
  const isAuthored = (hook: string) =>
    service[hook] !== undefined && ctx.occurrenceAt([hook])?.keyPath[0] !== "recipe";
  let preStartHooks = false;
  let movedToApp = false;
  for (const [hook, phase, root] of HOOKS) {
    if (hook === "build" && api4Build !== undefined) {
      steps.artifact.push(...lowerCommands(api4Build.image, ["build", "image"], meUser));
    } else {
      const lowered = lowerCommands(service[hook], [hook], root ? "root" : meUser);
      preStartHooks ||= phase !== "app" && lowered.length > 0 && isAuthored(hook);
      steps[phase === "prepare" && options.inContainer === true ? "app" : phase].push(...lowered);
      movedToApp ||=
        phase === "prepare" && options.inContainer === true && lowered.length > 0 && isAuthored(hook);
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

  const hasSteps = steps.artifact.length > 0 || steps.prepare.length > 0 || steps.app.length > 0;
  const authored = ["build", ...HOOKS.map(([hook]) => hook)].find(isAuthored);
  const relative = [authored ?? "build"];
  if (movedToApp) {
    diagnostics.push(
      needsReviewServiceKey({
        ctx,
        relative,
        message:
          "The app isn't mounted in this service, so its build hooks became build.app steps, which keep what they write in the service's container. They run after the service starts, not before it as in Lando 3, and run again when Lando replaces the container. Any build_as_root hooks became build.artifact steps, which run in the image build.",
        remediation:
          "If the service's own command needs what a build hook creates, move that hook to build.artifact.",
      }),
    );
  } else if (preStartHooks) {
    diagnostics.push(
      needsReviewServiceKey({
        ctx,
        relative,
        message:
          "Build hooks were split by phase: build_as_root hooks became build.artifact steps, which run in the image build without the project mounted, and build hooks became build.prepare steps, which run once per build in a job before the service starts and keep only what they write to the project or volumes. Run hooks became build.app steps.",
        remediation:
          "Move a build_as_root hook that reads the project to build.app, and a build hook whose work must stay outside the project or volumes to build.artifact or build.app.",
      }),
    );
  } else if (hasSteps && authored !== undefined) {
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative,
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
            ...(steps.prepare.length > 0 ? { prepare: steps.prepare } : {}),
            ...(steps.app.length > 0 ? { app: steps.app } : {}),
          },
        }
      : {},
    diagnostics,
    claims: cursor.claims,
    ...(blocked ? { blocked: true } : {}),
  };
};
