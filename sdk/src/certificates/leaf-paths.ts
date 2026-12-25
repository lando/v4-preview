/** Container directory where the certs feature binds each service's leaf pair. */
export const SERVICE_LEAF_CERTIFICATE_DIR = "/etc/lando/certs/leaf" as const;

/**
 * Container paths the certs feature binds for a service's leaf pair. Encoding the service name
 * keeps every name inside the leaf directory and distinct from its siblings.
 */
export const serviceLeafCertificatePaths = (
  serviceName: string,
): {
  readonly certPath: string;
  readonly keyPath: string;
} => {
  const file = encodeURIComponent(serviceName).replaceAll(".", "%2E");
  return {
    certPath: `${SERVICE_LEAF_CERTIFICATE_DIR}/${file}.crt`,
    keyPath: `${SERVICE_LEAF_CERTIFICATE_DIR}/${file}.key`,
  };
};
