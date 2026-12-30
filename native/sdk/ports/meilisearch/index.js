({ name, service }) => {
  const bind = service.environment.MEILI_HTTP_ADDR;
  if (bind !== undefined) {
    const match = /^(?:0\.0\.0\.0|\[::\])?:([0-9]+)$/.exec(bind);
    if (Number(match?.[1]) !== (service.port ?? 7700)) {
      return {
        kind: "failure",
        code: "search-listener",
        message: "MEILI_HTTP_ADDR must listen on the planned HTTP port.",
        remediation: "Use a wildcard address and the service port, or omit MEILI_HTTP_ADDR.",
      };
    }
  }
  return {
    features: ["outside.meilisearch"],
    defaults: { endpoints: [{ name, primary: true, protocol: "http" }] },
  };
};
