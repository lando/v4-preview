import { ComposePreservedPathKey } from "../schema/compose-preserved-path-capabilities.ts";

export type ComposeDisposition = "normalized" | "preserved" | "rejected";

export interface ComposeDispositionEntry {
  readonly disposition: ComposeDisposition;
  readonly rationale: string;
  readonly remediation?: string;
  readonly planTarget?: ReadonlyArray<string>;
}

export class ComposeDispositionMatrixError extends Error {
  constructor(message = "Compose service disposition paths must be unique") {
    super(message);
    this.name = "ComposeDispositionMatrixError";
  }
}

const NORMALIZED_ENTRY = {
  disposition: "normalized",
  rationale: "Normalizes into provider-neutral service plan fields.",
} as const satisfies ComposeDispositionEntry;

const PRESERVED_ENTRY = {
  disposition: "preserved",
  rationale: "Preserved losslessly in ServicePlan.extensions.compose and capability-checked.",
} as const satisfies ComposeDispositionEntry;

const PRESERVED_SECURITY_OPT_ENTRY = {
  disposition: "preserved",
  rationale:
    "Preserved in ServicePlan.extensions.compose and capability-checked; planning replaces the path of a seccomp profile with the profile's own text.",
} as const satisfies ComposeDispositionEntry;

const PRESERVED_INERT_EXTENSION_ENTRY = {
  disposition: "preserved",
  rationale: "Preserved losslessly in ServicePlan.extensions.compose; inert and not capability-gated.",
} as const satisfies ComposeDispositionEntry;

const PRESERVED_EXACT_PATH_ENTRY = {
  disposition: "preserved",
  rationale:
    "Preserved losslessly at its exact path in ServicePlan.extensions.compose and capability-checked against composePreservedPaths; creating a container fails with CapabilityError when the selected provider does not declare the exact path.",
} as const satisfies ComposeDispositionEntry;

const preservedExactPaths: ReadonlySet<string> = new Set(ComposePreservedPathKey.literals);

const preservedEntry = (path: string): ComposeDispositionEntry =>
  path === "networks.*.x-*"
    ? {
        disposition: "preserved",
        rationale: "Retained in the Landofile as inert metadata; never interpreted or capability-gated.",
      }
    : path === "x-*"
      ? PRESERVED_INERT_EXTENSION_ENTRY
      : preservedExactPaths.has(path)
        ? PRESERVED_EXACT_PATH_ENTRY
        : path === "security_opt"
          ? PRESERVED_SECURITY_OPT_ENTRY
          : PRESERVED_ENTRY;

// Advice for rejected matrix paths. Every remediation names a step a user can take today.
interface RejectedAdvice {
  readonly rationale: string;
  readonly remediation: (path: string) => string;
}

const removePath = (path: string): string => `Remove ${path}.`;

const exactRejectedAdvice: ReadonlyArray<readonly [paths: ReadonlyArray<string>, advice: RejectedAdvice]> = [
  [
    ["networks.*.use_service_name_alias"],
    {
      rationale: "Lando decides which names a service gets on each network.",
      remediation: (path) =>
        `Remove ${path}. Lando registers the service name on the app network only; add a name on another network with aliases.`,
    },
  ],
  [
    ["container_name"],
    {
      rationale: "Lando owns container naming for multi-app isolation.",
      remediation: (path) => `Remove ${path} and use the Lando service key as the container identity.`,
    },
  ],
  [
    ["hostname", "domainname"],
    {
      rationale:
        "Lando sets each container's hostname to its container name, which resolves only to that container.",
      remediation: (path) =>
        `Remove ${path}. Lando sets each container's hostname to its container name, lando-<app>--<service>. Reach the service by its service key or a hostnames: alias.`,
    },
  ],
  [
    ["network_mode", "links"],
    {
      rationale: "Lando plans each service's networks itself.",
      remediation: (path) =>
        `Remove ${path}. Services in one app reach each other by service key; to join another network, declare it under top-level networks: and list it on the service.`,
    },
  ],
  [
    ["configs.uid", "configs.gid"],
    {
      rationale: "Config grants mount a read-only file; Lando cannot change its owner.",
      remediation: (path) =>
        `Remove ${path} and set the grant's mode (for example "0444") so the service user can read the file.`,
    },
  ],
  [
    ["configs.*.environment"],
    {
      rationale: "Lando reads a host variable where the Landofile writes it, not through a config source.",
      remediation: (path) =>
        `Replace ${path} with content: "{{ env.NAME }}", where NAME is the host variable.`,
    },
  ],
  [
    ["post_start"],
    {
      rationale: "Lando runs lifecycle commands from events, not Compose hooks.",
      remediation: () =>
        "Remove post_start. Run the command from a post-start event instead: list it under events: post-start with cmd: and service:.",
    },
  ],
  [
    ["pre_stop"],
    {
      rationale: "Lando runs lifecycle commands from events, not Compose hooks.",
      remediation: () =>
        "Remove pre_stop. Run the command from a pre-stop event instead: list it under events: pre-stop with cmd: and service:.",
    },
  ],
  [
    ["pre_start"],
    {
      rationale: "Lando does not run Compose init containers.",
      remediation: () =>
        "Remove pre_start. Run the setup as its own service that exits when it finishes, and make this service wait for it with depends_on and condition: service_completed_successfully.",
    },
  ],
  ...(
    [
      ["mem_limit", "deploy.resources.limits.memory"],
      ["cpus", "deploy.resources.limits.cpus"],
      ["pids_limit", "deploy.resources.limits.pids"],
      ["mem_reservation", "deploy.resources.reservations.memory"],
    ] as const
  ).map(
    ([path, counterpart]) =>
      [
        [path],
        {
          rationale: `Lando reads this setting only from its Compose deploy spelling, ${counterpart}.`,
          remediation: () => `Remove ${path} and set ${counterpart} instead.`,
        },
      ] as const,
  ),
  [
    [
      "cpu_count",
      "cpu_percent",
      "cpu_period",
      "cpu_quota",
      "cpu_rt_period",
      "cpu_rt_runtime",
      "cpu_shares",
      "cpuset",
      "mem_swappiness",
      "memswap_limit",
      "oom_kill_disable",
      "oom_score_adj",
      "blkio_config",
    ],
    {
      rationale:
        "Lando limits memory, CPUs, and processes through deploy.resources and has no equivalent for this tuning option.",
      remediation: removePath,
    },
  ],
  [
    ["deploy.resources.reservations.cpus"],
    {
      rationale: "Compose applies CPU reservations only under Swarm; a single container has no equivalent.",
      remediation: (path) => `Remove ${path}. To cap CPU use, set deploy.resources.limits.cpus.`,
    },
  ],
  [
    ["deploy.resources.reservations.generic_resources"],
    {
      rationale: "Compose applies generic resource reservations only under Swarm.",
      remediation: (path) =>
        `Remove ${path}. To reserve a device such as a GPU, list it under deploy.resources.reservations.devices.`,
    },
  ],
  [
    ["tty", "stdin_open"],
    {
      rationale: "Lando attaches a terminal when you run a command, not to the service process.",
      remediation: (path) =>
        `Remove ${path}. Open a shell with lando ssh, or run one interactive command with lando exec --interactive.`,
    },
  ],
  [
    ["attach"],
    {
      rationale: "Lando does not attach to service output on start.",
      remediation: () => "Remove attach. Read service output with lando logs.",
    },
  ],
  [
    ["scale"],
    {
      rationale: "Lando runs one container per service.",
      remediation: () => "Remove scale. To run a second copy, declare another service.",
    },
  ],
  [
    ["develop"],
    {
      rationale: "Lando does not use Compose watch rules.",
      remediation: () =>
        "Remove develop. Lando shares your project with a service through its app mount (appMount), so no watch rule is needed.",
    },
  ],
  [
    ["label_file"],
    {
      rationale: "Lando reads labels from the Landofile, not from a file.",
      remediation: () => "Remove label_file and list the labels under labels:.",
    },
  ],
  [
    ["env_file.format", "env_file.path"],
    {
      rationale: "Lando accepts env_file as a path or a list of paths.",
      remediation: (path) =>
        `${path} belongs to the long-form env_file entry. Write the entry as a plain path instead.`,
    },
  ],
  [
    ["env_file.required"],
    {
      rationale: "Lando accepts env_file as a path or a list of paths.",
      remediation: (path) =>
        `${path} belongs to the long-form env_file entry. Write the entry as a plain path instead; Lando requires every listed env file to exist.`,
    },
  ],
  [
    ["external_links"],
    {
      rationale: "Lando connects services through networks, not links.",
      remediation: () =>
        "Remove external_links. To reach a container outside this app, join its network: declare it under top-level networks: with external: true and list it on the service.",
    },
  ],
  [
    ["volumes_from"],
    {
      rationale: "Lando does not copy mounts from another service.",
      remediation: () => "Remove volumes_from and declare the same volumes: on each service that needs them.",
    },
  ],
  [
    ["extends"],
    {
      rationale: "Lando does not resolve Compose extends.",
      remediation: () =>
        "Remove extends. Share settings between services with a YAML anchor and merge key (<<: *name).",
    },
  ],
  [
    ["build.ssh"],
    {
      rationale: "Lando's image builds cannot reach your SSH agent or keys.",
      remediation: () =>
        "Remove build.ssh. Add the repository to the sources: list of a build.artifact step (git: git@github.com:acme/tool.git, path: /opt/tool), and Lando fetches it on your host with your own git and SSH setup. Or clone it once the service runs: Lando connects your SSH agent to every service except those on the l337 base, such as type: compose, so a post-start event can run git clone git@github.com:acme/private.git vendor/acme there, and so can a build.app step. A service on the l337 base, such as type: compose, gets no SSH agent: clone the repository on your host into the app folder the service mounts. For a deploy key the build itself needs, declare it under top-level secrets and name it in build.secrets.",
    },
  ],
  [
    ["jobs"],
    {
      rationale: "Lando does not run Compose jobs.",
      remediation: () =>
        "Remove jobs. Run on-demand commands as tooling: tasks. For setup that must finish before a service starts, use a service that exits when done and have the other service wait with depends_on and condition: service_completed_successfully.",
    },
  ],
];

const rejectedAdviceByPath: ReadonlyMap<string, RejectedAdvice> = new Map(
  exactRejectedAdvice.flatMap(([paths, advice]) => paths.map((path) => [path, advice] as const)),
);

// Checked in order after exact paths; the first matching prefix wins.
const prefixRejectedAdvice: ReadonlyArray<readonly [prefix: string, advice: RejectedAdvice]> = [
  [
    "networks.*.",
    {
      rationale: "Lando owns network address and interface settings.",
      remediation: (path) =>
        `Lando doesn't pin network addresses or interface settings. Remove ${path} and reach the service by its name or an alias.`,
    },
  ],
  [
    "deploy.",
    {
      rationale: "Lando runs one container per service and has no Swarm deployment settings.",
      remediation: removePath,
    },
  ],
];

const fallbackRejectedAdvice: RejectedAdvice = {
  rationale: "Lando has no equivalent for this Compose key.",
  remediation: removePath,
};

const rejectedAdviceFor = (path: string): RejectedAdvice => {
  const exact = rejectedAdviceByPath.get(path);
  if (exact !== undefined) return exact;
  const prefixed = prefixRejectedAdvice.find(([prefix]) => path.startsWith(prefix));
  if (prefixed !== undefined) return prefixed[1];
  const separator = path.indexOf(".");
  if (separator > 0) {
    // A rejected option nested under an accepted key (build, depends_on, healthcheck, ports, volumes).
    return {
      rationale: `Lando does not support this ${path.slice(0, separator)} option.`,
      remediation: removePath,
    };
  }
  return fallbackRejectedAdvice;
};

const rejectedEntry = (path: string): ComposeDispositionEntry => {
  const advice = rejectedAdviceFor(path);
  return { disposition: "rejected", rationale: advice.rationale, remediation: advice.remediation(path) };
};

type NormalizedServicePath = readonly [path: string, planTarget?: ReadonlyArray<string>];

const normalizedServicePaths = [
  ["networks", ["networking"]],
  ["networks.*", ["networking"]],
  ["networks.*.aliases", ["networking"]],
  ["build", ["artifact", "buildSecrets"]],
  ["build.args", ["artifact"]],
  ["build.args.*", ["artifact"]],
  ["build.context", ["artifact"]],
  ["build.dockerfile", ["artifact"]],
  ["build.dockerfile_inline", ["artifact"]],
  ["build.target", ["artifact"]],
  ["build.secrets", ["buildSecrets"]],
  ["build.secrets.gid", ["buildSecrets"]],
  ["build.secrets.mode", ["buildSecrets"]],
  ["build.secrets.source", ["buildSecrets"]],
  ["build.secrets.target", ["buildSecrets"]],
  ["build.secrets.uid", ["buildSecrets"]],
  ["build.secrets.x-*", ["buildSecrets"]],
  ["command", ["command"]],
  ["pull_policy", ["pullPolicy"]],
  ["depends_on", ["dependsOn"]],
  ["depends_on.*"],
  ["depends_on.*.condition"],
  ["depends_on.*.required"],
  ["entrypoint", ["entrypoint"]],
  ["env_file", ["environment"]],
  ["environment", ["environment"]],
  ["environment.*"],
  ["expose", ["endpoints"]],
  ["healthcheck", ["healthcheck"]],
  ["healthcheck.disable"],
  ["healthcheck.interval"],
  ["healthcheck.retries"],
  ["healthcheck.start_period"],
  ["healthcheck.test"],
  ["healthcheck.timeout"],
  ["image", ["artifact"]],
  ["init", ["init"]],
  ["configs", ["mounts"]],
  ["configs.mode"],
  ["configs.source"],
  ["configs.target"],
  ["configs.x-*"],
  ["secrets", ["secretFiles"]],
  ["secrets.gid"],
  ["secrets.mode"],
  ["secrets.source"],
  ["secrets.target"],
  ["secrets.uid"],
  ["secrets.x-*"],
  ["ports", ["endpoints"]],
  ["ports.app_protocol"],
  ["ports.host_ip"],
  ["ports.name"],
  ["ports.protocol"],
  ["ports.published"],
  ["ports.target"],
  ["user", ["user"]],
  ["volumes", ["mounts"]],
  // Type-specific volume options reach only their own destination, never the root's full set.
  ["volumes.bind", ["mounts"]],
  ["volumes.bind.create_host_path", ["mounts"]],
  ["volumes.read_only"],
  ["volumes.source"],
  ["volumes.target"],
  ["volumes.type"],
  ["volumes.volume", ["mounts"]],
  ["volumes.volume.subpath", ["mounts"]],
  ["tmpfs", ["mounts"]],
  ["volumes.tmpfs", ["mounts"]],
  ["volumes.tmpfs.mode", ["mounts"]],
  ["volumes.tmpfs.size", ["mounts"]],
  ["volumes.tmpfs.x-*", ["mounts"]],
  ["working_dir", ["workingDirectory"]],
] as const satisfies ReadonlyArray<NormalizedServicePath>;

const preservedServicePaths = [
  "cap_add",
  "cap_drop",
  "depends_on.*.restart",
  "deploy",
  "deploy.resources",
  "deploy.resources.limits",
  "deploy.resources.limits.cpus",
  "deploy.resources.limits.memory",
  "deploy.resources.limits.pids",
  "deploy.resources.limits.x-*",
  "deploy.resources.reservations",
  "deploy.resources.reservations.devices",
  "deploy.resources.reservations.devices.capabilities",
  "deploy.resources.reservations.devices.count",
  "deploy.resources.reservations.devices.device_ids",
  "deploy.resources.reservations.devices.driver",
  "deploy.resources.reservations.devices.options",
  "deploy.resources.reservations.devices.options.*",
  "deploy.resources.reservations.devices.x-*",
  "deploy.resources.reservations.memory",
  "deploy.resources.reservations.x-*",
  "deploy.resources.x-*",
  "devices",
  "devices.permissions",
  "devices.source",
  "devices.target",
  "devices.x-*",
  "dns",
  "dns_opt",
  "dns_search",
  "extra_hosts",
  "extra_hosts.*",
  "gpus",
  "gpus.capabilities",
  "gpus.count",
  "gpus.device_ids",
  "gpus.driver",
  "gpus.options",
  "gpus.options.*",
  "gpus.x-*",
  "group_add",
  "healthcheck.start_interval",
  "labels",
  "labels.*",
  "logging",
  "logging.driver",
  "logging.options",
  "logging.options.*",
  "logging.x-*",
  "networks.*.x-*",
  "platform",
  "privileged",
  "profiles",
  "read_only",
  "restart",
  "security_opt",
  "shm_size",
  "stop_grace_period",
  "stop_signal",
  "sysctls",
  "sysctls.*",
  "ulimits",
  "ulimits.*",
  "ulimits.*.hard",
  "ulimits.*.soft",
  "ulimits.*.x-*",
  "x-*",
] as const;

const rejectedServicePaths = [
  "configs.gid",
  "configs.uid",
  "networks.*.driver_opts",
  "networks.*.gw_priority",
  "networks.*.interface_name",
  "networks.*.ipv4_address",
  "networks.*.ipv6_address",
  "networks.*.link_local_ips",
  "networks.*.mac_address",
  "networks.*.priority",
  "networks.*.use_service_name_alias",
  "annotations",
  "attach",
  "blkio_config",
  "build.additional_contexts",
  "build.cache_from",
  "build.cache_to",
  "build.entitlements",
  "build.extra_hosts",
  "build.isolation",
  "build.labels",
  "build.network",
  "build.no_cache",
  "build.no_cache_filter",
  "build.platforms",
  "build.privileged",
  "build.provenance",
  "build.pull",
  "build.sbom",
  "build.shm_size",
  "build.ssh",
  "build.tags",
  "build.ulimits",
  "build.x-*",
  "cgroup",
  "cgroup_parent",
  "container_name",
  "cpu_count",
  "cpu_percent",
  "cpu_period",
  "cpu_quota",
  "cpu_rt_period",
  "cpu_rt_runtime",
  "cpu_shares",
  "cpus",
  "cpuset",
  "credential_spec",
  "depends_on.*.x-*",
  "deploy.endpoint_mode",
  "deploy.labels",
  "deploy.mode",
  "deploy.placement",
  "deploy.replicas",
  "deploy.resources.reservations.cpus",
  "deploy.resources.reservations.generic_resources",
  "deploy.restart_policy",
  "deploy.rollback_config",
  "deploy.update_config",
  "deploy.x-*",
  "develop",
  "device_cgroup_rules",
  "domainname",
  "env_file.format",
  "env_file.path",
  "env_file.required",
  "extends",
  "external_links",
  "healthcheck.x-*",
  "hostname",
  "ipc",
  "isolation",
  "label_file",
  "links",
  "mac_address",
  "mem_limit",
  "mem_reservation",
  "mem_swappiness",
  "memswap_limit",
  "models",
  "network_mode",
  "oom_kill_disable",
  "oom_score_adj",
  "pid",
  "pids_limit",
  "ports.mode",
  "ports.x-*",
  "post_start",
  "pre_start",
  "pre_stop",
  "provider",
  "pull_refresh_after",
  "runtime",
  "scale",
  "stdin_open",
  "storage_opt",
  "tty",
  "umask",
  "use_api_socket",
  "userns_mode",
  "uts",
  "volumes.bind.propagation",
  "volumes.bind.recursive",
  "volumes.bind.selinux",
  "volumes.bind.x-*",
  "volumes.consistency",
  "volumes.image",
  "volumes.volume.labels",
  "volumes.volume.nocopy",
  "volumes.volume.x-*",
  "volumes.x-*",
  "volumes_from",
] as const;

const normalizedPlanTargets = new Map<string, ReadonlyArray<string>>(
  normalizedServicePaths.flatMap(([path, planTarget]) =>
    path.includes(".") || planTarget === undefined ? [] : [[path, planTarget] as const],
  ),
);

const normalizedEntry = (
  path: string,
  planTarget: ReadonlyArray<string> | undefined,
): ComposeDispositionEntry => {
  const [root = path] = path.split(".", 1);
  const resolvedPlanTarget = planTarget ?? normalizedPlanTargets.get(root);
  if (resolvedPlanTarget === undefined) {
    throw new ComposeDispositionMatrixError(
      `Normalized Compose service disposition ${path} must include a planTarget`,
    );
  }
  return { ...NORMALIZED_ENTRY, planTarget: resolvedPlanTarget };
};

const serviceEntries = [
  ...normalizedServicePaths.map(([path, planTarget]) => [path, normalizedEntry(path, planTarget)] as const),
  ...preservedServicePaths.map((path) => [path, preservedEntry(path)] as const),
  ...rejectedServicePaths.map((path) => [path, rejectedEntry(path)] as const),
];

export const composeServiceDispositions: Readonly<Record<string, ComposeDispositionEntry>> =
  Object.fromEntries(serviceEntries);

if (Object.keys(composeServiceDispositions).length !== serviceEntries.length) {
  throw new ComposeDispositionMatrixError();
}

const missingPlanTarget = Object.entries(composeServiceDispositions).find(
  ([, entry]) =>
    entry.disposition === "normalized" && (entry.planTarget === undefined || entry.planTarget.length === 0),
);
if (missingPlanTarget !== undefined) {
  throw new ComposeDispositionMatrixError(
    `Normalized Compose service disposition ${missingPlanTarget[0]} must include a planTarget`,
  );
}

/**
 * Resolves the disposition of a matrix path (dot-separated; `*` and `x-*` are literal pattern
 * segments). An exact key wins; otherwise a rejected key rejects everything nested under it, so the
 * nearest listed ancestor answers only when it is rejected. Nested keys of a rejected key are not
 * listed in the matrix.
 */
export const composeDispositionFor = (
  dispositions: Readonly<Record<string, ComposeDispositionEntry>>,
  path: string,
): ComposeDispositionEntry | undefined => {
  if (Object.hasOwn(dispositions, path)) return dispositions[path];
  for (let end = path.lastIndexOf("."); end > 0; end = path.lastIndexOf(".", end - 1)) {
    const ancestor = path.slice(0, end);
    if (Object.hasOwn(dispositions, ancestor)) {
      const entry = dispositions[ancestor];
      return entry?.disposition === "rejected" ? entry : undefined;
    }
  }
  return undefined;
};

/** Every top-level key, plus the nested keys whose disposition differs from the entry that holds them. */
export const composeTopLevelDispositions: Readonly<Record<string, ComposeDispositionEntry>> = {
  services: {
    disposition: "normalized",
    rationale: "Normalizes into AppPlan.services.",
  },
  volumes: {
    disposition: "normalized",
    rationale: "Normalizes into AppPlan.stores.",
  },
  networks: {
    disposition: "normalized",
    rationale: "Normalizes into AppPlan.networking when a service joins the declared network.",
  },
  configs: {
    disposition: "preserved",
    rationale:
      "Preserved losslessly in AppPlan.extensions.compose and capability-checked against composeProjectFields; creating a container fails with CapabilityError when the provider does not declare configs.",
  },
  "configs.*.content": {
    disposition: "normalized",
    rationale:
      "Each service grant mounts the text as a read-only file; the text is not kept in AppPlan.extensions.compose.",
  },
  "configs.*.environment": rejectedEntry("configs.*.environment"),
  secrets: {
    disposition: "normalized",
    rationale:
      "Normalizes into ServicePlan.secretFiles for the services that name the secret, and ServicePlan.buildSecrets for the image builds that do.",
  },
  include: {
    disposition: "normalized",
    rationale:
      "Accepted only in a Compose fragment, where each path becomes a Lando includes entry with kind: compose.",
  },
  version: {
    disposition: "normalized",
    rationale: "Accepted only in a Compose fragment, where Lando ignores it.",
  },
  name: {
    disposition: "normalized",
    rationale: "Normalizes into AppPlan.name.",
  },
  "x-*": {
    disposition: "preserved",
    rationale:
      "Preserved losslessly in AppPlan.extensions.compose as inert metadata and never capability-gated.",
  },
  models: rejectedEntry("models"),
  jobs: rejectedEntry("jobs"),
};

// YAML tag tokens are not schema key paths. Keep them separate because Compose coverage compares
// service and top-level matrix keys bidirectionally against the vendored JSON Schema.
export const composeTagDispositions: Readonly<Record<"!reset" | "!override", ComposeDispositionEntry>> = {
  "!reset": {
    disposition: "normalized",
    rationale: "Native Landofile layer merging consumes reset directives by removing mapping members.",
  },
  "!override": {
    disposition: "normalized",
    rationale: "Native Landofile layer merging consumes override directives by replacing inherited values.",
  },
};
