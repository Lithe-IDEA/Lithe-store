import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  LIST_PATH, dependenciesOf, formatDependencies, refreshDependencies, validateDependencies,
} from "./plugin-dependencies.mjs";

const charts = { id: "io.example.charts", name: "Charts" };
const tables = { id: "io.example.tables", name: "Tables" };
const extending = (...providers) => ({ extensions: providers.map((provider, i) => ({ point: `p${i}`, version: 1, provider })) });

function plugin(id, ...versions) {
  return {
    id,
    versions: versions.map((version) => ({
      version,
      pluginAPIVersion: 0,
      requires: { languages: 0 },
      downloads: [{
        platforms: ["darwin-arm64"],
        downloadURL: `https://example.com/${id}/${version}`,
        sha256: createHash("sha256").update(`https://example.com/${id}/${version}`).digest("hex"),
      }],
    })),
  };
}

/** Archive I/O whose archives hold their own address, and whose manifests come from `extensions`. */
function archives(extensions, manifest = {}) {
  const asked = [];
  const reported = [];
  return {
    asked,
    reported,
    downloadArchive: async (url) => {
      asked.push(url);
      return Buffer.from(url);
    },
    readManifests: (bytes, id) => ({
      manifests: [{
        id, schemaVersion: 0, pluginAPIVersion: 0, version: bytes.toString().split("/").at(-1), requires: { languages: 0 },
        vendor: { signatureRequirement: "none" }, pluginExtensions: extensions[id], ...manifest,
      }],
      unsafe: [],
    }),
    report: (line) => reported.push(line),
  };
}

test("the committed list is what Lithe accepts", () => {
  const text = readFileSync(LIST_PATH, "utf8");
  const list = JSON.parse(text);
  assert.deepEqual(validateDependencies(list), []);
  assert.equal(text, formatDependencies(list));
});

test("a plugin that extends two points of another depends on it once", () => {
  assert.deepEqual(dependenciesOf({ pluginExtensions: extending(tables, charts, tables) }), [charts, tables]);
  assert.deepEqual(dependenciesOf({ pluginExtensions: { points: [{ id: "p", version: 1 }] } }), []);
  assert.deepEqual(dependenciesOf({}), []);
});

test("only packages of versions that are not recorded are read", async () => {
  const recorded = { id: "io.example.known", version: "1.0.0", dependencies: [charts] };
  const list = {
    schemaVersion: 0,
    plugins: [recorded, { id: "io.example.old", version: "1.9.0", dependencies: [] }, { id: "io.example.unlisted", version: "1.0.0", dependencies: [] }],
  };
  const index = { plugins: [plugin("io.example.old", "1.9.0", "1.10.0"), plugin("io.example.known", "1.0.0"), plugin("io.example.new", "0.1.0")] };
  const io = archives({ "io.example.old": extending(tables) });
  assert.deepEqual(await refreshDependencies(list, index, io), {
    schemaVersion: 0,
    plugins: [
      recorded,
      { id: "io.example.new", version: "0.1.0", dependencies: [] },
      { id: "io.example.old", version: "1.10.0", dependencies: [tables] },
    ],
  });
  assert.deepEqual(io.asked.sort(), ["https://example.com/io.example.new/0.1.0", "https://example.com/io.example.old/1.10.0"]);
  assert.deepEqual(io.reported, []);
});

test("a package that cannot be trusted keeps what was recorded", async () => {
  const previous = { id: "io.example.themes", version: "1.0.0", dependencies: [charts] };
  const list = { schemaVersion: 0, plugins: [previous] };
  const index = { plugins: [plugin("io.example.themes", "1.1.0")] };
  const extensions = { "io.example.themes": extending(tables) };
  const failing = {
    "a failed download": { ...archives(extensions), downloadArchive: async () => { throw new Error("HTTP 500"); } },
    "other bytes": { ...archives(extensions), downloadArchive: async () => Buffer.from("other") },
    "another version": archives(extensions, { version: "1.2.0" }),
    "a name Lithe refuses": archives({ "io.example.themes": extending({ ...tables, name: "a\nb" }) }),
  };
  for (const [name, io] of Object.entries(failing)) {
    const reported = [];
    assert.deepEqual(await refreshDependencies(list, index, { ...io, report: (line) => reported.push(line) }), list, name);
    assert.equal(reported.length, 1, name);
  }
});

test("a malformed list is refused", () => {
  const entry = { id: "io.example.b", version: "1.0.0", dependencies: [charts] };
  const list = (...plugins) => ({ schemaVersion: 0, plugins });
  assert.deepEqual(validateDependencies(list({ ...entry, id: "io.example.a" }, entry)), []);
  for (const broken of [
    null, { schemaVersion: 1, plugins: [] }, { ...list(), extra: 1 }, list(entry, entry), list(entry, { ...entry, id: "io.example.a" }),
    list({ ...entry, version: "1" }), list({ ...entry, dependencies: [{ id: "io.example.a" }] }),
    list({ ...entry, dependencies: Array(33).fill(charts) }),
  ]) assert.equal(validateDependencies(broken).length, 1, JSON.stringify(broken));
});
