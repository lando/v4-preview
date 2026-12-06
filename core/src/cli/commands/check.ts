/** `lando check` result rendering. */

import {
  type SummaryDocument,
  type SummaryRow,
  formatQuietSummary,
  worstSummaryTone,
} from "@lando/renderer/summary";
import type { CheckAppResult, CheckResult } from "@lando/sdk/schema";
import type { RenderContext } from "../renderer-boundary";
import { isDecoratedContext, summaryPaintOptions } from "../renderer-boundary";
import { checkSuffix } from "./check-suffix";

const CHECK_TONES = {
  ready: "ok",
  expected: "info",
  "app-error": "info",
  "service-error": "warn",
  "lando-error": "warn",
} as const satisfies Readonly<Record<CheckResult["verdict"], SummaryRow["tone"]>>;

// A lando-error row says only `unreachable`: its warning already carries the cause and the advice.
const verdictWords = (check: CheckResult): string => checkSuffix(check).replace(/^ (?:· )?/u, "") || "ready";

const noChecksLine = (app: string): string =>
  `No URLs to check for ${app}: no running service has an HTTP URL with scanning on.`;

const downLine = (down: ReadonlyArray<string>): string =>
  `${down.join(", ")} ${down.length === 1 ? "is" : "are"} not running, so ${down.length === 1 ? "it has" : "they have"} no URLs to check.`;

const buildCheckSummary = (result: CheckAppResult): SummaryDocument => {
  const services = [...new Set(result.checks.map((check) => check.service))];
  const sections = services.map((service) => ({
    title: service,
    rows: result.checks
      .filter((check) => check.service === service)
      .map((check) => ({
        label: `${check.url}${checkSuffix(check)}`,
        href: check.url,
        tone: CHECK_TONES[check.verdict],
      })),
  }));
  const down = result.servicesDown ?? [];
  return {
    title: "Checked",
    tone:
      result.checks.length === 0
        ? "info"
        : worstSummaryTone(result.checks.map((check) => CHECK_TONES[check.verdict])),
    subtitle: result.app,
    sections: [
      ...(sections.length === 0
        ? [{ title: "URLs", rows: [], notes: [noChecksLine(result.app)] }]
        : sections),
      ...(down.length === 0
        ? []
        : [
            {
              title: "Not running",
              rows: down.map((name) => ({ label: name, tone: "skipped" as const })),
              notes: ["Run `lando start` to start them, then rerun `lando check`."],
            },
          ]),
    ],
    footer: `${result.checks.length} ${result.checks.length === 1 ? "URL" : "URLs"} checked`,
  };
};

const renderPlainCheckAppResult = (result: CheckAppResult): string => {
  const down = result.servicesDown ?? [];
  return [
    ...(result.checks.length === 0
      ? [noChecksLine(result.app)]
      : result.checks.map((check) => `${check.service}\t${check.url}\t${verdictWords(check)}`)),
    ...(down.length === 0 ? [] : [downLine(down)]),
  ].join("\n");
};

export const renderCheckAppResult = (result: CheckAppResult, ctx?: RenderContext): string =>
  isDecoratedContext(ctx)
    ? `\n${formatQuietSummary(buildCheckSummary(result), summaryPaintOptions(ctx))}`
    : renderPlainCheckAppResult(result);
