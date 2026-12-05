#!/usr/bin/env node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MIN_NODE_VERSION = "22.22.0";
const PREFERRED_NODE_MAJOR = 24;

function parseNodeVersion(version) {
  const [major = "0", minor = "0", patch = "0"] = version.replace(/^v/, "").split(".");
  return {
    major: Number.parseInt(major, 10) || 0,
    minor: Number.parseInt(minor, 10) || 0,
    patch: Number.parseInt(patch, 10) || 0,
  };
}

function compareNodeVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

if (compareNodeVersions(parseNodeVersion(process.versions.node), parseNodeVersion(MIN_NODE_VERSION)) < 0) {
  const isWindows = process.platform === "win32";
  console.error(`KATIP, Node.js ${MIN_NODE_VERSION} veya üzerini gerektirir (algılanan: ${process.versions.node}).`);
  console.error(isWindows
    ? "Desteklenen bir Node.js sürümünü https://nodejs.org adresinden yükleyin."
    : `Desteklenen bir Node.js sürümüne geçin: nvm install ${PREFERRED_NODE_MAJOR} && nvm use ${PREFERRED_NODE_MAJOR}`);
  console.error("Ardından yerel KATIP deposunda çalıştırın: npm install && npm run build && npm link");
  process.exit(1);
}
const here = import.meta.dirname;

// `--version` needs only package.json; answer it without loading the CLI.
if (process.argv.length === 3 && (process.argv[2] === "--version" || process.argv[2] === "-v")) {
  const { readFileSync } = await import("node:fs");
  console.log(JSON.parse(readFileSync(resolve(here, "..", "package.json"), "utf8")).version);
  process.exit(0);
}

// Enable Node's on-disk V8 bytecode cache after the Node version check and `--version` fast path.
try {
  const nodeModule = await import("node:module");
  nodeModule.enableCompileCache?.();
} catch {
  // Ignore on read-only filesystems or restricted environments.
}

// Pi is a peer dependency, as Pi requires of extension packages, and npm skips
// peers when legacy-peer-deps is on.
try {
  import.meta.resolve("@earendil-works/pi-coding-agent");
  import.meta.resolve("@earendil-works/pi-ai");
} catch {
  console.error("KATIP, Pi çalışma ortamını (@earendil-works/pi-coding-agent) bulamadı; npm, legacy-peer-deps açıkken bu bağımlılığı atlar.");
  console.error("Yerel KATIP deposunda yeniden kurun: npm install --legacy-peer-deps=false && npm run build && npm link");
  process.exit(1);
}

globalThis[Symbol.for("katip.nodeVersionVerified")] = true;
await import(pathToFileURL(resolve(here, "..", "dist", "index.js")).href);
