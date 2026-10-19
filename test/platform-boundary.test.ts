import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function typeScriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await typeScriptFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(fullPath);
  }
  return files;
}

test("platform boundary:app/core/http/routes 不反向依赖 Node 适配层", async () => {
  const files = [
    path.join(root, "src/app.ts"),
    ...await typeScriptFiles(path.join(root, "src/core")),
    ...await typeScriptFiles(path.join(root, "src/http")),
    ...await typeScriptFiles(path.join(root, "src/routes")),
  ];
  const forbidden = [
    { label: "node:* import", pattern: /from\s+["']node:/ },
    { label: "Node Buffer", pattern: /\bBuffer\b/ },
    { label: "process.env", pattern: /\bprocess\.env\b/ },
    { label: "document parser", pattern: /from\s+["'](?:mammoth|pdf-parse)["']/ },
    { label: "node adapter import", pattern: /from\s+["'][^"']*(?:\/node\/|\.\.\/node\/)/ },
  ];
  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const rule of forbidden) {
      if (rule.pattern.test(source)) violations.push(`${path.relative(root, file)}: ${rule.label}`);
    }
  }

  assert.deepEqual(violations, []);
});
