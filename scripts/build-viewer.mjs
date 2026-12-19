// Bundles the browser viewer (src/viewer) together with the shared engine (src/shared).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "viewer");
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(root, "src", "viewer", "main.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  sourcemap: true,
  outfile: join(out, "app.js"),
  logLevel: "warning",
});
cpSync(join(root, "src", "viewer", "index.html"), join(out, "index.html"));
cpSync(join(root, "src", "viewer", "styles.css"), join(out, "styles.css"));
console.log("viewer built ->", out);
