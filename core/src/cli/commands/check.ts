/** `lando check` result rendering. */

import type { CheckAppResult, CheckResult } from "@lando/sdk/schema";
import { type UiDocument, type UiRow, uiList, uiRows, uiSection, worstUiTone } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { checkSuffix } from "./check-suffix";
import { countFooter } from "./panel-counts";

const CHECK_TONES = {
  ready: "ok",
  expected: "info",
  "app-error": "info",
  "service-error": "warn",
  "lando-error": "warn",
} as const satisfies Readonly<Record<CheckResult["verdict"], UiRow["tone"]>>;

// A lando-error row says only `unreachable`: its warning already carries the cause and the advice.
const verdictWords = (check: CheckResult): string => checkSuffix(check).replace(/^ (?:· )?/u, "") || "ready";

const noChecksLine = (app: string): string =>
  `No URLs to check for ${app}: no running service has an HTTP URL with scanning on.`;

const downLine = (down: ReadonlyArray<string>): string =>
  `${down.join(", ")} ${down.length === 1 ? "is" : "are"} not running, so ${down.length === 1 ? "it has" : "they have"} no URLs to check.`;

export const buildCheckSummary = (result: CheckAppResult): UiDocument => {
  const services = [...new Set(result.checks.map((check) => check.service))];
  const sections = services.map((service) =>
    uiSection(service, [
      uiRows(
        result.checks
          .filter((check) => check.service === service)
          .map((check) => ({
            label: `${check.url}${checkSuffix(check)}`,
            href: check.url,
            tone: CHECK_TONES[check.verdict],
          })),
      ),
    ]),
  );
  const down = result.servicesDown ?? [];
  return {
    title: "Checked",
    tone:
      result.checks.length === 0
        ? "info"
        : worstUiTone(result.checks.map((check) => CHECK_TONES[check.verdict])),
    ...(sections.length === 0 ? {} : { subtitle: result.app }),
    sections: [
      ...(sections.length === 0 ? [uiSection("URLs", [uiList([noChecksLine(result.app)])])] : sections),
      ...(down.length === 0
        ? []
        : [
            uiSection("Not running", [
              uiRows(down.map((name) => ({ label: name, tone: "skipped" }))),
              uiList(["Run `lando start` to start them, then rerun `lando check`."]),
            ]),
          ]),
    ],
    ...countFooter(result.checks.length, "URL", " checked"),
  };
};

export const renderPlainCheckAppResult = (result: CheckAppResult): string => {
  const down = result.servicesDown ?? [];
  return [
    ...(result.checks.length === 0
      ? [noChecksLine(result.app)]
      : result.checks.map((check) => `${check.service}\t${check.url}\t${verdictWords(check)}`)),
    ...(down.length === 0 ? [] : [downLine(down)]),
  ].join("\n");
};

export const renderCheckAppResult = (result: CheckAppResult, ctx?: RenderContext): string =>
  renderUiResult(buildCheckSummary(result), ctx, () => renderPlainCheckAppResult(result), {
    leadingNewline: true,
  });
