import { type EndpointRef, type HealthcheckPlan, PortNumber } from "@lando/sdk/schema";

type ProbeTiming = Partial<Pick<HealthcheckPlan, "intervalSeconds" | "timeoutSeconds" | "retries">>;

const tcpListener = (port: number): EndpointRef => ({
  port: PortNumber.make(port),
  transport: "tcp",
  names: [],
  primary: false,
});

export const tcpProbe = (
  port: number,
  startPeriodSeconds: number,
  timing: ProbeTiming = {},
): HealthcheckPlan => ({
  kind: "tcp",
  target: tcpListener(port),
  intervalSeconds: timing.intervalSeconds ?? 10,
  timeoutSeconds: timing.timeoutSeconds ?? 5,
  retries: timing.retries ?? 5,
  startPeriodSeconds,
});

export const tcpThenProbe = (
  port: number,
  argv: readonly string[],
  startPeriodSeconds: number,
): HealthcheckPlan => ({
  ...tcpProbe(port, startPeriodSeconds),
  command: [...argv],
});
