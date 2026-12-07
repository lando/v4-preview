import { defineLandofile } from "@lando/sdk";
import { appName } from "fixture-exports";

export default defineLandofile({
  name: appName,
  primary: "web",
  services: {
    web: {
      type: "node:22",
    },
  },
});
