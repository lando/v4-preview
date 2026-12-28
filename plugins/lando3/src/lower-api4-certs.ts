import { posix } from "node:path";
import { serviceLeafCertificatePaths } from "@lando/sdk/certificates";
import type { ClaimCursor } from "./claims.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asStringArray,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";

const LEGACY_CERT = "/etc/lando/certs/cert.crt";
const LEGACY_KEY = "/etc/lando/certs/cert.key";
const mentionsLegacyPath = (value: unknown): boolean =>
  typeof value === "string"
    ? value.includes(LEGACY_CERT) || value.includes(LEGACY_KEY)
    : Array.isArray(value)
      ? value.some(mentionsLegacyPath)
      : hasPlainObjectPrototype(value) && Object.values(value).some(mentionsLegacyPath);

export const lowerApi4Certs = (
  cursor: ClaimCursor,
  { serviceName, inherited }: Pick<ServiceLoweringContext, "serviceName" | "inherited">,
  service: V4Wire,
): LoweringPatch => {
  const path = ["certs"];
  const value = cursor.take(path);
  if (service.type === "l337") {
    return {
      patch: {},
      diagnostics:
        value === undefined
          ? []
          : [
              cursor.dropTree(
                path,
                "Bare Lando 3 l337 services did not install generated certificates.",
                "Use a Lando 4 type: lando service with tls.cert: true if it needs a generated certificate.",
              ),
            ],
    };
  }
  if (value === false) return { patch: { tls: { cert: false } }, diagnostics: [] };
  // The file that defines the service already holds the default, or the owner's change to it.
  const patch = value === undefined && inherited !== undefined ? {} : { tls: { cert: true } };
  const reference = [
    ...["command", "entrypoint", "environment", "build", "image"].map((key) => [key]),
    ...["command", "entrypoint", "environment", "build"].map((key) => ["overrides", key]),
  ].find(([key = "", setting]) =>
    mentionsLegacyPath(setting === undefined ? service[key] : mapping(service[key])[setting]),
  );
  if (value === undefined && (reference === undefined || mapping(inherited?.tls).cert === false))
    return { patch, diagnostics: [] };
  const defaults = value === undefined || value === true;
  const object = hasPlainObjectPrototype(value) ? value : undefined;
  const authoredCert = typeof value === "string" ? value : object?.cert;
  const certs = defaults ? [LEGACY_CERT] : asStringArray(authoredCert);
  const authoredKey = object?.key;
  const keys = defaults
    ? [LEGACY_KEY]
    : authoredKey === undefined && typeof authoredCert === "string"
      ? [posix.join(posix.dirname(authoredCert), "cert.key")]
      : asStringArray(authoredKey);
  if (!certs?.length || !keys?.length) {
    return {
      patch: {},
      diagnostics: [
        cursor.rejectTree(
          path,
          "Lando 3 certs must name container destinations for its generated certificate and key.",
          "Use certs: true to generate a certificate, or certs: false to disable it.",
        ),
      ],
      blocked: true,
    };
  }
  const { certPath, keyPath } = serviceLeafCertificatePaths(serviceName);
  return {
    patch,
    diagnostics: [
      cursor.reviewTree(
        value === undefined ? (reference ?? path) : path,
        `Lando 3 mounted the generated certificate at ${certs.join(", ")} and key at ${keys.join(", ")} inside the container. Lando 4 uses ${certPath} and ${keyPath}.`,
        "Update the server configuration to use the new paths or read LANDO_SERVICE_CERT and LANDO_SERVICE_KEY.",
      ),
    ],
  };
};
