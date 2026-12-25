import { writeFileSync } from "node:fs";

writeFileSync("dist.txt", "built before the server started\n");
console.log("prepared dist.txt");
