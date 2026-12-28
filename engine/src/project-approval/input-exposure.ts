import type { PendingApproval } from "@lando/landofile/approval-text";
import { isPathWithin } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { bindSource } from "../planner/authored-mount-entry.ts";
import type { ReadEnvFile } from "../planner/env-files.ts";
import { isComposeBuild } from "../services/compose-build-artifact.ts";
import {
  type DeclaredExposure,
  type ExposureInput,
  type PlannedEnvFile,
  declaredAt,
  outsidePath,
  unfollowable,
  verifyLeadsTo,
} from "./exposure-facts.ts";
import { buildContextDetail, envFileDetail } from "./exposure-text.ts";
import { physicalBind, readHostFile } from "./host-files.ts";
import { reportApprovals } from "./masking.ts";
import type { OutsideApproval } from "./outside-files.ts";

/**
 * Where planning really read each env file from. Its values are in the plan before anyone is asked, and a
 * container that can write the project could point the path elsewhere by now, so the place only counts
 * when the same text is still there.
 */
export const locateEnvFiles = (files: readonly ReadEnvFile[]): Effect.Effect<readonly PlannedEnvFile[]> =>
  Effect.forEach(files, ({ path, source, hash }) =>
    Effect.tryPromise(async () => {
      const read = await readHostFile(source, { pipes: true });
      // As planning decodes it, which is not only UTF-8.
      return read.kind === "content" && sha256Hex(await new Blob([read.content]).text()) === hash
        ? read.location
        : undefined;
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.map((location) => ({ path, source, location })),
    ),
  );

interface NamedInput {
  readonly kind: "env-file" | "build-context";
  readonly path: ValidationIssuePath;
  readonly scope: string;
  readonly source: string;
  /** Set when a plan already holds what was read from there. */
  readonly planned?: PlannedEnvFile;
  readonly describe: (
    text: Parameters<PendingApproval["describe"]>[0],
    outside?: OutsideApproval,
  ) => ReturnType<PendingApproval["describe"]>;
}

const envFile = (path: ValidationIssuePath, source: string, planned?: PlannedEnvFile): NamedInput => ({
  kind: "env-file",
  path,
  // Without its place in the list, so that adding another file asks about that one alone.
  scope: `env-file:${JSON.stringify(path.slice(0, -1))}`,
  source,
  ...(planned === undefined ? {} : { planned }),
  describe: (text, outside) =>
    envFileDetail(text, path[0] === "services" ? String(path[1]) : undefined, source, outside),
});

const namedInputs = (input: ExposureInput): readonly NamedInput[] => {
  const { services = {}, serviceDefaults } = input.landofile.document;
  const appRoot = input.plan?.root ?? input.landofile.context.appRoot;
  const inPlan = (service: string) => input.plan === undefined || Object.hasOwn(input.plan.services, service);
  const authored = (path: ValidationIssuePath, files: readonly string[] = []) =>
    files.map((file, index) => envFile([...path, index], bindSource(file, appRoot)));
  return [
    ...(input.envFiles === undefined
      ? [
          ...authored(["serviceDefaults", "env_file"], serviceDefaults?.env_file),
          ...Object.entries(services).flatMap(([name, { env_file }]) =>
            inPlan(name) ? authored(["services", name, "env_file"], env_file) : [],
          ),
        ]
      : input.envFiles.map((file) => envFile(file.path, file.source, file))),
    ...Object.entries(services).flatMap(([name, { build }]): readonly NamedInput[] => {
      if (build === undefined || !isComposeBuild(build) || !inPlan(name)) return [];
      const source = bindSource(build.context, appRoot);
      return [
        {
          kind: "build-context",
          path: ["services", name, "build", "context"],
          scope: `build-context:${name}`,
          source,
          describe: (text, outside) => buildContextDetail(text, name, source, outside),
        },
      ];
    }),
  ];
};

const inputExposure = Effect.fnUntraced(function* (
  input: ExposureInput,
  roots: readonly string[],
  file: string,
  { kind, path, scope, source, planned, describe }: NamedInput,
): Effect.fn.Return<readonly DeclaredExposure[], HostApprovalRequiredError> {
  const [root = ""] = roots;
  const report = yield* reportApprovals;
  const declared = declaredAt(input, file, path);
  const item: PendingApproval = { kind, file: declared.file, path: declared.path, describe };
  const unfilled = input.unfilled ?? input.landofile.pendingSites.map((site) => site.path);
  // Planning fills in the rest of an expression, so until then nobody can say what the path is.
  if (
    input.envFiles === undefined &&
    unfilled.some((site) => site.every((part, index) => part === path[index]))
  )
    return [{ ...item, ...declared, scope, content: undefined, unresolved: true }];
  const physical = Effect.tryPromise({
    try: () => physicalBind(source),
    catch: () => unfollowable(root, report([item])),
  });
  const location = planned === undefined ? yield* physical : planned.location;
  if (location === undefined)
    return yield* new HostApprovalRequiredError({
      appRoot: root,
      items: report([item]),
      message: "The file in the listed setting changed while Lando read it.",
      remediation: "Run the command again.",
    });
  if (roots.some((candidate) => isPathWithin(candidate, location))) return [];
  const outside = outsidePath(root, source, location);
  return [
    {
      ...item,
      ...declared,
      describe: (text) => describe(text, outside),
      outside: [outside],
      scope,
      content: [location],
      ...(planned === undefined
        ? { verifyUnchanged: verifyLeadsTo(physical, location, root, () => report([item])) }
        : {}),
    },
  ];
});

/**
 * The env files and image build folders outside every project root, each on its own. A plan that a
 * provider recorded has none: it holds the values and the image already, so nothing is read from there
 * again.
 */
export const inputExposures = (input: ExposureInput, roots: readonly string[], file: string) =>
  namedInputs(input).map((named) => inputExposure(input, roots, file, named));

export const collectInputExposures = (input: ExposureInput, roots: readonly string[], file: string) =>
  Effect.map(Effect.all(inputExposures(input, roots, file)), (found) => found.flat());
