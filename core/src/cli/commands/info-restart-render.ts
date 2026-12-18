import type { InfoAppService } from "@lando/sdk/app";
import type { UiField } from "@lando/sdk/ui";

export const restartFields = (service: InfoAppService): ReadonlyArray<UiField> => {
  const count = service.restartCount;
  return count === undefined || count === 0 ? [] : [{ label: "restarts", value: String(count) }];
};
