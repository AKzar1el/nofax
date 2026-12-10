import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { DEFAULT_TIMEOUT_SECONDS } from "../src/config.mjs";
import { runCli } from "../src/cli.mjs";

const root = new URL("../", import.meta.url);

async function readJson(relativePath) {
  return JSON.parse(await readFile(new URL(relativePath, root), "utf8"));
}

async function listModules(directory) {
  const entries = await readdir(new URL(`${directory}/`, root), { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await listModules(path));
    else if (entry.isFile() && /\.(?:[cm]?js)$/.test(path)) paths.push(path);
  }
  return paths;
}

test("package syntax gate checks every shipped JavaScript module", async () => {
  const { scripts } = await readJson("package.json");
  const commands = new Set(scripts.check.split(/\s*&&\s*/));
  const modules = [...await listModules("bin"), ...await listModules("src")].sort();
  const missing = modules.filter((path) => !commands.has(`node --check ${path}`));
  assert.deepEqual(missing, [], "Every shipped module must be covered by npm run check");
});

test("MCP Registry metadata matches the published package contract", async () => {
  const packageJson = await readJson("package.json");
  const serverJson = await readJson("server.json");
  const [registryPackage] = serverJson.packages;

  assert.equal(packageJson.name, "nofax");
  assert.equal(packageJson.mcpName, serverJson.name);
  assert.equal(serverJson.websiteUrl, "https://tomiseregi.si/projects/nofax");
  assert.equal(packageJson.version, serverJson.version);
  assert.equal(registryPackage.registryType, "npm");
  assert.equal(registryPackage.identifier, packageJson.name);
  assert.equal(registryPackage.version, packageJson.version);
  assert.deepEqual(registryPackage.transport, { type: "stdio" });
  assert.deepEqual(registryPackage.packageArguments, [
    { type: "positional", value: "mcp" },
  ]);
});

test("published package includes the local documentation linked from README", async () => {
  const packageJson = await readJson("package.json");
  const packagedFiles = new Set(packageJson.files);

  for (const path of [
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "docs/architecture.md",
    "docs/remote-mcp.md",
  ]) {
    assert.equal(packagedFiles.has(path), true, `${path} must ship with the npm package`);
  }
});

test("Gemini BeforeTool example allows the full human-decision window", async () => {
  const readme = await readFile(new URL("README.md", root), "utf8");
  const geminiSection = readme.split("### Gemini CLI")[1]?.split("### Pi")[0];
  assert.ok(geminiSection, "Gemini integration example must exist");
  const json = /```json\s*([\s\S]*?)```/.exec(geminiSection)?.[1];
  assert.ok(json, "Gemini hook settings must be valid JSON");
  const settings = JSON.parse(json);
  const hookTimeout = settings.hooks.BeforeTool[0].hooks[0].timeout;
  // Publishing and best-effort confirmation run outside the configured wait.
  const requiredMs = DEFAULT_TIMEOUT_SECONDS * 1000 + 15_000 + 5_000 + 10_000;
  assert.ok(hookTimeout >= requiredMs,
    `Gemini hook must allow at least ${requiredMs} ms, got ${hookTimeout}`);
});

test("hook-config previews match all documented default hook definitions", async () => {
  const readme = (await readFile(new URL("README.md", root), "utf8")).replace(/\r\n/g, "\n");
  for (const [adapter, heading] of [
    ["claude", "Claude Code"], ["codex", "Codex"], ["gemini", "Gemini CLI"]
  ]) {
    const section = readme.split(`### ${heading}\n`)[1]?.split("\n### ")[0];
    assert.ok(section, `Missing ${heading} integration section`);
    const json = /```json\s*([\s\S]*?)```/.exec(section)?.[1];
    assert.ok(json, `Missing ${heading} hook JSON example`);
    let stdout = "";
    let stderr = "";
    assert.equal(await runCli(["hook-config", adapter], {
      stdout: { write: (text) => { stdout += text; } },
      stderr: { write: (text) => { stderr += text; } },
      loadConfigImpl: async () => ({
        version: 1, server: "https://ntfy.sh",
        topic: "nofax_abcdefghijklmnopqrstuvwxyzABCDEF",
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS
      })
    }), 0, stderr);
    assert.deepEqual(JSON.parse(stdout), JSON.parse(json));
    assert.equal(stderr, "");
  }
});

test("mode documentation distinguishes local and remote capabilities without stale version labels", async () => {
  for (const path of ["README.md", "docs/architecture.md", "docs/remote-mcp.md"]) {
    const text = await readFile(new URL(path, root), "utf8");
    assert.match(text, /Local Nofax/, `${path} must identify the local mode`);
    assert.match(text, /Remote Worker/, `${path} must identify the remote mode`);
    assert.doesNotMatch(text, /(?:\b(?:Local )?Nofax|\b(?:Remote|Cloudflare) Worker)\s+`?\d+\.\d+\b/i,
      `${path} must not hard-code a product version in a mode label`);
  }
});
