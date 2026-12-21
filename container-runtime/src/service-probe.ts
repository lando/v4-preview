import {
  type AppPlanBase,
  type EndpointRef,
  type HealthcheckPlan,
  PortNumber,
  type ServicePlan,
  ServiceProbeHttpUrl,
  serviceListenerTarget,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { CONTAINER_HELPER_ENGINE_EXECUTABLE } from "./container-helper.ts";

const isPort = Schema.is(PortNumber);
const isProbeUrl = Schema.is(ServiceProbeHttpUrl);

export const serviceProbeInputIssue = (
  probe: Pick<HealthcheckPlan, "kind" | "url" | "port" | "command" | "target">,
) => {
  switch (probe.kind) {
    case "none":
      return undefined;
    case "command":
      return probe.command === undefined
        ? { field: "command", message: "Supply a command or disable the probe with false." }
        : undefined;
    case "http":
      return isProbeUrl(probe.url)
        ? undefined
        : { field: "url", message: "Supply an absolute HTTP or HTTPS URL." };
    case "tcp":
      if (probe.target !== undefined)
        return probe.target.transport === "tcp"
          ? undefined
          : { field: "target", message: "Select a TCP listener target." };
      return isPort(probe.port)
        ? undefined
        : { field: "port", message: "Supply a TCP port from 1 to 65535 or a TCP listener target." };
  }
};

export const serviceProbeListener = (probe: HealthcheckPlan): EndpointRef | undefined =>
  probe.target ??
  (probe.kind === "tcp" && probe.port !== undefined
    ? { port: probe.port, transport: "tcp", names: [], primary: false }
    : undefined);

type ProbeService = Pick<ServicePlan, "name" | "endpoints"> &
  Partial<Pick<ServicePlan, "hostAliases" | "extensions">>;

/** Why a probe cannot become an in-container command; `field` is the probe field to correct. */
export interface ServiceProbeIssue {
  readonly field: string;
  readonly message: string;
}

const probeArgv = (command: HealthcheckPlan["command"]): ReadonlyArray<string> =>
  command === undefined ? [] : typeof command === "string" ? ["sh", "-c", command] : [...command];

export const compileServiceProbe = (
  probe: HealthcheckPlan,
  plan?: Pick<AppPlanBase, "slug" | "networking">,
  service?: ProbeService,
): Result.Result<readonly string[] | undefined, ServiceProbeIssue> => {
  if (probe.executionTarget === "host") return Result.succeed(undefined);
  const issue = serviceProbeInputIssue(probe);
  if (issue !== undefined) return Result.fail(issue);
  const resolveListener = (
    listener: EndpointRef,
  ): Result.Result<{ readonly host: string; readonly port: number }, ServiceProbeIssue> => {
    if (plan === undefined || service === undefined)
      return Result.fail({
        field: "target",
        message: "Listener probes require their application and service plan.",
      });
    // Exposure overrides must not hide a port the service is still listening on.
    const target = serviceListenerTarget(plan, service, listener, { requireDeclared: false });
    return Result.isFailure(target)
      ? Result.fail({ field: "target", message: target.failure.message })
      : Result.succeed(target.success);
  };
  const timeout = String(probe.timeoutSeconds);
  switch (probe.kind) {
    case "none":
      return Result.succeed(undefined);
    case "http":
      return Result.succeed(
        probe.url === undefined
          ? undefined
          : [CONTAINER_HELPER_ENGINE_EXECUTABLE, "probe-http", "--url", probe.url, "--timeout", timeout],
      );
    case "tcp": {
      const listener = serviceProbeListener(probe);
      if (listener === undefined) return Result.succeed(undefined);
      const followUp = probeArgv(probe.command);
      return resolveListener(listener).pipe(
        Result.map(({ host, port }) => [
          CONTAINER_HELPER_ENGINE_EXECUTABLE,
          "probe-tcp",
          "--host",
          host,
          "--port",
          String(port),
          "--timeout",
          timeout,
          ...(followUp.length === 0 ? [] : ["--", ...followUp]),
        ]),
      );
    }
    case "command": {
      if (probe.command === undefined) return Result.succeed(undefined);
      const command = probeArgv(probe.command);
      if (probe.target === undefined) return Result.succeed(command);
      return resolveListener(probe.target).pipe(
        Result.map(({ host, port }) => [
          "env",
          `LANDO_PROBE_HOST=${host}`,
          `LANDO_PROBE_PORT=${port}`,
          ...command,
        ]),
      );
    }
  }
};
