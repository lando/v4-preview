import type { SummaryField } from "@lando/renderer/summary";
import type { InfoAppService } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";

/** The observed stop settings as one `stop` field, omitted when the runtime reported neither. */
export const stopFields = (service: InfoAppService): ReadonlyArray<SummaryField> => {
  const { signal, gracePeriodSeconds } = service.stop ?? {};
  const parts = [
    ...(signal === undefined ? [] : [escapeDiagnosticText(signal)]),
    ...(gracePeriodSeconds === undefined ? [] : [`${gracePeriodSeconds}s grace`]),
  ];
  return parts.length === 0 ? [] : [{ label: "stop", value: parts.join(", ") }];
};
