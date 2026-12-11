import type { GlobalStartResult } from "@lando/engine/operations/global-lifecycle";
import { joinServiceRows, lifecycleLine } from "../service-summary";
import { renderGlobalServiceRow } from "./global-common";

export const renderGlobalStartResult = (result: GlobalStartResult): string => {
  const services = joinServiceRows(result.servicesStarted.map(renderGlobalServiceRow));
  const verb = result.servicesStarted.some(({ state }) => state === "unhealthy") ? "started" : "ready";
  return lifecycleLine(verb, result.app, services);
};
