// Serve the *built* Vercel function's web handlers (GET/POST/...) over node:http.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
const [fnFile, adaptersFile] = process.argv.slice(2);
const mod = await import(pathToFileURL(fnFile).href);
const { toNodeListener } = await import(pathToFileURL(adaptersFile).href);
const listener = toNodeListener((req) => mod[req.method](req));
createServer(listener).listen(3999, "127.0.0.1", () => console.log("ready"));
