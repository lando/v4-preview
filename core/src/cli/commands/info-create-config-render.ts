import type { InfoAppService } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { UiField } from "@lando/sdk/ui";

type CreateConfig = NonNullable<InfoAppService["createConfig"]>;
type Described = Extract<CreateConfig, { readonly status: "described" }>;
type Duration = { readonly seconds: number; readonly nanoseconds: number };

const argvText = (argv: ReadonlyArray<string>): string =>
  argv.map((arg) => (arg === "" || /[\s"'\\]/u.test(arg) ? JSON.stringify(arg) : arg)).join(" ");

const durationText = ({ seconds, nanoseconds }: Duration): string => `${seconds}s (${nanoseconds}ns)`;

const entrypointText = (config: Described): string => {
  if (config.entrypointSource === "parked")
    return `lando-park holds the container (${argvText(config.entrypoint ?? [])})`;
  const supervision = config.supervision;
  if (supervision !== undefined) {
    if (supervision.wraps === "image") return `${supervision.helper} wraps the image entrypoint`;
    const wrapped = config.entrypoint?.slice(config.entrypoint.indexOf("--") + 1) ?? [];
    return wrapped.length === 0 ? supervision.helper : `${supervision.helper} wraps ${argvText(wrapped)}`;
  }
  if (config.entrypoint === undefined) return "image default";
  return config.entrypoint.length === 0 ? "none" : argvText(config.entrypoint);
};

const commandText = (config: Described): string => {
  switch (config.commandSource) {
    case "parked":
      return "none (parked)";
    case "plan":
    case "image":
      return config.command === undefined ? "image default" : argvText(config.command);
    default:
      return config.commandSource satisfies never;
  }
};

const healthcheckText = (healthcheck: Described["healthcheck"]): string => {
  switch (healthcheck.source) {
    case "image":
      return "image default";
    case "disabled":
      return "disabled";
    case "plan":
      return [
        `${healthcheck.kind} every ${durationText(healthcheck.interval)}`,
        `timeout ${durationText(healthcheck.timeout)}`,
        ...(healthcheck.retries === undefined ? [] : [`${healthcheck.retries} retries`]),
        ...(healthcheck.startPeriod === undefined
          ? []
          : [`start period ${durationText(healthcheck.startPeriod)}`]),
        ...(healthcheck.startInterval === undefined
          ? []
          : [`start interval ${durationText(healthcheck.startInterval)}`]),
      ].join(", ");
    default:
      return healthcheck satisfies never;
  }
};

const stopText = ({ signal, gracePeriodSeconds, enforcedBy }: Described["stop"]): string =>
  `${signal ?? "image default"}, ${gracePeriodSeconds === undefined ? "engine default grace" : `${gracePeriodSeconds}s grace`} (${enforcedBy === "engine" ? "engine" : "enforced by lando-service-run"})`;

const describedFields = (config: Described): UiField[] => [
  { label: "create", value: `desired, ${config.engineApi} API` },
  { label: "image", value: config.image.kind === "ref" ? config.image.ref : "built by lando start" },
  { label: "entrypoint", value: entrypointText(config) },
  { label: "command", value: commandText(config) },
  ...(config.supervision === undefined
    ? []
    : [{ label: "supervisor", value: argvText(config.entrypoint ?? []) }]),
  { label: "user", value: config.user ?? "image default" },
  ...(config.workingDir === undefined ? [] : [{ label: "workdir", value: config.workingDir }]),
  ...(config.environment.length === 0
    ? []
    : [
        {
          label: "env",
          value: config.environment
            .map(({ name, kind }) => (kind === "literal" ? name : `${name} (${kind})`))
            .join(", "),
        },
      ]),
  {
    label: "labels",
    value: [...config.labels.user, `${config.labels.lando} Lando labels`].join(", "),
  },
  ...(config.ports.length === 0
    ? []
    : [
        {
          label: "ports",
          value: config.ports
            .map(
              ({ bindAddress, hostPort, containerPort, protocol }) =>
                `${bindAddress.includes(":") ? `[${bindAddress}]` : bindAddress}:${hostPort === "assigned-at-start" ? "assigned at start" : hostPort} -> ${containerPort}/${protocol}`,
            )
            .join(", "),
        },
      ]),
  { label: "healthcheck", value: healthcheckText(config.healthcheck) },
  { label: "stop", value: stopText(config.stop) },
  ...(config.completedAtStart.length === 0
    ? []
    : [{ label: "set at start", value: config.completedAtStart.join(", ") }]),
];

const createConfigEntries = (config: CreateConfig): UiField[] => {
  switch (config.status) {
    case "described":
      return describedFields(config);
    case "invalid":
      return [
        { label: "create", value: `invalid: ${config.field}: ${config.reason}` },
        { label: "create fix", value: config.remediation },
      ];
    case "unavailable":
      return [{ label: "create", value: `unavailable: ${config.message}` }];
    default:
      return config satisfies never;
  }
};

/** A compact create-request block, present only when `--create-config` asked for it. */
export const createConfigFields = (service: InfoAppService): readonly UiField[] =>
  service.createConfig === undefined
    ? []
    : createConfigEntries(service.createConfig).map((field) => ({
        ...field,
        value: escapeDiagnosticText(field.value),
      }));
