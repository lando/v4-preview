/** `lando restart` result rendering. */

import { linkKnownHttpUrls } from "@lando/renderer/console-layout";
import type { RestartAppResult } from "@lando/sdk/app";
import { type UiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import {
  type RenderContext,
  contextAllowsHyperlinks,
  isDecoratedContext,
  renderUiResult,
} from "../renderer-boundary";
import { addressFields, unambiguousHostHttpUrls } from "./connection-summary";
import { lifecycleLine, serviceRowsText } from "./service-summary";
import { expectedCheckMessages, startOutcome, startStatusTone } from "./start-result";

// Restart answers "which services came back, and where do I reach each one",
// so every service keeps both of its scopes under its own row, as the plain
// line does, instead of start's one deduplicated host list.
export const buildRestartSummary = (result: RestartAppResult): UiDocument => {
  const checks = expectedCheckMessages(result.checks);
  const rows = result.servicesStarted.map((service) => ({
    label: service.name,
    tone: startStatusTone(service.state),
    value: service.state,
    fieldLayout: "aligned" as const,
    fields: addressFields(service),
  }));
  return {
    title: "Restarted",
    ...startOutcome(result),
    sections: [
      uiSection("Services", [uiRows(rows, { empty: "No services were restarted." })]),
      ...(checks.length === 0 ? [] : [uiSection("URL checks", [uiList(checks)])]),
    ],
  };
};

// Links must open from the host, so app-network and unverified addresses stay plain text.
const restartHttpUrls = (result: RestartAppResult): ReadonlyArray<string> =>
  unambiguousHostHttpUrls(result.servicesStarted);

export const renderRestartAppResult = (result: RestartAppResult, ctx?: RenderContext): string => {
  const rendered = renderUiResult(
    buildRestartSummary(result),
    ctx,
    () =>
      [
        lifecycleLine("restarted", result.app, serviceRowsText(result.servicesStarted)),
        ...expectedCheckMessages(result.checks),
      ].join("\n"),
    { leadingNewline: true },
  );
  return isDecoratedContext(ctx) && contextAllowsHyperlinks(ctx)
    ? linkKnownHttpUrls(rendered, restartHttpUrls(result))
    : rendered;
};
