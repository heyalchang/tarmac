#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { createLaunchdApp } from "./launchd.js";
const port = parseInt(process.env.PORT || "9111", 10);
const app = createLaunchdApp();
app.get("/health", (c) => c.json({ status: "ok" }));
serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, () => {
    console.log(`tarmac listening on http://localhost:${port}`);
});
//# sourceMappingURL=index.js.map