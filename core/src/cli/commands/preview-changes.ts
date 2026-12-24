/** What `lando start|restart|rebuild --dry-run` prints. */
import { replacementReason } from "@lando/engine/operations/apply-outcome-notices";
import type { PreviewAppResult } from "@lando/sdk/app";
import type { PreviewedSecret, PreviewedService, ServiceChangeFact } from "@lando/sdk/schema";
import { type UiDocument, type UiRow, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { uiDocumentResult } from "../renderer-boundary";

type Operation = PreviewAppResult["operation"];

/** Completes "keeps running, unless ...". */
const FACTS = {
  "image-build": "the image that Lando has to build or pull first is different",
  "host-proxy": "its connection to Lando on this machine changes",
  "agent-forwarding": "its SSH or GPG agent connection changes",
  "route-urls": "the app's public URLs change",
  "private-file-copies": "Lando's private copy of a mounted file changes",
  "secret-files": "the value of a secret file changed",
  "other-settings": "its other settings changed",
  "host-port": "the host port Lando chose for it earlier is taken",
} as const satisfies Record<ServiceChangeFact, string>;

const settledAction = (action: "keep" | "start" | "create" | "idle", operation: Operation): string => {
  switch (action) {
    case "keep":
      return "keeps running";
    case "start":
      return operation === "start" ? "starts its existing container" : "restarts its existing container";
    case "create":
      return "gets a new container";
    case "idle":
      return "has no work to do, so it does not run";
    default:
      return action satisfies never;
  }
};

const serviceRow = (entry: PreviewedService, operation: Operation): UiRow => {
  const label = entry.service;
  switch (entry.action) {
    case "keep":
    case "start":
    case "create":
    case "idle":
      return { label, tone: "ok", value: settledAction(entry.action, operation) };
    case "replace": {
      const reason =
        entry.reason === "reconcile"
          ? `because the ${operation} replaces every container it covers`
          : entry.reason === "file-sync"
            ? "because the app's accelerated file sync changed"
            : replacementReason(entry.reason);
      return {
        label,
        tone: "warn",
        value: `is replaced ${reason}`,
        ...(entry.changedSettings === undefined
          ? {}
          : { detail: `Changed since the last start: ${entry.changedSettings.join(", ")}` }),
      };
    }
    case "undecided":
      return {
        label,
        tone: "info",
        value: `${settledAction(entry.otherwise, operation)}, unless ${entry.open.map((fact) => FACTS[fact]).join(", or ")}`,
      };
    case "unknown":
      return { label, tone: "info", value: "unknown, because Lando could not read its container" };
    default:
      return entry satisfies never;
  }
};

const secretSource = ({ source, store }: PreviewedSecret): string => {
  switch (source) {
    case "host-file":
      return "a file on this machine";
    case "host-variable":
      return "a variable on this machine";
    case "store":
      return store === undefined ? "a secret store" : `the ${store} secret store`;
    default:
      return source satisfies never;
  }
};

const secretRow = (secret: PreviewedSecret): UiRow => ({
  label: secret.name,
  tone: secret.status === "available" ? "ok" : secret.status === "missing" ? "warn" : "info",
  value: secret.status === "unchecked" ? "not checked" : secret.status,
  detail: `${secret.needed === "maybe" ? "May be needed" : "Needed"} by ${secret.services.join(", ")}, from ${secretSource(secret)}`,
  ...(secret.remediation === undefined ? {} : { remedy: secret.remediation }),
});

const buildPreviewSummary = (result: PreviewAppResult): UiDocument => ({
  title: `What lando ${result.operation} would do`,
  subtitle: `${result.app}: nothing was changed`,
  tone: result.secrets.some(({ status }) => status === "missing") ? "warn" : "info",
  sections: [
    uiSection("Services", [
      uiRows(
        result.services.map((entry) => serviceRow(entry, result.operation)),
        { empty: "No services." },
      ),
    ]),
    ...(result.imageBuilds.length === 0
      ? []
      : [uiSection("Images Lando builds first", [uiList(result.imageBuilds)])]),
    ...(result.removed.length === 0
      ? []
      : [
          uiSection("Containers removed", [
            uiRows(
              result.removed.map(({ service, earlierApp, observed }) => ({
                label: service,
                value: `${earlierApp === undefined ? "no longer in the app" : `from the app's earlier name, ${earlierApp}`}${observed ? "" : ", if the container still exists"}`,
              })),
            ),
          ]),
        ]),
    ...(result.volumesLeftUnused.length === 0
      ? []
      : [
          uiSection("Data volumes no service uses anymore", [
            uiRows(result.volumesLeftUnused.map((label) => ({ label, value: "Lando keeps its data" }))),
          ]),
        ]),
    ...(result.secrets.length === 0 ? [] : [uiSection("Secrets", [uiRows(result.secrets.map(secretRow))])]),
    ...(result.notes.length === 0
      ? []
      : [uiSection("Not known yet", [uiList(result.notes.map(({ message }) => message))])]),
  ],
});

export const renderPreviewAppResult = (result: PreviewAppResult) =>
  uiDocumentResult(buildPreviewSummary(result), undefined, { leadingNewline: true });
