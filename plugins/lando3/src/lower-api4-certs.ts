import { posix } from "node:path";
import { serviceLeafCertificatePaths } from "@lando/sdk/certificates";
import type { ClaimCursor } from "./claims.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  asStringArray,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";

export const lowerApi4Certs = (
  cursor: ClaimCursor,
  { serviceName, inherited }: Pick<ServiceLoweringContext, "serviceName" | "inherited">,
  bare: boolean,
): LoweringPatch => {
  const path = ["certs"];
  const value = cursor.take(path);
  if (bare) {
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
  // The file that defines the service already holds the default, or the owner's change to it.
  if (value === undefined)
    return { patch: inherited === undefined ? { tls: { cert: true } } : {}, diagnostics: [] };
  if (typeof value === "boolean") return { patch: { tls: { cert: value } }, diagnostics: [] };
  const object = hasPlainObjectPrototype(value) ? value : undefined;
  const authoredCert = typeof value === "string" ? value : object?.cert;
  const certs = asStringArray(authoredCert);
  const authoredKey = object?.key;
  const keys =
    authoredKey === undefined && typeof authoredCert === "string"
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
    patch: { tls: { cert: true } },
    diagnostics: [
      cursor.reviewTree(
        path,
        `Lando 3 mounted the generated certificate at ${certs.join(", ")} and key at ${keys.join(", ")} inside the container. Lando 4 uses ${certPath} and ${keyPath}.`,
        "Update the server configuration to use the new paths or read LANDO_SERVICE_CERT and LANDO_SERVICE_KEY.",
      ),
    ],
  };
};
