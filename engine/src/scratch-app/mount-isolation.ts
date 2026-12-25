import { lstat, realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { ScratchAppError, SecretNotFoundError } from "@lando/sdk/errors";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import {
  AbsolutePath,
  type AppPlan,
  type AppPlanBase,
  type BindMountPlan,
  type MountPlan,
  type PortablePath,
  type SecretFileSource,
  type ServicePlan,
  orderMounts,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { physicalBind } from "../project-approval/exposure-facts.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

const rootPathApi = (root: string) =>
  /^[a-z]:[\\/]/iu.test(root) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/u.test(root) ? win32 : posix;

const contains = (root: string, source: string): boolean => {
  const path = rootPathApi(root);
  const relative = path.relative(root, source);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export const addScratchCwdMount = <P extends AppPlanBase>(
  plan: P,
  containerTarget: PortablePath,
  hostCwd: string,
): P | undefined => {
  const service = plan.primaryService === undefined ? undefined : plan.services[plan.primaryService];
  if (service === undefined) return undefined;
  const replaced = service.mounts.find((mount) => mount.target === containerTarget);
  const mountKey = replaced?.type === "bind" ? replaced.mountKey : undefined;
  return {
    ...plan,
    fileSync:
      mountKey === undefined
        ? plan.fileSync
        : plan.fileSync.filter(
            ({ session }) => !(session.service === service.name && session.mountKey === mountKey),
          ),
    services: {
      ...plan.services,
      [service.name]: {
        ...service,
        mounts: orderMounts([
          ...service.mounts.filter((mount) => mount.target !== containerTarget),
          {
            type: "bind",
            origin: "authored",
            source: hostCwd,
            target: containerTarget,
            readOnly: false,
            createHostPath: false,
            realization: "passthrough",
            ...(replaced?.type === "bind" && replaced.role === "app" ? { role: "app" as const } : {}),
          },
        ]),
      },
    },
  };
};

const workspacePlanDenied = () =>
  new ScratchAppError({
    operation: "acquire",
    message:
      "The config workspace must be the only writable external bind, at the primary working directory.",
    remediation:
      "Select a primary service with an unoccupied working directory and use read-only external overlays.",
  });

const containerPath = (path: string) => posix.normalize(path).replace(/\/$/u, "") || "/";

export const placeScratchConfigWorkspace = (plan: AppPlan, workspace: string) => {
  if (contains(plan.root, workspace) || contains(workspace, plan.root))
    return Effect.fail(workspacePlanDenied());
  const managedRoot = plan.root;
  const primary = plan.primaryService === undefined ? undefined : plan.services[plan.primaryService];
  const managedAppBind = primary?.mounts.find(
    (mount): mount is BindMountPlan =>
      mount.type === "bind" &&
      mount.role === "app" &&
      mount.origin === "service" &&
      mount.relativeTo === "app" &&
      mount.source === plan.root &&
      !mount.readOnly,
  );
  const target = primary?.workingDirectory;
  if (
    primary === undefined ||
    target === undefined ||
    !posix.isAbsolute(target) ||
    containerPath(target) === "/" ||
    containerPath(target) !== target
  )
    return Effect.fail(workspacePlanDenied());

  const occupiesTarget = (mount: MountPlan) => containerPath(mount.target) === target;
  if (primary.mounts.some((mount) => occupiesTarget(mount) && mount !== managedAppBind))
    return Effect.fail(workspacePlanDenied());

  // Do not give this external bind the app role: host preparation must not write into it.
  const bind: BindMountPlan = {
    type: "bind",
    origin: "authored",
    source: workspace,
    target,
    readOnly: false,
    createHostPath: false,
    realization: "passthrough",
  };
  const replaces = managedAppBind !== undefined && occupiesTarget(managedAppBind);
  const name = primary.name;
  return Effect.succeed({
    plan: {
      ...plan,
      fileSync: !replaces
        ? plan.fileSync
        : plan.fileSync.filter(
            ({ session }) => session.service !== name || session.mountKey !== managedAppBind.mountKey,
          ),
      services: Object.fromEntries(
        Object.entries(plan.services).map(([key, service]) => {
          const mounts = service.mounts.map((mount) =>
            mount.type === "bind" && mount.relativeTo !== "app" && mount.readOnly
              ? { ...mount, createHostPath: false }
              : mount,
          );
          return [
            key,
            {
              ...service,
              mounts:
                key === name
                  ? orderMounts([...mounts.filter((mount) => !occupiesTarget(mount)), bind])
                  : mounts,
            },
          ];
        }),
      ),
    },
    admit: Effect.fnUntraced(function* (candidate: AppPlanBase) {
      const service = candidate.services[name];
      if (
        candidate.primaryService !== name ||
        service === undefined ||
        service.name !== name ||
        service.workingDirectory !== target
      )
        return yield* workspacePlanDenied();
      let count = 0;
      for (const [key, current] of Object.entries(candidate.services)) {
        for (const mount of current.mounts) {
          if (key === name && occupiesTarget(mount)) {
            if (
              mount.type !== "bind" ||
              mount.target !== target ||
              mount.source !== workspace ||
              mount.readOnly !== false ||
              mount.createHostPath !== false ||
              mount.realization !== "passthrough" ||
              mount.origin !== "authored" ||
              mount.relativeTo !== undefined ||
              mount.mountKey !== undefined ||
              mount.role !== undefined
            )
              return yield* workspacePlanDenied();
            count++;
          } else if (mount.type === "bind") {
            if (
              mount.relativeTo !== "app" &&
              (!mount.readOnly || mount.createHostPath !== false || mount.realization !== "passthrough")
            )
              return yield* workspacePlanDenied();
            // Host preparation treats a passthrough app bind as writable, independent of readOnly.
            if (
              mount.role === "app" &&
              mount.realization === "passthrough" &&
              (mount.readOnly || mount.relativeTo !== "app" || !contains(managedRoot, mount.source))
            )
              return yield* workspacePlanDenied();
          }
        }
      }
      if (count !== 1) return yield* workspacePlanDenied();
    }),
  });
};

export const rebindScratchAppMounts = <P extends AppPlanBase>(
  plan: P,
  hostCwd: string,
  projectRoot: string = String(plan.root),
): P => {
  const path = rootPathApi(projectRoot);
  const removedSessions = new Set<string>();
  const rebaseSecret = <S extends { readonly source: SecretFileSource }>(secret: S): S =>
    secret.source.kind !== "file" || secret.source.relativeTo !== "app"
      ? secret
      : {
          ...secret,
          source: {
            ...secret.source,
            path: AbsolutePath.make(path.resolve(hostCwd, path.relative(projectRoot, secret.source.path))),
          },
        };
  const services = Object.fromEntries(
    Object.values(plan.services).map((service) => {
      const mounts = service.mounts.map((mount) => {
        if (mount.type !== "bind" || mount.relativeTo !== "app") return mount;
        const { mountKey, ...bind } = mount;
        if (mountKey !== undefined) removedSessions.add(`${service.name}/${mountKey}`);
        return {
          ...bind,
          source: path.resolve(hostCwd, path.relative(projectRoot, mount.source)),
          realization: "passthrough" as const,
        };
      });
      const secretFiles = service.secretFiles?.map(rebaseSecret);
      const buildSecrets = service.buildSecrets?.map(rebaseSecret);
      return [
        service.name,
        {
          ...service,
          mounts,
          ...(secretFiles === undefined ? {} : { secretFiles }),
          ...(buildSecrets === undefined ? {} : { buildSecrets }),
        },
      ];
    }),
  );
  return {
    ...plan,
    services,
    fileSync: plan.fileSync.filter(
      ({ session }) => !removedSessions.has(`${session.service}/${session.mountKey}`),
    ),
  };
};

const sourceContained = async (root: string, source: string): Promise<boolean> => {
  if (!contains(root, source)) return false;
  const path = rootPathApi(root);
  const canonicalRoot = await realpath(root);
  let ancestor = source;
  while (true) {
    try {
      await lstat(ancestor);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
      continue;
    }
    try {
      return contains(canonicalRoot, await realpath(ancestor));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }
};

const configMountDenied = () =>
  new ScratchAppError({
    operation: "acquire",
    message: "A config-backed scratch mount is outside its permitted root.",
    remediation: "Use a path inside the managed workspace or explicitly authorize the absolute mount root.",
  });

export const assertScratchConfigBindSource = Effect.fnUntraced(function* (
  source: string,
  roots: readonly string[],
) {
  for (const root of roots) {
    const path = rootPathApi(root);
    if (!path.isAbsolute(root) || !path.isAbsolute(source)) continue;
    if (yield* Effect.tryPromise({ try: () => sourceContained(root, source), catch: configMountDenied }))
      return;
  }
  return yield* configMountDenied();
});

export const assertScratchConfigMounts = Effect.fnUntraced(function* (
  managedRoot: string,
  policy: Pick<ExecutionPolicy, "allowAbsoluteMounts" | "mountRoots">,
  services: readonly Pick<ServicePlan, "mounts" | "secretFiles" | "buildSecrets">[],
) {
  for (const { mounts, secretFiles, buildSecrets } of services) {
    const sources = [
      ...mounts.flatMap((mount) =>
        mount.type === "bind" ? [[mount.relativeTo, mount.source] as const] : [],
      ),
      ...[...(secretFiles ?? []), ...(buildSecrets ?? [])].flatMap(({ source }) =>
        source.kind === "file" ? [[source.relativeTo, source.path] as const] : [],
      ),
    ];
    for (const [relativeTo, source] of sources) {
      const roots =
        relativeTo === "app" ? [managedRoot] : policy.allowAbsoluteMounts ? policy.mountRoots : [];
      yield* assertScratchConfigBindSource(source, roots);
    }
  }
});

/**
 * Refuse a full fork whose copy reads a relative secret `file` from outside the copy, unless the source
 * app reads the same file. The path would otherwise reach whatever is beside the managed copy.
 */
export const assertForkSecretFiles = Effect.fnUntraced(function* (plan: AppPlanBase, sourceRoot: string) {
  const root = String(plan.root);
  const physical = (path: string) =>
    Effect.tryPromise(() => physicalBind(path)).pipe(Effect.orElseSucceed(() => undefined));
  for (const { secretFiles = [], buildSecrets = [] } of Object.values(plan.services)) {
    for (const { name, source } of [...secretFiles, ...buildSecrets]) {
      if (source.kind !== "file" || source.relativeTo !== "app") continue;
      const path = rootPathApi(root);
      const authored = path.relative(root, source.path);
      const reached = yield* physical(source.path);
      if (reached !== undefined && contains(root, reached)) continue;
      const original = path.resolve(sourceRoot, authored);
      if (reached !== undefined && reached === (yield* physical(original))) continue;
      return yield* new SecretNotFoundError({
        secret: name,
        message: `The fork can't read secret ${name}: ${authored} leads outside its copy of the app.`,
        remediation: `Set secrets.${name}.file to the absolute path ${original}, or move the file into the app.`,
      });
    }
  }
});

export const isolateScratchMounts = Effect.fn("ScratchAppService.isolateMounts")(function* <
  P extends AppPlanBase,
>(plan: P, suppressRelative: boolean, projectRoot: string = String(plan.root)) {
  const removedSessions = new Set<string>();
  const services = { ...plan.services };
  for (const service of Object.values(plan.services)) {
    const removedTargets: string[] = [];
    for (const mount of service.mounts) {
      if (mount.type !== "bind" || (suppressRelative && mount.origin === "derived")) continue;
      const relative = mount.relativeTo === "app";
      if (!(relative || (suppressRelative && mount.role === "app"))) continue;
      const keep =
        !suppressRelative &&
        (yield* Effect.tryPromise({
          try: () => sourceContained(projectRoot, mount.source),
          catch: (cause) =>
            new ScratchAppError({
              operation: "acquire",
              message: `Unable to check scratch mount ${service.name}:${mount.target}.`,
              cause,
              remediation: "Check access to the scratch root and mount source, then retry.",
            }),
        }));
      if (keep) continue;
      removedTargets.push(mount.target);
      if (!suppressRelative)
        yield* publishCommandWarnings([
          {
            code: "LANDO_SCRATCH_MOUNT_DROPPED",
            message: `Scratch isolation dropped mount ${service.name}:${mount.target} because its source escapes the scratch root.`,
            remediation: "Use a mount source inside the scratch root if the service needs this mount.",
            context: { service: String(service.name), target: mount.target },
          },
        ]);
    }
    const mounts = service.mounts.filter((mount) => {
      const owner =
        suppressRelative && mount.origin === "derived"
          ? service.mounts.reduce<string | undefined>(
              (deepest, candidate) =>
                candidate.type === "bind" &&
                candidate.origin !== "derived" &&
                candidate.target !== mount.target &&
                mount.target.startsWith(`${candidate.target.replace(/\/$/u, "")}/`) &&
                (deepest === undefined || candidate.target.length > deepest.length)
                  ? candidate.target
                  : deepest,
              undefined,
            )
          : undefined;
      const removed =
        removedTargets.includes(mount.target) || (owner !== undefined && removedTargets.includes(owner));
      if (removed && mount.type === "bind" && mount.mountKey !== undefined)
        removedSessions.add(`${service.name}/${mount.mountKey}`);
      return !removed;
    });
    services[service.name] = { ...service, mounts };
  }
  return {
    ...plan,
    services,
    fileSync: plan.fileSync.filter(
      ({ session }) => !removedSessions.has(`${session.service}/${session.mountKey}`),
    ),
  };
});
