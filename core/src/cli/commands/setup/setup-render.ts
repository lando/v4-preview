/**
 * `meta:setup` human rendering: the decorated summary box, or plain lines when
 * the context is not decorated. Machine output never reaches this module.
 */
import { SetupProviderSwitchResultSchema } from "@lando/engine/operations/setup-provider-switch";
import { TrustStoreChange } from "@lando/sdk/schema";
import { uiCallout, uiDocument, uiList, uiSection } from "@lando/sdk/ui";
import { Schema } from "effect";

import { renderHostChangePlan } from "../../host-changes/render";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { SetupResultSchema } from "./setup-inputs";
import { buildSetupSummary, caInjectionNote, fileSyncStatusLine, trustStoreLine } from "./setup-summary";

const isTrustStores = Schema.is(Schema.Array(TrustStoreChange));
const isSetupResult = Schema.is(SetupResultSchema);

export const renderSetupResult = (
  result: unknown,
  _input?: unknown,
  ctx?: RenderContext,
): string | undefined => {
  if (isSetupResult(result) && result.dryRun) {
    const planLines = renderHostChangePlan(result.changes, result.elevation);
    return renderUiResult(
      uiDocument({
        title: "Setup plan (dry-run)",
        tone: "info",
        subtitle: `provider ${result.providerId} (${result.selectionSource})`,
        blocks: [uiCallout("Dry run — nothing was changed.", { tone: "warn", title: "Preview" })],
        sections: [
          uiSection("Planned changes", [uiList(planLines, { empty: "No host changes required." })]),
          ...(result.notices.length === 0
            ? []
            : [uiSection("Notices", [uiList(result.notices, { style: "bullet" })])]),
        ],
      }),
      ctx,
      () =>
        [
          `lando setup --dry-run: provider ${result.providerId} (${result.selectionSource}). Nothing was changed.`,
          ...planLines,
          ...result.notices,
        ].join("\n"),
    );
  }
  if (
    typeof result !== "object" ||
    result === null ||
    !("providerId" in result) ||
    !("installDir" in result) ||
    !("networkCaInjectionConfigured" in result) ||
    typeof result.networkCaInjectionConfigured !== "boolean"
  ) {
    return undefined;
  }
  const status = "fileSyncStatus" in result ? String(result.fileSyncStatus) : "satisfied";
  const fileSyncStatus =
    status === "deferred" || status === "installed" || status === "unavailable" ? status : "satisfied";
  const providerId = String(result.providerId);
  const installDir = String(result.installDir);
  const trustStores = "trustStores" in result && isTrustStores(result.trustStores) ? result.trustStores : [];
  const notes = result.networkCaInjectionConfigured ? [caInjectionNote] : [];
  if ("providerSwitch" in result && Schema.is(SetupProviderSwitchResultSchema)(result.providerSwitch)) {
    const switched = result.providerSwitch;
    notes.push(
      `Global services switched from ${switched.fromProviderId} to ${switched.toProviderId}; old volumes and router configuration were kept.`,
    );
    for (const app of switched.remainingApps)
      notes.push(
        `${app.id} remains on ${switched.fromProviderId}. In ${app.root}, run \`lando destroy --provider=${switched.fromProviderId} --keep-data --yes\`, then \`lando start\`. A Landofile \`provider:\` still pins the app. Data volumes are kept on the old provider, not copied.`,
      );
  }
  if (process.platform === "win32") {
    notes.push(
      "To keep Lando on PATH in new PowerShell sessions, create `$PROFILE` if needed, then append the output of `lando shellenv --shell=powershell` to it. Keep any existing profile content.",
    );
  }
  return renderUiResult(
    buildSetupSummary({ providerId, installDir, fileSyncStatus, notes, trustStores }),
    ctx,
    () =>
      [
        `setup complete: Lando runtime (${providerId})`,
        fileSyncStatusLine(fileSyncStatus),
        `LANDO_INSTALL_DIR="${installDir}"`,
        ...trustStores.map(trustStoreLine),
        ...notes,
      ].join("\n"),
  );
};
