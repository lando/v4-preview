import {
  GPG_AGENT_OVERLAY_LABEL,
  HOST_PROXY_CONTRACT_LABEL,
  SSH_AGENT_OVERLAY_LABEL,
  containerIntegrationLabels,
  hostProxyContractDigest,
} from "@lando/container-runtime/labels";
import {
  AGENT_SOCKET_CONTAINER_DIR,
  type AppPlan,
  type ObservedMount,
  type ServiceInfoMount,
  type ServicePlan,
  fileSyncVolumeName,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { stripGpgAgentOverlay } from "../subsystems/gpg-agent/overlay.ts";
import {
  HOST_PROXY_MOUNT_TARGETS,
  stripHostProxyRunLando,
} from "../subsystems/host-proxy/transport-feature.ts";
import { stripSshAgentOverlay } from "../subsystems/ssh-agent/overlay.ts";

type PlannedMount = {
  readonly fact: ObservedMount;
  readonly realized: ObservedMount;
  readonly lifetime: ServiceInfoMount["lifetime"];
  readonly provenance: ServiceInfoMount["provenance"];
};

const windowsSource = (source: string): boolean => /^[a-z]:[\\/]/iu.test(source) || source.startsWith("\\\\");

const sameSource = (left: string, right: string): boolean =>
  left === right ||
  (windowsSource(left) &&
    windowsSource(right) &&
    left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase());

const lifetime = (type: ObservedMount["type"]): ServiceInfoMount["lifetime"] => {
  switch (type) {
    case "bind":
      return "retained";
    case "tmpfs":
      return "container";
    case "volume":
    case "unknown":
      return "unknown";
  }
};

// A private copy (a file-mode bind or an inline file) is bound from a
// content-addressed path, so neither its logical source nor its content appears.
const plannedMount = (
  plan: AppPlan,
  service: ServicePlan,
  mount: ServicePlan["mounts"][number],
): Omit<PlannedMount, "provenance"> => {
  switch (mount.type) {
    case "bind": {
      const fact: ObservedMount = {
        type: "bind",
        target: mount.target,
        readOnly: mount.readOnly,
        source: mount.source,
      };
      const realized: ObservedMount =
        mount.realization === "accelerated" && mount.mountKey !== undefined
          ? {
              ...fact,
              type: "volume",
              source: fileSyncVolumeName(plan.name, String(service.name), mount.mountKey),
            }
          : mount.fileMode !== undefined
            ? { type: "bind", target: mount.target, readOnly: mount.readOnly }
            : fact;
      return { fact, realized, lifetime: "retained" };
    }
    case "volume": {
      const fact: ObservedMount = {
        type: "volume",
        target: mount.target,
        readOnly: mount.readOnly,
        source: mount.store,
      };
      return { fact, realized: fact, lifetime: "retained" };
    }
    case "tmpfs": {
      const fact: ObservedMount = { type: "tmpfs", target: mount.target, readOnly: mount.readOnly };
      return { fact, realized: fact, lifetime: "container" };
    }
    case "inline": {
      const fact: ObservedMount = { type: "bind", target: mount.target, readOnly: mount.readOnly };
      return { fact, realized: fact, lifetime: "retained" };
    }
    default:
      return mount satisfies never;
  }
};

export const projectServiceMounts = (
  plan: AppPlan,
  service: ServicePlan,
  runtime?: Pick<ServiceRuntimeInfo, "mounts" | "labels">,
): readonly ServiceInfoMount[] | undefined => {
  const observation = runtime?.mounts;
  const hostProxyActive =
    hostProxyContractDigest(service.extensions) !== undefined ||
    runtime?.labels?.[HOST_PROXY_CONTRACT_LABEL] !== undefined;
  const integrationLabels = containerIntegrationLabels(service.environment);
  const sshAgentActive =
    integrationLabels[SSH_AGENT_OVERLAY_LABEL] === "true" ||
    runtime?.labels?.[SSH_AGENT_OVERLAY_LABEL] === "true";
  const gpgAgentActive =
    integrationLabels[GPG_AGENT_OVERLAY_LABEL] === "true" ||
    runtime?.labels?.[GPG_AGENT_OVERLAY_LABEL] === "true";
  const planned: PlannedMount[] = [];
  const servicePlan = { ...plan, services: { [service.name]: service } };
  const hostProxyClean = hostProxyActive ? stripHostProxyRunLando(servicePlan) : servicePlan;
  const gpgClean = gpgAgentActive ? stripGpgAgentOverlay(hostProxyClean) : hostProxyClean;
  const cleanPlan = sshAgentActive ? stripSshAgentOverlay(gpgClean) : gpgClean;
  const userMounts = cleanPlan.services[service.name]?.mounts ?? [];
  const internalTargets = new Set(
    service.mounts.filter((mount) => !userMounts.includes(mount)).map((mount) => String(mount.target)),
  );
  if (sshAgentActive) {
    internalTargets.add(AGENT_SOCKET_CONTAINER_DIR.ssh);
    internalTargets.add("/etc/ssh/ssh_known_hosts");
  }
  if (gpgAgentActive) {
    internalTargets.add(AGENT_SOCKET_CONTAINER_DIR.gpg);
    internalTargets.add("/run/lando/gpg-agent-keys");
  }
  if (hostProxyActive) {
    for (const target of HOST_PROXY_MOUNT_TARGETS) internalTargets.add(target);
  }
  for (const mount of service.mounts) {
    if (mount.origin === "integration") internalTargets.add(mount.target);
    else if (mount.origin !== undefined) internalTargets.delete(mount.target);
  }
  for (const mount of service.mounts) {
    if (mount.origin === "integration" || (mount.origin === undefined && internalTargets.has(mount.target)))
      continue;
    planned.push({ ...plannedMount(plan, service, mount), provenance: mount.origin });
  }
  const observed = observation?.status === "present" ? observation.mounts : [];
  const matched = new Set<ObservedMount>();
  const result = planned.map(({ fact, realized, lifetime, provenance }): ServiceInfoMount => {
    const actual = observed.find(
      (mount) =>
        !matched.has(mount) &&
        mount.target === realized.target &&
        mount.type === realized.type &&
        (realized.source === undefined ||
          (mount.source !== undefined && sameSource(realized.source, mount.source))),
    );
    if (actual !== undefined) matched.add(actual);
    const ambiguous = observed.some(
      (mount) =>
        mount.target === realized.target &&
        (mount.type === "unknown" ||
          (mount.type === realized.type &&
            ((mount.source === undefined && realized.source !== undefined) ||
              (realized.type === "bind" &&
                realized.source !== undefined &&
                windowsSource(realized.source) &&
                mount.source !== undefined &&
                !windowsSource(mount.source))))),
    );
    return {
      ...fact,
      ...(actual?.readOnly === undefined ? {} : { readOnly: actual.readOnly }),
      origin: "planned",
      ...(provenance === undefined ? {} : { provenance }),
      lifetime,
      observation:
        actual !== undefined
          ? "present"
          : ambiguous || observation === undefined || observation.status === "unknown"
            ? "unknown"
            : "missing",
    };
  });
  for (const mount of observed) {
    if (matched.has(mount) || internalTargets.has(mount.target)) continue;
    result.push({ ...mount, origin: "runtime", observation: "present", lifetime: lifetime(mount.type) });
  }
  return result.length === 0 && observation?.status !== "present" ? undefined : result;
};
