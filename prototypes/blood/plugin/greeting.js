(function register(host, command) {
  if (host.api !== 1 || command !== "demo:greet") throw new Error("Unsupported registration");
  return (name) => {
    if (!name) throw new Error("Missing name");
    return `Hello, ${name}!`;
  };
});
