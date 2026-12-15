const http = require("node:http");
const { Queue } = require("bullmq");

const queue = new Queue("reports", { connection: { url: process.env.REDIS_URL } });

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/") return res.end(JSON.stringify({ ok: true }));
    if (req.method === "GET" && url.pathname === "/reports") {
      return res.end(JSON.stringify(await queue.getJobCounts("waiting", "active", "completed", "failed")));
    }
    if (req.method === "POST" && url.pathname === "/reports") {
      const job = await queue.add("weekly", { to: url.searchParams.get("to") || "team@example.test" });
      res.statusCode = 202;
      return res.end(JSON.stringify({ id: job.id }));
    }
    const match = url.pathname.match(/^\/reports\/(.+)$/);
    if (req.method === "GET" && match) {
      const job = await queue.getJob(match[1]);
      if (!job) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: "not found" }));
      }
      return res.end(JSON.stringify({ id: job.id, state: await job.getState(), result: job.returnvalue }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  })
  .listen(3000, "0.0.0.0");
