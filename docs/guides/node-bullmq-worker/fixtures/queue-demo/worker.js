const { Worker } = require("bullmq");

const worker = new Worker(
  "reports",
  async (job) => {
    console.log(`report ${job.id} built for ${job.data.to}`);
    return { sentTo: job.data.to };
  },
  { connection: { url: process.env.REDIS_URL } },
);

process.on("SIGTERM", async () => {
  console.log("stopping after the current job");
  await worker.close();
  process.exit(0);
});
