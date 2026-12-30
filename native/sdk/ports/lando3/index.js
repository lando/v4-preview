({ executable }) => {
  if (!executable.runningAsLando) return { status: "pass", runtimeStatus: "skipped" };
  switch (executable.candidate) {
    case "missing":
      return { status: "pass", runtimeStatus: "no-lando-on-path" };
    case "ambiguous":
      return { status: "pass", runtimeStatus: "unverified" };
    case "found":
      if (executable.same === undefined) return { status: "pass", runtimeStatus: "unverified" };
      if (executable.same) return { status: "pass", runtimeStatus: "same-executable" };
      return {
        status: "pass",
        runtimeStatus: "potential-shadow",
        advice: "A different `lando` is on PATH. Put the Lando 4 executable first on PATH and use an explicit executable path for Lando 3.",
      };
  }
};
