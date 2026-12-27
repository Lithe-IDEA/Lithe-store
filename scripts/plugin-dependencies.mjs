#!/usr/bin/env node
// Keeps lithe-plugin-dependencies.json in step with lithe-plugin-index.json: which plugins the
// newest listed version of each plugin depends on, read from its package's plugin.json. Lithe
// shows them before an installation. The index has no field for them because released versions of
// Lithe refuse an index entry with fields they do not know.
//
// Usage: node scripts/plugin-dependencies.mjs
//   Reads the packages of plugins whose newest version is not recorded yet.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compareVersions } from "./track-releases.mjs";
import { checkManifest, readArchiveBytes } from "./validate-index.mjs";

const INDEX_PATH = "lithe-plugin-index.json";
export const LIST_PATH = "lithe-plugin-dependencies.json";
const PLUGIN_ID = /^[a-z0-9.-]+$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_DEPENDENCIES = 32;
const MAX_NAME = 64;

const newestVersion = (entry) =>
  entry.versions.reduce((newest, version) => (compareVersions(version.version, newest.version) > 0 ? version : newest));

const hasOnly = (value, ...fields) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));

/** Problems of the list; Lithe drops an entry that has one. */
export function validateDependencies(list) {
  if (!hasOnly(list, "schemaVersion", "plugins") || list.schemaVersion !== 0 || !Array.isArray(list.plugins)) {
    return ["expected { schemaVersion: 0, plugins: [] }"];
  }
  return list.plugins.flatMap((entry, position) => {
    const label = `plugins[${position}]`;
    if (!hasOnly(entry, "id", "version", "dependencies") || !Array.isArray(entry.dependencies)) {
      return [`${label}: expected { id, version, dependencies: [] }`];
    }
    const problems = [];
    if (!PLUGIN_ID.test(entry.id)) problems.push(`${label}: \`id\` is not a plugin ID`);
    if (!VERSION.test(entry.version)) problems.push(`${label}: \`version\` must be MAJOR.MINOR.PATCH`);
    if (position > 0 && !(list.plugins[position - 1].id < entry.id)) problems.push(`${label}: sort plugins by unique \`id\``);
    if (entry.dependencies.length > MAX_DEPENDENCIES) problems.push(`${label}: more than ${MAX_DEPENDENCIES} dependencies`);
    if (!entry.dependencies.every((dependency) => hasOnly(dependency, "id", "name")
      && PLUGIN_ID.test(dependency.id) && typeof dependency.name === "string"
      && dependency.name.trim() !== "" && [...dependency.name].length <= MAX_NAME && !/\p{Cc}/u.test(dependency.name))) {
      problems.push(`${label}: a dependency is { id, name } with a plugin ID and a short name`);
    }
    return problems;
  });
}

/** The plugins a manifest extends, each once and sorted by ID. */
export function dependenciesOf(manifest) {
  const providers = new Map((manifest.pluginExtensions?.extensions ?? []).map(({ provider }) => [provider.id, provider.name]));
  return [...providers].map(([id, name]) => ({ id, name })).sort((left, right) => (left.id < right.id ? -1 : 1));
}

async function download(url) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function readEntry(entry, version, { downloadArchive, readManifests }) {
  // Every package of a version comes from one plugin.json, so one of them tells.
  const [archive] = version.downloads;
  const bytes = await downloadArchive(archive.downloadURL);
  if (createHash("sha256").update(bytes).digest("hex") !== archive.sha256) throw new Error("the archive does not match its checksum");
  const { manifests } = readManifests(bytes, entry.id);
  const problems = checkManifest(manifests, entry, version);
  const read = { id: entry.id, version: version.version, dependencies: problems.length > 0 ? [] : dependenciesOf(manifests[0]) };
  if (problems.length === 0) problems.push(...validateDependencies({ schemaVersion: 0, plugins: [read] }));
  if (problems.length > 0) throw new Error(problems.join("; "));
  return read;
}

/**
 * The list for `index`. A package is only read when the list does not record its version yet; one
 * that cannot be read is reported and keeps its previous entry, so the next run tries again.
 */
export async function refreshDependencies(list, index, {
  downloadArchive = download, readManifests = readArchiveBytes, report = (line) => console.warn(line),
} = {}) {
  const known = new Map(list.plugins.map((entry) => [entry.id, entry]));
  const plugins = await Promise.all(index.plugins.map(async (entry) => {
    const version = newestVersion(entry);
    const previous = known.get(entry.id);
    if (previous?.version === version.version) return previous;
    try {
      return await readEntry(entry, version, { downloadArchive, readManifests });
    } catch (error) {
      report(`Dependencies of ${entry.id} ${version.version} skipped: ${error.message}`);
      return previous;
    }
  }));
  return { schemaVersion: 0, plugins: plugins.filter(Boolean).sort((left, right) => (left.id < right.id ? -1 : 1)) };
}

export const formatDependencies = (list) => `${JSON.stringify(list, null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(LIST_PATH, formatDependencies(await refreshDependencies(read(LIST_PATH), read(INDEX_PATH))));
}
