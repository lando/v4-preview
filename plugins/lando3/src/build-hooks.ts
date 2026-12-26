import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  asStringArray,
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
export const HOOK_KEYS: ReadonlySet<unknown> = new Set(HOOKS.map(([hook]) => hook));

/** A command that names the app's folder, by path or by variable. */
const READS_PROJECT = /(?<![\w./-])\/app(?![\w.-])|\bLANDO_(?:PROJECT_)?MOUNT\b|\bLANDO_WEBROOT\b/;

/** Where the hooks that ran before the service started went, and what that changes. */
const phaseNote = (went: {
  readonly artifact: boolean;
  readonly prepare: boolean;
  /** Whether build hooks run in the service, because the app is not mounted in it. */
  readonly movedToApp: boolean;
  /** The hook that reads the project before the service starts, and the ones after it. */
  readonly moved: readonly string[];
}): { readonly message: string; readonly remediation: string } => {
  const { moved } = went;
  const isMoved = went.movedToApp || moved.length > 0;
  return {
    message: [
      "Build hooks were split by phase.",
      went.artifact
        ? "build_as_root hooks became build.artifact steps, which run in the image build without the project mounted."
        : [],
      moved.length > 0
        ? `These hooks became build.app steps, because the first of them reads the project and the others can use what it makes: ${moved.join(", ")}.`
        : [],
      went.prepare
        ? "build hooks became build.prepare steps, which run once per build in a job before the service starts and keep only what they write to the project or volumes."
        : [],
      went.movedToApp
        ? "The app isn't mounted in this service, so its build hooks became build.app steps, which keep what they write in the service's container."
        : [],
      isMoved
        ? "build.app steps run after the service starts, not before it as in Lando 3, and run again when Lando replaces the container."
        : [],
    ]
      .flat()
      .join(" "),
    remediation: [
      isMoved
        ? "If the service's own command needs what a build.app step makes, build it into the image instead: with build.artifact, or with a Dockerfile when it reads the project."
        : [],
      went.prepare
        ? "Move a build hook whose work must stay outside the project or volumes to build.artifact or build.app."
        : [],
      went.artifact ? "Move a build_as_root hook that reads the project another way to build.app." : [],
    ]
      .flat()
      .join(" "),
  };
};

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
    // Lando 3 skipped a hook with nothing in it.
    if (value === undefined) return [];
    cursor.take(relative);
    if (value === null || value === "") return [];
    const commands: readonly unknown[] = Array.isArray(value) ? value : [value];
    return commands.flatMap((entry: unknown, index): HookStep[] => {
      const command = asStringArray(entry)?.join(" ");
      if (typeof command === "string") {
        cursor.take(Array.isArray(value) ? [...relative, index] : relative);
        if (command === "") return [];
        return [user === undefined ? { run: command } : { run: command, user }];
      }
      blocked = true;
      diagnostics.push(
        unsupportedServiceKey({
          ctx,
          relative: Array.isArray(value) ? [...relative, index] : relative,
          message: isLegacyTagged(entry)
            ? "Build and run hooks must be plain command strings; tagged references are not read."
            : `This step holds ${entry === null ? "nothing" : "something other than text"}, so there is no command to run.`,
          remediation: isLegacyTagged(entry)
            ? "Replace this hook with an explicit command string before translating."
            : "Remove the step, or write its command as text.",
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
  let imageRootSteps = false;
  const moved: string[] = [];
  let isMoving = false;
  for (const [hook, phase, root] of HOOKS) {
    if (hook === "build" && api4Build !== undefined) {
      steps.artifact.push(...lowerCommands(api4Build.image, ["build", "image"], meUser));
    } else {
      const lowered = lowerCommands(service[hook], [hook], root ? "root" : meUser);
      const isNoted = lowered.length > 0 && isAuthored(hook);
      preStartHooks ||= phase !== "app" && isNoted;
      if (phase === "artifact") {
        // The image build has no project, and later steps can use what this one makes.
        const first = isMoving ? 0 : lowered.findIndex(({ run }) => READS_PROJECT.test(run));
        const inImage = first === -1 ? lowered : lowered.slice(0, first);
        const later = lowered.slice(inImage.length);
        isMoving ||= later.length > 0;
        steps.artifact.push(...inImage);
        steps.app.push(...later);
        if (isNoted) {
          imageRootSteps ||= inImage.length > 0;
          moved.push(...later.map(({ run }) => run));
        }
        continue;
      }
      if (phase === "prepare" && isMoving && options.inContainer !== true) {
        steps.app.push(...lowered);
        if (isNoted) moved.push(...lowered.map(({ run }) => run));
        continue;
      }
      steps[phase === "prepare" && options.inContainer === true ? "app" : phase].push(...lowered);
      movedToApp ||= phase === "prepare" && options.inContainer === true && isNoted;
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
  if (preStartHooks) {
    diagnostics.push(
      needsReviewServiceKey({
        ctx,
        relative,
        ...phaseNote({ artifact: imageRootSteps, prepare: steps.prepare.length > 0, movedToApp, moved }),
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
