// Bundles the browser viewer (src/viewer) together with the shared engine (src/shared).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "viewer");
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { app: join(root, "src", "viewer", "main.ts"), login: join(root, "src", "viewer", "login.ts"), styles: join(root, "src", "viewer", "styles.css") },
  bundle: true,
  format: "esm",
  target: "es2022",
  sourcemap: true,
  outdir: out,
  logLevel: "warning",
});
for (const page of ["index.html", "login.html"]) cpSync(join(root, "src", "viewer", page), join(out, page));
console.log("viewer built ->", out);
