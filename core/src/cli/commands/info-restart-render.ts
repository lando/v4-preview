import type { SummaryField } from "@lando/renderer/summary";
import type { InfoAppService } from "@lando/sdk/app";

export const restartFields = (service: InfoAppService): ReadonlyArray<SummaryField> => {
  const count = service.restartCount;
  return count === undefined || count === 0 ? [] : [{ label: "restarts", value: String(count) }];
};
