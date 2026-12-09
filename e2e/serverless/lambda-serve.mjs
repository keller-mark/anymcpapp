// Emulate a Lambda Function URL: HTTP -> payload v2.0 event -> built handler -> HTTP.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
const { handler } = await import(pathToFileURL(process.argv[2]).href);
createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = new URL(req.url, "http://x");
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]));
  const out = await handler({
    version: "2.0", rawPath: url.pathname, rawQueryString: url.search.slice(1), headers,
    requestContext: { domainName: headers.host, http: { method: req.method, path: url.pathname } },
    body: chunks.length ? Buffer.concat(chunks).toString("base64") : undefined, isBase64Encoded: true,
  });
  res.writeHead(out.statusCode, out.headers);
  res.end(out.isBase64Encoded ? Buffer.from(out.body, "base64") : out.body);
}).listen(3998, "127.0.0.1", () => console.log("ready"));
