import { collectProxyCredentialValues } from "@lando/redaction/service";
import { isPublicDefaultCredential, isUsableExactRedactionValue } from "@lando/sdk/secrets";

/** The credentials in these proxy URLs that can be registered without blanking ordinary output. */
export const proxyCredentialRedactions = (urls: ReadonlyArray<string>): ReadonlyArray<string> =>
  collectProxyCredentialValues(urls).filter(
    (value) => isUsableExactRedactionValue(value) && !isPublicDefaultCredential(value),
  );
