/** 產生可直接部署的靜態網站到 dist/；加上 --serve 會順便在本機開起來 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.web.json")], { stdio: "inherit" });
for (const f of ["index.html", "style.css"]) cpSync(join(root, "web", f), join(dist, f));

const order = ["成績單", "九九乘法表", "質數", "計數器", "動物園", "彩色花", "猜數字"];
const rank = (name: string) => (order.indexOf(name) + 1 || order.length + 1);
const examples = readdirSync(join(root, "examples"))
  .filter((f) => f.normalize("NFC").endsWith(".墨"))
  .map((f) => ({ name: f.normalize("NFC").slice(0, -2), code: readFileSync(join(root, "examples", f), "utf8") }))
  .sort((a, b) => rank(a.name) - rank(b.name));
writeFileSync(join(dist, "examples.json"), JSON.stringify(examples));
console.log(`已建置到 ${dist}`);

if (process.argv.includes("--serve")) {
  const types: Record<string, string> = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json" };
  const port = Number(process.env.PORT ?? 5173);
  createServer((req, res) => {
    let path: string;
    try {
      path = normalize(join(dist, decodeURIComponent(new URL(req.url!, "http://localhost").pathname)));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (path === dist + sep) path = join(dist, "index.html");
    if (!path.startsWith(dist + sep)) { res.writeHead(403).end(); return; }
    try {
      const body = readFileSync(path);
      res.writeHead(200, { "content-type": `${types[extname(path)] ?? "application/octet-stream"}; charset=utf-8` }).end(body);
    } catch {
      res.writeHead(404).end("找不到");
    }
  }).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}`));
}
