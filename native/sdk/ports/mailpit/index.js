({ name, service }) => {
  const bind = (address) => {
    if (typeof address !== "string") return undefined;
    const match = /^(?:0\.0\.0\.0|\[::\])?:([0-9]+)$/.exec(address);
    const port = Number(match?.[1]);
    if (port >= 1 && port <= 65535) return port;
  };
  const port = service.port ?? 1025;
  const smtp = service.environment?.MP_SMTP_BIND_ADDR ?? `0.0.0.0:${port}`;
  const ui = bind(service.environment?.MP_UI_BIND_ADDR ?? "0.0.0.0:8025");
  const refuse = (message) => ({
    kind: "failure",
    code: "mail-listener",
    message,
    remediation: "Use a wildcard address and separate SMTP and HTTP ports.",
  });
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) {
    return {
      kind: "failure",
      code: "mail-name",
      message: "Invalid mail service name.",
      remediation: "Start the service name with a letter, digit or underscore.",
    };
  }
  if (bind(smtp) !== port) return refuse("MP_SMTP_BIND_ADDR must listen on the planned SMTP port.");
  if (!ui || ui === port) return refuse("MP_UI_BIND_ADDR needs a free HTTP port.");
  return {
    features: ["outside.mailpit"],
    defaults: {
      environment: { MP_SMTP_BIND_ADDR: smtp },
      endpoints: [
        { name: "smtp", primary: true, protocol: "tcp" },
        { name: "ui", protocol: "http", port: ui },
      ],
    },
  };
};
