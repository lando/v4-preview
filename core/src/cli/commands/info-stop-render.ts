import type { InfoAppService } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { UiField } from "@lando/sdk/ui";

export const stopFields = (service: InfoAppService): ReadonlyArray<UiField> => {
  const { signal, gracePeriodSeconds } = service.stop ?? {};
  const parts = [
    ...(signal === undefined ? [] : [escapeDiagnosticText(signal)]),
    ...(gracePeriodSeconds === undefined ? [] : [`${gracePeriodSeconds}s grace`]),
  ];
  return parts.length === 0 ? [] : [{ label: "stop", value: parts.join(", ") }];
};
