import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import { mapFailures } from "@lando/sdk/command-result";
import {
  HostApprovalRequiredError,
  LandofileIncludeError,
  LandofileLockMismatchError,
  causeMessage,
} from "@lando/sdk/errors";
import type { IncludeEntry, ParsedPendingSite } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { environmentApproval, gitCredentialsApproval, writeApproval } from "./approval-text.ts";
import { mountedEntry } from "./candidate-root.ts";
import { expressionEnvironmentNames, projectEnvironmentReads } from "./environment-dependencies.ts";
import type { FragmentResult, ResolveContext } from "./include-context.ts";
import { parseFragment } from "./include-fragment.ts";
import { hasIncludeCycle } from "./include-graph.ts";
import { attributeIncludeError, includeError } from "./include-guard.ts";
import { fetchLocal, fetchProjectLocal, fetchUser, userIncludeTarget } from "./include-local.ts";
import { stageFragmentLock } from "./include-lockfile.ts";
import { fetchGit, fetchNpm } from "./include-remote.ts";
import { fetchRemoteRelative } from "./include-remote-relative.ts";
import { classify, normalizeInclude } from "./include-source.ts";
import { AuthorizeProjectEnvironment, AuthorizeProjectGitHostAccess } from "./ports.ts";
import type { AuthoredOrigin } from "./provenance.ts";
import { pathHasPrefix } from "./validation-path.ts";

export const acquireIncludeRequest = Effect.fnUntraced(
  function* (
    request: { readonly entry: IncludeEntry; readonly origin: AuthoredOrigin; readonly source: string },
    ctx: ResolveContext,
  ) {
    const entry = normalizeInclude(request.entry);
    const kind = classify(entry.source);
    if (ctx.projectFiles !== undefined && kind !== "local") {
      if (ctx.onSkipNonLocalInclude !== undefined) {
        ctx.onSkipNonLocalInclude();
        return;
      }
      return yield* includeError({
        message: "Template project context only reads includes within the destination.",
        source: entry.source,
        kind: "outside-root",
      });
    }
    if (ctx.lockAvailable === false && (kind === "git" || kind === "npm")) return;
    const environment = ctx.loadScope?.environmentRecorder;
    const approvalContext = yield* Effect.context<never>();
    let remoteContext = ctx;
    if (environment !== undefined && !request.origin.file.endsWith(".ts")) {
      const atEntry = (source: ParsedPendingSite["source"]): source is AuthoredOrigin =>
        "file" in source &&
        source.file === request.origin.file &&
        source.layer === request.origin.layer &&
        pathHasPrefix(source.path, request.origin.path);
      const selectors = environment.sites.flatMap(({ source, template }) =>
        atEntry(source) ? expressionEnvironmentNames(template).map((name) => ({ name, source })) : [],
      );
      const reads = projectEnvironmentReads(ctx.loadScope?.env ?? {}, [
        ...environment.loadReads.filter(
          ({ source }) =>
            (source.file === request.origin.file && source.path[0] === "template") || atEntry(source),
        ),
        ...selectors,
      ]);
      environment.loadReads.push(...selectors);
      const [first, ...rest] = reads;
      const remote = kind === "git" || kind === "npm" || (kind === "local" && ctx.remoteOrigin !== undefined);
      if (first !== undefined && ctx.networkPolicy === "online" && remote) {
        const authorize = yield* AuthorizeProjectEnvironment;
        const approval =
          authorize === undefined
            ? Effect.fail(
                new HostApprovalRequiredError({
                  appRoot: ctx.appRoot,
                  items: [
                    writeApproval(environmentApproval(first)),
                    ...rest.map((read) => writeApproval(environmentApproval(read))),
                  ],
                  message: "Lando cannot verify project approval for the variables this include reads.",
                  remediation: "Use a runtime with project host approval configured.",
                }),
              )
            : authorize({ appRoot: ctx.appRoot, reads });
        remoteContext = {
          ...ctx,
          beforeRemoteAcquire: (signal) =>
            Effect.runPromise(approval.pipe(Effect.provide(approvalContext)), { signal }),
        };
      }
    }
    const authorize = kind === "git" ? yield* AuthorizeProjectGitHostAccess : undefined;
    const acquisitionFailure = (cause: unknown) =>
      cause instanceof LandofileIncludeError ||
      cause instanceof LandofileLockMismatchError ||
      cause instanceof HostApprovalRequiredError
        ? cause
        : includeError({ message: causeMessage(cause), source: entry.source, kind: "fetch-failed" });
    // Join the aborted acquisition so its staging cleanup finishes before the walk's lease closes.
    const acquire = tryPromiseSettled({
      try: async (signal): Promise<FragmentResult | undefined> => {
        if (kind === "user" && mountedEntry(ctx.appRoot) !== undefined) {
          // An invalid declaration is the error it is for any app; only a valid one is refused.
          const target = userIncludeTarget(entry.source);
          ctx.recorder?.refusedReads.add(target);
          throw includeError({
            message: `Candidate lint does not read user include ${entry.source}: it is outside the candidate.`,
            source: entry.source,
            kind: "outside-root",
            remediation: "Lint the app after init, where your user includes directory is read.",
          });
        }
        if (ctx.userOwned && (kind === "git" || kind === "npm"))
          throw includeError({
            message: `User Landofile profile ${request.source} must not declare remote include ${entry.source}.`,
            source: entry.source,
            kind: "source-unresolved",
            remediation: "Use relative or user: YAML includes inside the user includes directory.",
          });
        switch (kind) {
          case "local":
            return ctx.remoteOrigin === undefined
              ? fetchLocal(entry, ctx)
              : fetchRemoteRelative(entry, remoteContext, signal);
          case "user":
            return fetchUser(entry, ctx);
          case "git":
            return fetchGit(entry, remoteContext, signal, (credentials) =>
              Effect.runPromise(
                authorize === undefined
                  ? Effect.fail(
                      new HostApprovalRequiredError({
                        appRoot: ctx.appRoot,
                        items: [writeApproval(gitCredentialsApproval(request.origin, credentials))],
                        message: "Lando cannot verify project approval for Git credentials.",
                        remediation: "Use a runtime with project host approval configured.",
                      }),
                    )
                  : authorize({ ...credentials, appRoot: ctx.appRoot, origin: request.origin }).pipe(
                      Effect.provide(approvalContext),
                    ),
                { signal },
              ),
            );
          case "npm":
            return fetchNpm(entry, remoteContext, signal);
          default: {
            const exhaustive: never = kind;
            return exhaustive;
          }
        }
      },
      catch: acquisitionFailure,
    });
    const projectFiles = ctx.projectFiles;
    const fragment = yield* projectFiles === undefined
      ? acquire
      : fetchProjectLocal(entry.source, ctx, projectFiles).pipe(mapFailures(acquisitionFailure));
    if (fragment === undefined) return;
    yield* stageFragmentLock(fragment, ctx);
    if (hasIncludeCycle(ctx.ancestors ?? [], fragment.sourceId))
      return yield* Effect.fail(
        includeError({
          message: `Landofile include cycle detected at ${entry.source}.`,
          source: entry.source,
          kind: "cycle",
        }),
      );
    const parsed = yield* parseFragment(
      {
        ...fragment,
        kind: typeof request.entry === "string" ? "landofile" : (request.entry.kind ?? "landofile"),
      },
      ctx,
      request.origin.layer,
    );
    return { fragment, parsed };
  },
  (effect, request) => effect.pipe(mapFailures((error) => attributeIncludeError(error, request.origin))),
  (effect, request, ctx) =>
    ctx.observeInclude === undefined
      ? effect
      : effect.pipe(
          Effect.onExit(
            (exit) =>
              ctx.observeInclude?.(request, Exit.isSuccess(exit) ? exit.value : undefined, ctx) ??
              Effect.void,
          ),
        ),
);
