import type { PendingApproval } from "@lando/landofile/approval-text";
import { isPathWithin } from "@lando/paths";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { bindSource } from "../planner/authored-mount-entry.ts";
import { isComposeBuild } from "../services/compose-build-artifact.ts";
import {
  type DeclaredExposure,
  type ExposureInput,
  declaredAt,
  outsidePath,
  unfollowable,
  verifyLeadsTo,
} from "./exposure-facts.ts";
import { buildContextDetail, envFileDetail } from "./exposure-text.ts";
import { physicalBind } from "./host-files.ts";
import { reportApprovals } from "./masking.ts";
import type { OutsideApproval } from "./outside-files.ts";

interface NamedInput {
  readonly kind: "env-file" | "build-context";
  readonly path: ValidationIssuePath;
  readonly scope: string;
  readonly source: string;
  /** Where the values that a plan already holds were read from. */
  readonly readFrom?: string;
  readonly describe: (
    text: Parameters<PendingApproval["describe"]>[0],
    outside?: OutsideApproval,
  ) => ReturnType<PendingApproval["describe"]>;
}

const envFile = (path: ValidationIssuePath, source: string, readFrom?: string): NamedInput => ({
  kind: "env-file",
  path,
  // Without its place in the list, so that adding another file asks about that one alone.
  scope: `env-file:${JSON.stringify(path.slice(0, -1))}`,
  source,
  ...(readFrom === undefined ? {} : { readFrom }),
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
      : input.envFiles.map(({ path, source, content }) => envFile(path, source, content.location))),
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
  { kind, path, scope, source, readFrom, describe }: NamedInput,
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
    return [{ ...item, ...declared, scope, parts: [{ content: undefined }], unresolved: true }];
  const physical = Effect.tryPromise({
    try: () => physicalBind(source),
    catch: () => unfollowable(root, report([item])),
  });
  const location = readFrom ?? (yield* physical);
  if (roots.some((candidate) => isPathWithin(candidate, location))) return [];
  const outside = outsidePath(root, source, location);
  return [
    {
      ...item,
      ...declared,
      describe: (text) => describe(text, outside),
      outside: [outside],
      scope,
      parts: [{ content: location }],
      ...(readFrom === undefined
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
