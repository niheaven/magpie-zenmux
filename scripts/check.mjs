import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));

function modules(dir, extensions = [".mjs"]) {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    return entry.isDirectory()
      ? modules(rel, extensions)
      : extensions.some((extension) => rel.endsWith(extension))
        ? [rel]
        : [];
  });
}

const files = [
  "index.mjs",
  ...["src", "tests", "scripts"].flatMap((dir) => modules(dir)),
  ...modules("ui", [".js", ".mjs"]),
].sort();

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Checked ${files.length} files`);
