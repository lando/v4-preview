const servicePortMessages = {
  "host-readiness": "service.port is not supported in host readiness probes; it is a container port.",
  "unsupported-site":
    "service.port is available only in a service's command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.",
  "unsupported-member":
    "Unsupported `service` scope read. Use service.port at a service process or environment site, or service.url in a service environment map.",
} as const;

type ServicePortRefusal = keyof typeof servicePortMessages;

export const servicePortRefusal = (reason: ServicePortRefusal) => ({
  message: servicePortMessages[reason],
  suggestion:
    "Use {{ service.port }} in a service command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.",
});
