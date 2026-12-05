// Runs the skill on a computer or Android box at home (Node 20+), for when
// YouTube refuses streams to cloud servers. Put it behind an HTTPS tunnel and
// set PUBLIC_URL to the tunnel's address:
//   STREAM_SECRET=... PUBLIC_URL=https://xxxx.trycloudflare.com node src/server.mjs
import http from "node:http";
import { Readable } from "node:stream";
import app from "./index.mjs";

const port = Number(process.env.PORT || 8080);

http
  .createServer(async (req, res) => {
    try {
      const origin = process.env.PUBLIC_URL || `http://${req.headers.host}`;
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(new URL(req.url, origin), {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]],
        ),
        body: hasBody ? Readable.toWeb(req) : undefined,
        duplex: hasBody ? "half" : undefined,
      });
      const response = await app.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      const body = Readable.fromWeb(response.body);
      res.on("close", () => body.destroy());
      body.pipe(res);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  })
  .listen(port, () => console.log(`Koda Alexa listening on http://localhost:${port}`));
