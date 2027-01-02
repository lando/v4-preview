import { exitedByFailure } from "@lando/container-runtime/stop-signal";
import { linkKnownHttpUrls } from "@lando/renderer/console-layout";
import type { InfoAppResult, InfoAppService, InfoLogSource } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { ListenerAuthority } from "@lando/sdk/schema";
import {
  type UiDocument,
  type UiField,
  type UiRow,
  type UiSection,
  type UiTone,
  uiList,
  uiRows,
  uiSection,
  worstUiTone,
} from "@lando/sdk/ui";
import { type RenderContext, contextAllowsHyperlinks, renderUiResult } from "../renderer-boundary";
import {
  ROUTE_PATTERN_OPEN_NOTE,
  addressFields,
  appNetworkText,
  hostAddressValue,
  plainRoutePatternRows,
  unambiguousHostHttpUrls,
} from "./connection-summary";
import { createConfigFields } from "./info-create-config-render.ts";
import { fileSyncSection, plainFileSyncLines } from "./info-file-sync-render.ts";
import { probeFields } from "./info-probes-render.ts";
import { restartFields } from "./info-restart-render.ts";
import { stopFields } from "./info-stop-render.ts";
import { homeFields, plainStorageRows, storageFields, storageRemedy } from "./info-storage-render";
import { countFooter } from "./panel-counts";
import { INFO_STATUS_TONES, summaryToneFromTable } from "./service-summary";

const infoStatusTone = summaryToneFromTable(INFO_STATUS_TONES, "info");

const logSourceFields = (sources: ReadonlyArray<InfoLogSource>): ReadonlyArray<UiField> => {
  if (sources.length === 0) return [];
  const reasons = [
    ...new Set(sources.flatMap((source) => (source.reason === undefined ? [] : [source.reason]))),
  ];
  const availability = (source: InfoLogSource): string =>
    source.availability === "redirected-to-console" ? "console" : source.availability;
  return [
    {
      label: "log sources",
      value: sources
        .map(
          (source) =>
            `${source.id}${source.strategy === "console" ? ` (console/${source.stream})` : ""} [${availability(source)}]`,
        )
        .join(", "),
    },
    ...(reasons.length === 0 ? [] : [{ label: "log details", value: reasons.join(" ") }]),
  ];
};

const credsText = (creds: NonNullable<InfoAppService["creds"]>): string => {
  if ("engine" in creds) return `engine=${creds.engine} path=${creds.path}`;
  const parts = [`user=${creds.user}`, `database=${creds.database}`, `password=${creds.password}`];
  if (creds.rootPassword !== undefined) parts.push(`root-password=${creds.rootPassword}`);
  return parts.join(" ");
};

const detailList = new Intl.ListFormat("en", { type: "conjunction" });

const listenerText = (authority: ListenerAuthority): string => {
  switch (authority.owner) {
    case "application":
      return `app-owned · sets ${authority.variables.map((variable) => `\`${variable}\``).join(", ")}`;
    case "launcher":
      return `your command must pass \`${authority.setting}\``;
    case "image":
      return `your configuration must set \`${authority.setting}\`${authority.file === undefined ? "" : ` in ${authority.file}`}`;
    default: {
      const unreachable: never = authority;
      return unreachable;
    }
  }
};

const SECRET_SOURCE_TEXT = {
  content: "content",
  file: "a host file",
  environment: "a host variable",
} as const;

const planMetadataFields = (service: InfoAppService): ReadonlyArray<UiField> =>
  [
    ...(service.removedFromLandofile
      ? [{ label: "Landofile", value: "Removed; next whole-app lando start removes any remaining container" }]
      : []),
    ...(service.artifact === undefined
      ? []
      : [
          {
            label: "artifact",
            value:
              service.artifact.kind === "ref"
                ? `${service.artifact.ref}${service.artifact.digest === undefined ? "" : ` (${service.artifact.digest})`}`
                : `build${service.artifact.contentHash === undefined ? "" : ` (${service.artifact.contentHash})`}`,
          },
        ]),
    ...(service.user === undefined ? [] : [{ label: "user", value: service.user }]),
    ...processUserField(service),
    ...projectUserField(service),
    ...(service.secretFiles ?? []).map(({ target, name, source }) => ({
      label: "secret file",
      value: `${target} (${name}, from ${SECRET_SOURCE_TEXT[source]})`,
    })),
    ...(service.listenerAuthority === undefined
      ? []
      : [{ label: "listener", value: listenerText(service.listenerAuthority) }]),
  ].map((field) => ({ ...field, value: escapeDiagnosticText(field.value) }));

const processUserField = (service: InfoAppService): Array<{ label: string; value: string }> => {
  const processUser = service.processUser;
  if (processUser === undefined) return [];
  switch (processUser.source) {
    case "project-user":
      return [{ label: "process user", value: `${processUser.user} (project user)` }];
    case "user":
      return [{ label: "process user", value: `${processUser.user} (user)` }];
    case "image":
      return [{ label: "process user", value: "image default" }];
    default:
      return processUser satisfies never;
  }
};

/**
 * Reports a realized project user, and the reason for its absence when the
 * absence is actionable. Routine not-applicable cases stay out of the row.
 */
const projectUserField = (service: InfoAppService): Array<{ label: string; value: string }> => {
  const projectUser = service.projectUser;
  if (projectUser !== undefined)
    return [
      {
        label: "project user",
        value: `${projectUser.name} (${projectUser.uid}:${projectUser.gid})`,
      },
    ];
  const explanation = service.projectUserExplanation;
  if (explanation === undefined) return [];
  if (!explanation.explicit && explanation.state !== "provider-unsupported") return [];
  return [{ label: "project user", value: explanation.detail }];
};

/** One pointer to the JSON contract for the details the summary leaves out. */
const jsonDetailsNote = (hasLogSources: boolean, hasStorage: boolean): string => {
  const details = [
    ...(hasLogSources ? ["log paths", "strategies"] : []),
    ...(hasStorage ? ["mount sources"] : []),
  ];
  return `Run \`lando info --format=json\` for ${detailList.format(details)}.`;
};

const exitNote = ({ exitCode, oomKilled, stop }: InfoAppService): string =>
  exitedByFailure({ exitCode, oomKilled, stopSignal: stop?.signal }) ? ` (exit code ${exitCode})` : "";

const PARKED_NOTE = "own process not running; `lando start` runs it";

export const buildInfoSummary = (result: InfoAppResult, showOpenHint = true): UiDocument => {
  const hostProxy = result.hostProxy;
  const projectFiles = fileSyncSection(result.fileSync);
  const rows: UiRow[] = result.services.map((service) => {
    const remedy = storageRemedy(service);
    return {
      label: service.service,
      tone: service.health?.state === "unhealthy" ? "warn" : infoStatusTone(service.status),
      value: service.parked === true ? `${service.status}, parked` : `${service.status}${exitNote(service)}`,
      fieldLayout: "aligned",
      fields: [
        ...(service.parked === true ? [{ label: "parked", value: PARKED_NOTE }] : []),
        { label: "type", value: service.type },
        { label: "provider", value: service.provider },
        ...planMetadataFields(service),
        ...probeFields(service),
        ...stopFields(service),
        ...restartFields(service),
        ...(service.url === undefined || service.url === hostAddressValue(service)
          ? []
          : [{ label: "URL", value: service.url }]),
        ...addressFields(service),
        ...storageFields(service),
        ...homeFields(service),
        ...(service.logSources === undefined ? [] : logSourceFields(service.logSources)),
        ...(service.creds === undefined ? [] : [{ label: "creds", value: credsText(service.creds) }]),
        ...createConfigFields(service),
      ],
      ...(remedy === undefined ? {} : { remedy }),
    };
  });
  const hasLogSources = result.services.some((service) => (service.logSources?.length ?? 0) > 0);
  const hasStorage = result.services.some((service) => (service.mounts?.length ?? 0) > 0);
  const hasPatterns = result.services.some((service) =>
    service.routes.some((route) => route.hostMatch === "pattern"),
  );
  const serviceNotes = [
    ...(rows.length === 0 ? ["No services are defined for this app."] : []),
    ...(hasLogSources || hasStorage ? [jsonDetailsNote(hasLogSources, hasStorage)] : []),
    ...(hasPatterns && showOpenHint ? [ROUTE_PATTERN_OPEN_NOTE] : []),
  ];
  const agentEnvSection =
    result.agentEnv === undefined
      ? []
      : [
          uiSection("Agent env", [
            uiRows([
              {
                label: "forwarding",
                tone: (result.agentEnv.enabled ? "ok" : "skipped") as UiTone,
                value: result.agentEnv.enabled ? "enabled" : "disabled",
                fieldLayout: "aligned",
                fields: [
                  {
                    label: "forwarded",
                    value:
                      result.agentEnv.forwarded.length === 0
                        ? "(none)"
                        : result.agentEnv.forwarded.join(", "),
                  },
                ],
              },
            ]),
          ]),
        ];
  return {
    title: "App info",
    subtitle:
      result.dataName === undefined
        ? result.app
        : `${result.app}\nData name: ${escapeDiagnosticText(result.dataName)}`,
    tone: result.services.length === 0 ? "info" : worstUiTone(rows.map((row) => row.tone ?? "info")),
    sections: [
      uiSection("Services", [
        ...(rows.length === 0 ? [] : [uiRows(rows)]),
        ...(serviceNotes.length === 0 ? [] : [uiList(serviceNotes, { style: "bullet" })]),
      ]),
      ...pagesSection(result.pages),
      ...(projectFiles === undefined ? [] : [projectFiles]),
      ...(hostProxy?.runLando.availability !== "unavailable"
        ? []
        : [
            uiSection("Host proxy", [
              uiRows([
                {
                  label: "runLando",
                  tone: "skipped" as const,
                  value: hostProxy.runLando.availability,
                  fieldLayout: "aligned",
                  fields:
                    hostProxy.runLando.reason === undefined
                      ? []
                      : [{ label: "reason", value: hostProxy.runLando.reason }],
                },
              ]),
            ]),
          ]),
      ...agentEnvSection,
    ],
    ...countFooter(rows.length, "service"),
  };
};

/** The pages `lando open <name>` opens, with the address each opens now. */
const pagesSection = (pages: InfoAppResult["pages"]): ReadonlyArray<UiSection> =>
  pages === undefined || pages.length === 0
    ? []
    : [
        uiSection("Pages", [
          uiRows(
            pages.map(({ name, url }) => ({
              label: name,
              tone: url === undefined ? "skipped" : "ok",
              value: url === undefined ? "not available" : escapeDiagnosticText(url),
              ...(url === undefined ? {} : { href: url }),
            })),
          ),
        ]),
      ];

const pageLines = (pages: InfoAppResult["pages"]): ReadonlyArray<string> =>
  (pages ?? []).map(
    ({ name, url }) => `page\t${name}\t${url === undefined ? "-" : escapeDiagnosticText(url)}`,
  );

const agentEnvLines = (result: InfoAppResult): ReadonlyArray<string> => {
  if (result.agentEnv === undefined) return [];
  const forwarded = result.agentEnv.forwarded.length === 0 ? "(none)" : result.agentEnv.forwarded.join(", ");
  return [`agent-env\t${result.agentEnv.enabled ? "enabled" : "disabled"}\t${forwarded}`];
};

const hostProxyLines = (result: InfoAppResult): ReadonlyArray<string> => {
  const hostProxy = result.hostProxy;
  if (hostProxy?.runLando.availability !== "unavailable") return [];
  const reason = hostProxy.runLando.reason === undefined ? "" : `\t${hostProxy.runLando.reason}`;
  return [`host-proxy\trunLando\t${hostProxy.runLando.availability}${reason}`];
};

export const renderInfoAppResult = (
  result: InfoAppResult,
  ctx?: RenderContext,
  showOpenHint = true,
): string => {
  const rendered = renderUiResult(buildInfoSummary(result, showOpenHint), ctx, () =>
    renderPlainInfoAppResult(result),
  );
  const output =
    result.appliedStateIssue !== undefined
      ? `${rendered}\n\nApplied state: unknown. ${escapeDiagnosticText(result.appliedStateIssue.message)} ${escapeDiagnosticText(result.appliedStateIssue.remediation)}`
      : rendered;
  return contextAllowsHyperlinks(ctx)
    ? linkKnownHttpUrls(output, unambiguousHostHttpUrls(result.services))
    : output;
};

const renderPlainInfoAppResult = (result: InfoAppResult): string => {
  const extra = [
    ...(result.dataName === undefined ? [] : [`data-name\t${escapeDiagnosticText(result.dataName)}`]),
    ...pageLines(result.pages),
    ...plainFileSyncLines(result.fileSync),
    ...hostProxyLines(result),
    ...agentEnvLines(result),
  ];
  if (result.services.length === 0) return [`${result.app}`, "(no services)", ...extra].join("\n");
  const rows = result.services.flatMap((service) => {
    const base = `${service.service}\t${service.status}${exitNote(service)}\t${hostAddressValue(service)}\t${appNetworkText(service) || "-"}`;
    const logRows = (service.logSources ?? []).map((source) => {
      const reason = source.reason === undefined ? "" : `\t${source.reason}`;
      const location = source.strategy === "console" ? `console/${source.stream}` : source.path;
      return `${service.service}\tlog-source\t${source.id}\t${location}\t${source.strategy}\t${source.availability}${reason}`;
    });
    const credsRows =
      service.creds === undefined ? [] : [`${service.service}\tcreds\t${credsText(service.creds)}`];
    const parkedRows =
      service.parked === true ? [`${escapeDiagnosticText(service.service)}\tparked\t${PARKED_NOTE}`] : [];
    const homeRows = homeFields(service).map(
      (field) => `${escapeDiagnosticText(service.service)}\t${field.label}\t${field.value}`,
    );
    const metadataRows = planMetadataFields(service).map(
      (field) => `${escapeDiagnosticText(service.service)}\t${field.label}\t${field.value}`,
    );
    const observed = [...probeFields(service), ...stopFields(service), ...restartFields(service)].map(
      (field) => `${escapeDiagnosticText(service.service)}\t${field.label}\t${field.value}`,
    );
    const createRows = createConfigFields(service).map(
      (field) => `${escapeDiagnosticText(service.service)}\t${field.label}\t${field.value}`,
    );
    const urlRows = service.url === undefined ? [] : [`${service.service}\turl\t${service.url}`];
    return [
      base,
      ...parkedRows,
      ...plainRoutePatternRows(service),
      ...urlRows,
      ...metadataRows,
      ...observed,
      ...plainStorageRows(service),
      ...homeRows,
      ...logRows,
      ...credsRows,
      ...createRows,
    ];
  });
  return [`app\t${result.app}`, "service\tstate\tHost\tApp Network", ...rows, ...extra].join("\n");
};
