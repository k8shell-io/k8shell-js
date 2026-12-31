// Copies the API's description from an installation (K8SHELL_URL) to spec/openapi.json.
// With --check it only says whether they differ. Run npm run gen afterwards.

import { readFileSync, writeFileSync } from "node:fs";

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(entries.map(([k, v]) => [k, sorted(v)]));
}

const out = new URL("../spec/openapi.json", import.meta.url);
const url = process.env.K8SHELL_URL;
if (!url) throw new Error("set K8SHELL_URL");
const response = await fetch(`${url.replace(/\/+$/, "")}/api/v1/openapi`);
if (!response.ok) throw new Error(`HTTP ${response.status}`);
const text = `${JSON.stringify(sorted(await response.json()), null, 1)}\n`;
if (!process.argv.includes("--check")) {
  writeFileSync(out, text);
} else if (
  JSON.stringify(sorted(JSON.parse(readFileSync(out, "utf8"))), null, 1) !== text.trimEnd()
) {
  console.error("spec/openapi.json differs from the installation's API");
  process.exitCode = 1;
}
