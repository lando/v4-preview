({ kind, host, service, projectFiles }) => {
  if (kind !== "resolve") return null;
  const [release] = projectFiles;
  const version = release.present ? release.text.trim() || "local" : "unversioned";
  return {
    defaults: {
      environment: {
        RELEASE: version,
        TARGET: `${host.os}-${host.arch}`,
        LISTEN: `${service.port ?? 80}`,
      },
    },
    features: ["release.http"],
  };
};
