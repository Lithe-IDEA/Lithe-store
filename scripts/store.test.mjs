import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { END, START, categoryOf, renderOverview, renderReadme, systemsOf, truncate } from "./render-readme.mjs";
import {
  addVersion, discoverPlugins, isOrganizationEntry, platformsForAsset, trackEntry, trackIndex, trackingBranch,
  unlistedPluginRepositories, versionFromRelease,
} from "./track-releases.mjs";
import {
  checkManifest, formatIndex, iconProblem, inspectArchive, readPackageManifests, releaseTagConvention, splitReleaseTag, validateEntry,
  validateIndex, verifyArchives, verifyIcons,
} from "./validate-index.mjs";
import { validateRecommendations } from "./validate-recommendations.mjs";

// Fixtures are copied from the plugin contract (Lithe-core-rust shared/plugins/contract/v1/fixtures/marketplace)
// so this validator reports the same code as Lithe's Rust Core for each case.
const fixtureIndex = JSON.parse(readFileSync(new URL("./fixtures/index.json", import.meta.url)));
const invalidCases = JSON.parse(readFileSync(new URL("./fixtures/invalid-index-entries.json", import.meta.url))).cases;
const validEntry = () => structuredClone(fixtureIndex.plugins[0]);

// Another plugin of the fixture's repository, released under its own tag prefix.
function siblingEntry(id, prefix) {
  const entry = { ...validEntry(), id };
  for (const version of entry.versions) {
    for (const download of version.downloads) {
      download.downloadURL = download.downloadURL.replace(`/download/v${version.version}/`, `/download/${prefix}${version.version}/`);
    }
  }
  return entry;
}

function applyEdits(entry, edits) {
  for (const { op, path, value } of edits) {
    const keys = path.split("/").slice(1);
    const last = keys.pop();
    const parent = keys.reduce((node, key) => node[key], entry);
    if (op === "remove") delete parent[last];
    else parent[last] = value;
  }
  return entry;
}

function codeOf(entry) {
  try {
    validateEntry(entry);
    return "ok";
  } catch (error) {
    return error.code;
  }
}

test("the fixture entry is a valid community listing", () => {
  assert.equal(codeOf(validEntry()), "ok");
});

for (const { name, edits, expectedCode } of invalidCases) {
  test(`rejects: ${name}`, () => {
    assert.equal(codeOf(applyEdits(validEntry(), edits)), expectedCode);
  });
}

function capabilityEntry() {
  const entry = validEntry();
  entry.versions = [entry.versions[1]];
  entry.versions[0].requires = { buildSystems: 0 };
  return entry;
}

// Manifest fragments cover publishing metadata; Core owns full declarative validation.
function manifestFor(entry) {
  const version = entry.versions[0];
  return {
    schemaVersion: 0,
    id: entry.id,
    version: version.version,
    pluginAPIVersion: version.pluginAPIVersion,
    requires: structuredClone(version.requires),
    vendor: { signatureRequirement: "none" },
  };
}

// These bytes represent manifest data only. The injected reader never invokes unzip.
function releaseFixture(entry, manifests) {
  const assets = manifests.map((manifest, position) => ({
    name: `fixture-${position === 0 ? "darwin-arm64" : "windows-x64"}.zip`,
    browser_download_url: `${entry.repository}/releases/download/v2.0.0/fixture-${position === 0 ? "darwin-arm64" : "windows-x64"}.zip`,
    bytes: Buffer.from(JSON.stringify(manifest)),
  }));
  return {
    release: { published_at: "2026-10-18T00:00:00Z", assets },
    downloadArchive: async (url) => {
      const asset = assets.find((candidate) => candidate.browser_download_url === url);
      assert.ok(asset, `unexpected fixture download: ${url}`);
      return asset.bytes;
    },
    readManifests: (bytes, pluginID) => {
      assert.equal(pluginID, entry.id);
      return { manifests: [JSON.parse(bytes.toString())], unsafe: [] };
    },
  };
}

test("requires is a non-empty capability map that accepts future capability IDs and versions", () => {
  const entry = capabilityEntry();
  assert.equal(codeOf(entry), "ok");
  entry.versions[0].requires = { futureFeature: 99 };
  assert.equal(codeOf(entry), "ok");
  delete entry.versions[0].requires;
  assert.equal(codeOf(entry), "plugin.index.invalid");
  for (const requires of [null, {}, [], "buildSystems", { buildSystems: -1 },
    { buildSystems: 1.5 }, { buildSystems: "1" }, { buildSystems: true }, { "build-systems": 0 },
    { BuildSystems: 0 }, { "1buildSystems": 0 }, { ["a".repeat(65)]: 0 }]) {
    entry.versions[0].requires = requires;
    assert.equal(codeOf(entry), "plugin.index.invalid", JSON.stringify(requires));
  }
  entry.versions[0].requires = { ["a".repeat(64)]: 0 };
  assert.equal(codeOf(entry), "ok");
});

test("an index version may name a plugin API no host runs yet, but not a malformed one", () => {
  const entry = capabilityEntry();
  // Core reports such a version as unavailable, not as an invalid entry.
  entry.versions[0].pluginAPIVersion = 99;
  assert.equal(codeOf(entry), "ok");
  for (const api of [-1, 1.5, "0", null]) {
    entry.versions[0].pluginAPIVersion = api;
    assert.equal(codeOf(entry), "plugin.index.invalid", JSON.stringify(api));
  }
  delete entry.versions[0].pluginAPIVersion;
  assert.equal(codeOf(entry), "plugin.index.invalid");
});

test("package and index requirements agree regardless of key order", () => {
  const entry = capabilityEntry();
  const version = entry.versions[0];
  version.requires = { settings: 0, buildSystems: 0 };
  const manifest = { ...manifestFor(entry), requires: { buildSystems: 0, settings: 0 } };
  assert.deepEqual(checkManifest([manifest], entry, version), []);
  for (const requires of [{ buildSystems: 1, settings: 0 }, { buildSystems: 0 },
    { buildSystems: 0, settings: 0, futureFeature: 0 }]) {
    assert.match(checkManifest([{ ...manifest, requires }], entry, version).join(), /requires != index requires/);
  }
  delete manifest.requires;
  assert.match(checkManifest([manifest], entry, version).join(), /must list the capabilities/);
});

test("package checks retain identity, format, API and community trust checks", () => {
  const entry = capabilityEntry();
  const version = entry.versions[0];
  const manifest = manifestFor(entry);
  assert.deepEqual(checkManifest([manifest], entry, version), []);
  for (const [edit, expected] of [
    [{ id: "io.example.other" }, /plugin\.package\.mismatch/],
    [{ version: "9.0.0" }, /plugin\.package\.mismatch/],
    [{ schemaVersion: 2 }, /plugin\.schema\.unsupported/],
    [{ pluginAPIVersion: 3 }, /plugin\.api\.unsupported/],
    [{ vendor: { signatureRequirement: "publisherPackage" } }, /signatureRequirement/],
  ]) {
    assert.match(checkManifest([{ ...manifest, ...edit }], entry, version).join(), expected);
  }
  // A package Lithe refuses is never listed, even when the index entry agrees with it.
  const future = capabilityEntry();
  future.versions[0].pluginAPIVersion = 1;
  assert.match(checkManifest([manifestFor(future)], future, future.versions[0]).join(), /plugin\.api\.unsupported/);
});

test("release tracking copies requires and normalizes its key order", { timeout: 5_000 }, async () => {
  const entry = capabilityEntry();
  const manifest = { ...manifestFor(entry), requires: { settings: 0, buildSystems: 0 } };
  const fixture = releaseFixture(entry, [manifest, { ...manifest, requires: { buildSystems: 0, settings: 0 } }]);
  const result = await versionFromRelease(entry, fixture.release, fixture);
  assert.equal(result.problems, undefined);
  assert.deepEqual(result.version.requires, { buildSystems: 0, settings: 0 });
  assert.deepEqual(Object.keys(result.version.requires), ["buildSystems", "settings"]);
  assert.equal(result.version.pluginAPIVersion, 0);
  assert.equal(result.version.downloads.length, 2);
  assert.equal(result.version.downloads[0].sha256, createHash("sha256").update(fixture.release.assets[0].bytes).digest("hex"));
});

test("release tracking rejects malformed or conflicting requirements across platforms", { timeout: 5_000 }, async () => {
  const entry = capabilityEntry();
  const manifest = manifestFor(entry);
  const missing = { ...manifest };
  delete missing.requires;
  for (const [other, expected] of [
    [{ ...manifest, requires: { buildSystems: 1 } }, /disagree.*requires/],
    [{ ...manifest, requires: { buildSystems: 0, settings: 0 } }, /disagree.*requires/],
    [{ ...manifest, requires: {} }, /non-empty/],
    [missing, /must list the capabilities/],
    [{ ...manifest, version: "3.0.0" }, /disagree.*version/],
    [{ ...manifest, pluginAPIVersion: 1 }, /plugin\.api\.unsupported/],
  ]) {
    const fixture = releaseFixture(entry, [manifest, other]);
    const result = await versionFromRelease(entry, fixture.release, fixture);
    assert.equal(result.version, undefined);
    assert.match(result.problems.join(), expected);
  }
});

// Organization discovery fixtures: GitHub responses are plain objects, and each
// archive's bytes are its plugin.json text, so no test touches the network or unzip.
const REPOSITORIES_PATH = "orgs/Lithe-IDEA/repos?type=public&per_page=100&page=1";
const ZIG_ID = "io.github.lithe-idea.zig-support";

function organizationRepository(name, overrides = {}) {
  return {
    name,
    full_name: `Lithe-IDEA/${name}`,
    html_url: `https://github.com/Lithe-IDEA/${name}`,
    private: false,
    archived: false,
    fork: false,
    description: "Zig language support for Lithe",
    license: { spdx_id: "Apache-2.0" },
    topics: ["language", "zig"],
    ...overrides,
  };
}

function organizationRelease(repository, version, overrides = {}) {
  const name = `zig-support-${version}-darwin.zip`;
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: "2026-11-01T00:00:00Z",
    assets: [{ name, browser_download_url: `${repository.html_url}/releases/download/v${version}/${name}` }],
    ...overrides,
  };
}

function zigManifest(version) {
  return {
    schemaVersion: 0,
    id: ZIG_ID,
    displayName: "Zig Support",
    version,
    pluginAPIVersion: 0,
    requires: { languageServers: 0, languages: 0 },
    vendor: { displayName: "Lithe Community", signatureRequirement: "none" },
  };
}

function organizationFixture(responses, manifestsByURL) {
  const downloads = [];
  return {
    downloads,
    request: async (path) => {
      assert.ok(Object.hasOwn(responses, path), `unexpected GitHub request: ${path}`);
      return structuredClone(responses[path]);
    },
    downloadArchive: async (url) => {
      assert.ok(Object.hasOwn(manifestsByURL, url), `unexpected download: ${url}`);
      downloads.push(url);
      return Buffer.from(JSON.stringify(manifestsByURL[url]));
    },
    readManifests: (bytes, pluginID) => {
      const manifest = JSON.parse(bytes.toString());
      return { manifests: pluginID === undefined || manifest.id === pluginID ? [manifest] : [], unsafe: [] };
    },
  };
}

function zigOrganization() {
  const repository = organizationRepository("lithe-plugin-zig");
  const releases = [
    organizationRelease(repository, "1.2.0", { prerelease: true }),
    organizationRelease(repository, "1.1.0"),
    organizationRelease(repository, "1.0.0"),
  ];
  const manifestsByURL = Object.fromEntries(releases.map((release) =>
    [release.assets[0].browser_download_url, zigManifest(release.tag_name.slice(1))]));
  const fixture = organizationFixture({
    [REPOSITORIES_PATH]: [repository, organizationRepository("lithe-plugin-docs")],
    "repos/Lithe-IDEA/lithe-plugin-zig/releases?per_page=100": releases,
  }, manifestsByURL);
  return { releases, fixture };
}

test("organization discovery considers only active, unlisted lithe-plugin- repositories", () => {
  const index = { schemaVersion: 0, plugins: [{ ...validEntry(), repository: "https://github.com/Lithe-IDEA/Lithe-Plugin-Listed" }] };
  const names = unlistedPluginRepositories([
    organizationRepository("lithe-plugin-zig"),
    organizationRepository("lithe-plugin-docs"),
    organizationRepository("lithe-plugin-listed"),
    organizationRepository("lithe-plugin-old", { archived: true }),
    organizationRepository("lithe-plugin-copy", { fork: true }),
    organizationRepository("lithe-plugin-secret", { private: true }),
    organizationRepository("Lithe-store"),
  ], index).map((repository) => repository.name);
  assert.deepEqual(names, ["lithe-plugin-zig"]);
});

test("organization discovery lists a new plugin with its stable releases", { timeout: 5_000 }, async () => {
  const { releases, fixture } = zigOrganization();
  const index = { schemaVersion: 0, plugins: [validEntry(), siblingEntry("org.example.zig-tools", "tools-v")] };
  const result = await discoverPlugins(index, fixture);

  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.newPlugins, [ZIG_ID]);
  assert.deepEqual(result.added, [`${ZIG_ID}@1.1.0 (v1.1.0) [new plugin]`, `${ZIG_ID}@1.0.0 (v1.0.0) [new plugin]`]);
  assert.deepEqual(index.plugins.map((entry) => entry.id), ["io.example.zig-support", ZIG_ID, "org.example.zig-tools"]);
  const { versions, ...metadata } = index.plugins[1];
  assert.deepEqual(metadata, {
    id: ZIG_ID,
    name: "Zig Support",
    author: "Lithe Community",
    repository: "https://github.com/Lithe-IDEA/lithe-plugin-zig",
    homepage: "https://github.com/Lithe-IDEA/lithe-plugin-zig#readme",
    description: "Zig language support for Lithe",
    tags: ["language", "zig"],
    license: "Apache-2.0",
  });
  assert.deepEqual(versions.map((version) => version.version), ["1.1.0", "1.0.0"]);
  assert.deepEqual(validateIndex(index), []);
  // The draft and its first version share one download; the pre-release is never fetched.
  assert.deepEqual(fixture.downloads, [releases[1], releases[2]].map((release) => release.assets[0].browser_download_url));
});

test("organization discovery keeps only the plugin named by --plugin", { timeout: 5_000 }, async () => {
  const other = zigOrganization();
  const otherIndex = { schemaVersion: 0, plugins: [validEntry()] };
  const skippedRun = await discoverPlugins(otherIndex, { ...other.fixture, onlyPlugin: "io.example.other" });
  assert.deepEqual(skippedRun.added, []);
  assert.equal(otherIndex.plugins.length, 1);

  const named = zigOrganization();
  const namedIndex = { schemaVersion: 0, plugins: [validEntry()] };
  const namedRun = await discoverPlugins(namedIndex, { ...named.fixture, onlyPlugin: ZIG_ID });
  assert.deepEqual(namedRun.newPlugins, [ZIG_ID]);
});

test("organization discovery skips repositories that cannot be listed yet", { timeout: 5_000 }, async () => {
  const preview = organizationRepository("lithe-plugin-preview");
  const unlicensed = organizationRepository("lithe-plugin-unlicensed", { license: { spdx_id: "NOASSERTION" } });
  const undescribed = organizationRepository("lithe-plugin-undescribed", { description: null });
  const copy = organizationRepository("lithe-plugin-copy");
  const copyRelease = organizationRelease(copy, "1.0.0");
  const anonymous = organizationRepository("lithe-plugin-anonymous");
  const anonymousRelease = organizationRelease(anonymous, "1.0.0");
  const official = organizationRepository("lithe-plugin-official");
  const officialRelease = organizationRelease(official, "1.0.0");
  const fixture = organizationFixture({
    [REPOSITORIES_PATH]: [preview, unlicensed, undescribed, copy, anonymous, official],
    "repos/Lithe-IDEA/lithe-plugin-preview/releases?per_page=100": [organizationRelease(preview, "0.1.0", { prerelease: true })],
    "repos/Lithe-IDEA/lithe-plugin-unlicensed/releases?per_page=100": [organizationRelease(unlicensed, "1.0.0")],
    "repos/Lithe-IDEA/lithe-plugin-undescribed/releases?per_page=100": [organizationRelease(undescribed, "1.0.0")],
    "repos/Lithe-IDEA/lithe-plugin-copy/releases?per_page=100": [copyRelease],
    "repos/Lithe-IDEA/lithe-plugin-anonymous/releases?per_page=100": [anonymousRelease],
    "repos/Lithe-IDEA/lithe-plugin-official/releases?per_page=100": [officialRelease],
  }, {
    [copyRelease.assets[0].browser_download_url]: { ...zigManifest("1.0.0"), id: "io.example.zig-support" },
    [anonymousRelease.assets[0].browser_download_url]: { ...zigManifest("1.0.0"), id: "io.github.lithe-idea.anonymous", vendor: { signatureRequirement: "none" } },
    [officialRelease.assets[0].browser_download_url]: { ...zigManifest("1.0.0"), id: "dev.lithe.official" },
  });
  const index = { schemaVersion: 0, plugins: [validEntry()] };
  const result = await discoverPlugins(index, fixture);

  assert.deepEqual(result.added, []);
  assert.deepEqual(result.newPlugins, []);
  assert.equal(index.plugins.length, 1);
  const log = result.skipped.join("\n");
  assert.match(log, /lithe-plugin-preview: no stable release/);
  assert.match(log, /lithe-plugin-unlicensed: GitHub detects no license/);
  assert.match(log, /lithe-plugin-undescribed: the repository has no description/);
  assert.match(log, /lithe-plugin-copy: io\.example\.zig-support is already listed for https:\/\/github\.com\/example\/lithe-zig/);
  // A drafted entry that the index would reject never gains a version, so it is not listed.
  assert.match(log, /io\.github\.lithe-idea\.anonymous.*author/);
  assert.match(log, /dev\.lithe\.official.*officialNamespace/);
  // Metadata problems are found before any archive is downloaded.
  assert.deepEqual(fixture.downloads, [copyRelease, anonymousRelease, officialRelease].map((release) => release.assets[0].browser_download_url));
});

test("plugins whose repository belongs to Lithe-IDEA are organization plugins, in any letter case", () => {
  assert.equal(isOrganizationEntry({ repository: "https://github.com/lithe-idea/lithe-plugin-zig" }), true);
  assert.equal(isOrganizationEntry({ repository: "https://github.com/Lithe-IDEA/lithe-plugin-zig/" }), true);
  assert.equal(isOrganizationEntry(validEntry()), false);
});

// A listed organization plugin and the external fixture plugin, each with one new release.
function scopedTracking() {
  const zigRepository = organizationRepository("lithe-plugin-zig");
  const organizationPluginRelease = organizationRelease(zigRepository, "1.1.0");
  const externalRelease = organizationRelease({ html_url: "https://github.com/example/lithe-zig" }, "9.0.0");
  const organizationEntry = {
    id: ZIG_ID,
    name: "Zig Support",
    author: "Lithe Community",
    repository: zigRepository.html_url,
    description: "Zig language support for Lithe",
    license: "Apache-2.0",
    versions: [],
  };
  const index = { schemaVersion: 0, plugins: [validEntry(), organizationEntry] };
  const fixture = organizationFixture({
    [REPOSITORIES_PATH]: [zigRepository],
    "repos/Lithe-IDEA/lithe-plugin-zig/releases?per_page=100": [organizationPluginRelease],
    "repos/example/lithe-zig/releases?per_page=100": [externalRelease],
  }, {
    [organizationPluginRelease.assets[0].browser_download_url]: zigManifest("1.1.0"),
    [externalRelease.assets[0].browser_download_url]: { ...zigManifest("9.0.0"), id: "io.example.zig-support" },
  });
  const requests = [];
  const request = (path) => {
    requests.push(path);
    return fixture.request(path);
  };
  return { index, archiveIO: { ...fixture, request }, requests };
}

test("targeted scans keep separate PR heads across plugins, full scans and scopes", () => {
  const branches = new Set();
  for (const scope of ["organization", "external"]) {
    const full = trackingBranch(scope, "");
    assert.equal(full, scope === "organization" ? "bot/track-organization-releases" : "bot/track-releases");
    branches.add(full);
    for (const id of ["io.example.one", "io.example.two..lock"]) {
      const branch = trackingBranch(scope, id);
      assert.equal(trackingBranch(scope, id), branch);
      execFileSync("git", ["check-ref-format", "--branch", branch], { timeout: 5_000 });
      branches.add(branch);
    }
  }
  assert.equal(branches.size, 6);
});

test("scoped tracking separates organization plugins from external plugins", { timeout: 5_000 }, async () => {
  const organization = scopedTracking();
  const organizationRun = await trackIndex(organization.index, { ...organization.archiveIO, scope: "organization" });
  assert.deepEqual(organizationRun.skipped, []);
  assert.deepEqual(organizationRun.added, [`${ZIG_ID}@1.1.0 (v1.1.0)`]);
  assert.deepEqual(organization.requests, ["repos/Lithe-IDEA/lithe-plugin-zig/releases?per_page=100", REPOSITORIES_PATH]);

  const external = scopedTracking();
  const externalRun = await trackIndex(external.index, { ...external.archiveIO, scope: "external" });
  assert.deepEqual(externalRun.skipped, []);
  assert.deepEqual(externalRun.added, ["io.example.zig-support@9.0.0 (v9.0.0)"]);
  assert.deepEqual(externalRun.newPlugins, []);
  // The external pass never scans the organization, so it cannot list a plugin for the first time.
  assert.deepEqual(external.requests, ["repos/example/lithe-zig/releases?per_page=100"]);

  const unscoped = scopedTracking();
  const unscopedRun = await trackIndex(unscoped.index, unscoped.archiveIO);
  assert.deepEqual(unscopedRun.added, ["io.example.zig-support@9.0.0 (v9.0.0)", `${ZIG_ID}@1.1.0 (v1.1.0)`]);
});

// Two plugins published from one repository, each under its own tag prefix.
const SHARED_REPOSITORY = "https://github.com/Lithe-IDEA/lithe-ai-plugins";
const CODEX_ID = "io.github.lithe-idea.codex";
const CLAUDE_CODE_ID = "io.github.lithe-idea.claude-code";

function sharedRelease(prefix, name, version) {
  const asset = `${name}-${version}-darwin.zip`;
  return {
    tag_name: `${prefix}${version}`,
    draft: false,
    prerelease: false,
    published_at: "2026-11-02T00:00:00Z",
    assets: [{ name: asset, browser_download_url: `${SHARED_REPOSITORY}/releases/download/${prefix}${version}/${asset}` }],
  };
}

function sharedEntry(id, prefix, name) {
  return {
    id,
    name,
    author: "Lithe Community",
    repository: SHARED_REPOSITORY,
    description: `${name} for Lithe`,
    license: "MIT",
    versions: [{
      version: "0.1.0",
      pluginAPIVersion: 0,
      requires: { languageServers: 0, languages: 0 },
      releaseDate: "2026-11-01",
      downloads: [{
        platforms: ["darwin-arm64", "darwin-x64"],
        downloadURL: sharedRelease(prefix, name, "0.1.0").assets[0].browser_download_url,
        sha256: "0".repeat(64),
      }],
    }],
  };
}

test("plugins sharing a repository each track only the releases with their own tag prefix", { timeout: 5_000 }, async () => {
  const releases = [
    sharedRelease("codex-v", "codex", "0.3.0"),
    sharedRelease("codex-v", "codex", "0.2.0"),
    sharedRelease("claude-code-v", "claude-code", "0.2.0"),
    { ...sharedRelease("", "latest", "1.0.0"), tag_name: "latest" },
    sharedRelease("other-v", "other", "1.0.0"),
    sharedRelease("claude-code-v", "claude-code", "0.1.0"),
    sharedRelease("codex-v", "codex", "0.1.0"),
  ];
  const url = (release) => release.assets[0].browser_download_url;
  const index = {
    schemaVersion: 0,
    plugins: [sharedEntry(CLAUDE_CODE_ID, "claude-code-v", "claude-code"), sharedEntry(CODEX_ID, "codex-v", "codex")],
  };
  const fixture = organizationFixture({
    [REPOSITORIES_PATH]: [],
    "repos/Lithe-IDEA/lithe-ai-plugins/releases?per_page=100": releases,
  }, {
    // A plugin.json version that differs from the tag is refused, not listed under either.
    [url(releases[0])]: { ...zigManifest("0.3.1"), id: CODEX_ID },
    [url(releases[1])]: { ...zigManifest("0.2.0"), id: CODEX_ID },
    [url(releases[2])]: { ...zigManifest("0.2.0"), id: CLAUDE_CODE_ID },
  });
  const result = await trackIndex(index, { ...fixture, scope: "organization" });

  assert.deepEqual(result.added, [`${CLAUDE_CODE_ID}@0.2.0 (claude-code-v0.2.0)`, `${CODEX_ID}@0.2.0 (codex-v0.2.0)`]);
  // The sibling's releases are neither downloaded nor reported.
  assert.deepEqual(fixture.downloads, [url(releases[2]), url(releases[0]), url(releases[1])]);
  assert.equal(result.skipped.length, 5);
  const log = result.skipped.join("\n");
  assert.match(log, new RegExp(`${CODEX_ID} codex-v0\\.3\\.0: .*release tag \`codex-v0\\.3\\.0\` must be <prefix>0\\.3\\.1`));
  for (const id of [CLAUDE_CODE_ID, CODEX_ID]) {
    assert.match(log, new RegExp(`${id} latest: the tag must be <prefix>MAJOR\\.MINOR\\.PATCH`));
    assert.match(log, new RegExp(`${id} other-v1\\.0\\.0: the tag prefix \`other-v\``));
  }
  assert.deepEqual(index.plugins.map((entry) => entry.versions.map((version) => version.version)), [["0.2.0", "0.1.0"], ["0.2.0", "0.1.0"]]);
  assert.deepEqual(validateIndex(index), []);
});

test("an entry without versions keeps the tag prefix of the first release it adds", { timeout: 5_000 }, async () => {
  const entry = { ...sharedEntry(CODEX_ID, "codex-v", "codex"), versions: [] };
  const releases = [sharedRelease("codex-v", "codex", "0.2.0"), sharedRelease("v", "codex", "0.1.0")];
  const fixture = organizationFixture({}, { [releases[0].assets[0].browser_download_url]: { ...zigManifest("0.2.0"), id: CODEX_ID } });
  const result = await trackEntry(entry, releases, fixture);
  assert.deepEqual(result.added, [`${CODEX_ID}@0.2.0 (codex-v0.2.0)`]);
  assert.deepEqual(result.skipped, [`${CODEX_ID} v0.1.0: the tag prefix \`v\` is not \`codex-v\` of the listed versions`]);
  assert.deepEqual(releaseTagConvention(entry), { prefix: "codex-v" });
});

test("archive verification rechecks changed manifest expectations for the same URL and hash", { timeout: 5_000 }, async () => {
  const entry = capabilityEntry();
  const manifest = manifestFor(entry);
  const bytes = Buffer.from(JSON.stringify(manifest));
  for (const download of entry.versions[0].downloads) download.sha256 = createHash("sha256").update(bytes).digest("hex");
  const index = { schemaVersion: 0, plugins: [entry] };
  let downloadCount = 0;
  const dependencies = {
    download: async () => { downloadCount += 1; return bytes; },
    readManifests: () => ({ manifests: [manifest], unsafe: [] }),
    log: () => {},
  };
  assert.deepEqual(await verifyArchives(index, structuredClone(index), dependencies), []);
  assert.equal(downloadCount, 0);
  for (const editBase of [
    (oldEntry) => { oldEntry.versions[0].requires = { buildSystems: 1 }; },
    (oldEntry) => { oldEntry.versions[0].pluginAPIVersion = 1; },
    (oldEntry) => { oldEntry.versions[0].version = "1.0.0"; },
    (oldEntry) => { oldEntry.id = "io.example.other"; },
  ]) {
    const base = structuredClone(index);
    editBase(base.plugins[0]);
    downloadCount = 0;
    assert.deepEqual(await verifyArchives(index, base, dependencies), []);
    assert.equal(downloadCount, entry.versions[0].downloads.length);
  }
  const changed = structuredClone(index);
  changed.plugins[0].versions[0].requires = { buildSystems: 1 };
  assert.match((await verifyArchives(changed, index, dependencies)).join(), /requires != index requires/);
});

test("archive verification warns once per tool and OS when a package adds unsupported scan targets", { timeout: 5_000 }, async () => {
  const entry = capabilityEntry();
  const version = entry.versions[0];
  version.requires = { toolDefinitions: 0, toolchainProviders: 0, backend: 0 };
  const manifest = {
    ...manifestFor(entry),
    toolDefinitions: [
      // A fallback command and a platform-specific environment variable do not replace missing scans.
      { id: "sdk", discovery: [{ platforms: ["macos"] }], executables: [
        { kind: "command", command: "sdk" },
        { kind: "environment", platforms: ["windows"], variable: "SDK_HOME", path: "bin/sdk.exe" },
      ] },
      { id: "portable", discovery: [{ pattern: "portable-*" }] },
      { id: "external" },
      { id: "shell", executables: [
        { kind: "command", command: "tool", platforms: ["linux", "macos"] },
        { kind: "environment", variable: "TOOL_HOME", path: "tool.exe", platforms: ["windows"] },
      ] },
    ],
    toolchainProviders: [{ id: "lookup", tools: ["external"] }],
  };
  const fixture = releaseFixture(entry, [manifest]);
  const [archive] = version.downloads;
  version.downloads = [archive];
  archive.downloadURL = fixture.release.assets[0].browser_download_url;
  archive.sha256 = createHash("sha256").update(fixture.release.assets[0].bytes).digest("hex");
  const index = { schemaVersion: 0, plugins: [entry] };
  const base = structuredClone(index);
  assert.deepEqual(validateIndex(base), []);
  const lines = [];
  const io = {
    download: fixture.downloadArchive, readManifests: fixture.readManifests, log: (line) => lines.push(line),
  };
  assert.deepEqual(await verifyArchives(index, undefined, io), []);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^verified /);
  lines.length = 0;
  archive.platforms.push("windows-x64", "windows-arm64", "linux-x64");
  assert.deepEqual(await verifyArchives(index, base, io), []);
  const warnings = lines.filter((line) => line.startsWith("warning:"));
  assert.equal(warnings.length, 2);
  for (const os of ["windows", "linux"]) {
    assert.ok(warnings.some((line) => line.includes(entry.id) && line.endsWith(`tool "sdk" has no discovery rule for ${os}`)));
  }
  const reordered = structuredClone(index);
  reordered.plugins[0].versions[0].downloads[0].platforms.reverse();
  lines.length = 0;
  assert.deepEqual(await verifyArchives(index, reordered, io), []);
  assert.deepEqual(lines, []);
  const broken = structuredClone(index);
  broken.plugins[0].versions[0].requires = { backend: 0 };
  assert.match((await verifyArchives(broken, undefined, io)).join(), /requires != index requires/);
  assert.deepEqual(lines, []);
});

test("archive verification compares requires by value and checks hashes before manifests", { timeout: 5_000 }, async () => {
  const entry = capabilityEntry();
  entry.versions[0].requires = { settings: 0, buildSystems: 0 };
  const index = { schemaVersion: 0, plugins: [entry] };
  const base = structuredClone(index);
  base.plugins[0].versions[0].requires = { buildSystems: 0, settings: 0 };
  const forbidden = () => { assert.fail("unchanged archives must not be downloaded or inspected"); };
  assert.deepEqual(await verifyArchives(index, base, { download: forbidden, readManifests: forbidden }), []);
  const problems = await verifyArchives(index, undefined, {
    download: async () => Buffer.from("wrong checksum"),
    readManifests: forbidden,
  });
  assert.equal(problems.length, entry.versions[0].downloads.length);
  assert.ok(problems.every((problem) => problem.includes("plugin.archive.checksumMismatch")));
});

test("only a new or changed icon is downloaded, and it must be an SVG Lithe draws", { timeout: 5_000 }, async () => {
  const path = '<path d="M0 0h1v1z"/></svg>';
  for (const [text, expected] of [
    [`<svg viewBox="0 0 1 1">${path}`, null],
    [`\uFEFF<?xml version="1.0"?>\n<!-- no <!DOCTYPE> --><svg>${path}`, null],
    [`<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg>${path}`, /DOCTYPE/],
    ["\x89PNG\r\n", /not an SVG/],
    ["<svg><style>path{}</style></svg>", /<style>/],
    ['<svg><path style="fill:red"/></svg>', /style attributes/],
    [`<svg>${" ".repeat(256 * 1024)}</svg>`, /larger than 256 KiB/],
  ]) {
    const problem = iconProblem(Buffer.from(text));
    if (expected) assert.match(problem, expected);
    else assert.equal(problem, null);
  }

  const base = { schemaVersion: 0, plugins: [validEntry()] };
  const index = structuredClone(base);
  const download = async (url) => { assert.equal(url, index.plugins[0].icon); return Buffer.from("PNG"); };
  assert.deepEqual(await verifyIcons(index, base, { download: () => assert.fail("unchanged icon") }), []);
  index.plugins[0].icon += "?changed";
  const problems = await verifyIcons(index, base, { download });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /not an SVG/);
  assert.equal((await verifyIcons(index, undefined, { download })).length, 1);
  assert.match((await verifyIcons(index, base, { download: async () => { throw new Error("HTTP 404"); } })).join(), /HTTP 404/);
});

test("the published index is valid", () => {
  const index = JSON.parse(readFileSync(new URL("../lithe-plugin-index.json", import.meta.url)));
  assert.deepEqual(validateIndex(index), []);
});

test("the published index is canonically formatted", () => {
  const text = readFileSync(new URL("../lithe-plugin-index.json", import.meta.url), "utf8");
  assert.equal(text, formatIndex(JSON.parse(text)));
});

test("formatting keeps plain arrays inline and round-trips", () => {
  const text = formatIndex(fixtureIndex);
  assert.deepEqual(JSON.parse(text), fixtureIndex);
  assert.match(text, /"platforms": \["darwin-arm64"\]/);
  assert.match(text, /"tags": \["Language", "zig"\]/);
  assert.equal(formatIndex({ schemaVersion: 0, plugins: [] }), '{\n  "schemaVersion": 0,\n  "plugins": []\n}\n');
});

test("duplicate ids and unsorted plugins fail the store policy", () => {
  const second = siblingEntry("io.example.another", "another-v");
  assert.match(validateIndex({ schemaVersion: 0, plugins: [validEntry(), validEntry()] }).join("\n"), /plugin\.index\.duplicate/);
  assert.match(validateIndex({ schemaVersion: 0, plugins: [validEntry(), second] }).join("\n"), /sorted by id/);
  assert.deepEqual(validateIndex({ schemaVersion: 0, plugins: [second, validEntry()] }), []);
});

test("release tags split into one prefix and the version they end with, as Lithe's Core splits them", () => {
  assert.deepEqual(splitReleaseTag("v1.2.0"), { prefix: "v", version: "1.2.0" });
  assert.deepEqual(splitReleaseTag("codex-v0.10.2"), { prefix: "codex-v", version: "0.10.2" });
  assert.deepEqual(splitReleaseTag("1.2.0"), { prefix: "", version: "1.2.0" });
  // The major number takes every digit, so a prefix never ends in a digit.
  assert.deepEqual(splitReleaseTag("a12.3.4"), { prefix: "a", version: "12.3.4" });
  for (const tag of ["x1.2.3.4", "1.2.3.4", "v1.2.0-beta.1", "v9", "v1.2", "latest", "", undefined]) {
    assert.equal(splitReleaseTag(tag), null, String(tag));
  }
});

test("every listing uses one release tag prefix of its own, ending in the listed version", () => {
  const index = (...plugins) => ({ schemaVersion: 0, plugins });
  assert.deepEqual(releaseTagConvention(validEntry()), { prefix: "v" });

  const mismatched = validEntry();
  mismatched.versions[0].downloads[0].downloadURL = mismatched.versions[0].downloads[0].downloadURL.replace("/v1.9.0/", "/v1.9.1/");
  assert.match(validateIndex(index(mismatched)).join(), /store policy: 1\.9\.0: release tag `v1\.9\.1` must be <prefix>1\.9\.0/);

  const mixed = validEntry();
  mixed.versions[0].downloads[0].downloadURL = mixed.versions[0].downloads[0].downloadURL.replace("/v1.9.0/", "/zig-v1.9.0/");
  assert.match(validateIndex(index(mixed)).join(), /store policy: 2\.0\.0: release tag `v2\.0\.0` does not use the prefix `zig-v`/);

  // Lithe derives no prefix from a percent-encoded tag, so the store refuses it.
  const encoded = validEntry();
  encoded.versions[0].downloads[0].downloadURL = encoded.versions[0].downloads[0].downloadURL.replace("/v1.9.0/", "/v%31.9.0/");
  assert.match(validateIndex(index(encoded)).join(), /store policy: 1\.9\.0: release tag `v%31\.9\.0`/);

  // Repository names compare in any letter case, like download URLs.
  const sameClaim = siblingEntry("io.example.another", "v");
  sameClaim.repository = "https://github.com/Example/Lithe-Zig";
  assert.match(validateIndex(index(sameClaim, validEntry())).join(),
    /plugins\[1\] \(io\.example\.zig-support\): store policy: io\.example\.another already uses release tag prefix `v`/);
  assert.deepEqual(validateIndex(index(siblingEntry("io.example.another", ""), validEntry())), []);
});

test("a wrong schema version or extra root field is refused", () => {
  for (const schemaVersion of [1, 2, "0", undefined]) {
    assert.match(validateIndex({ schemaVersion, plugins: [] }).join(), /plugin\.index\.schemaUnsupported/);
  }
  assert.deepEqual(validateIndex({ schemaVersion: 0, plugins: [] }), []);
  assert.notDeepEqual(validateIndex({ schemaVersion: 0, plugins: [], extra: true }), []);
});

test("asset names map to platforms", () => {
  assert.deepEqual(platformsForAsset("zig-2.0.0-darwin-arm64.zip"), ["darwin-arm64"]);
  assert.deepEqual(platformsForAsset("zig-2.0.0-windows-x64.zip"), ["windows-x64"]);
  assert.deepEqual(platformsForAsset("zig-2.0.0-darwin.zip"), ["darwin-arm64", "darwin-x64"]);
  assert.equal(platformsForAsset("zig-2.0.0.tar.gz"), null);
  assert.equal(platformsForAsset("source.zip"), null);
});

test("new versions are kept newest first and replace the same version", () => {
  const entry = validEntry();
  addVersion(entry, { ...entry.versions[0], version: "10.0.0" });
  addVersion(entry, { ...entry.versions[0], version: "1.10.0" });
  assert.deepEqual(entry.versions.map((version) => version.version), ["10.0.0", "2.0.0", "1.10.0", "1.9.0"]);
});

test("archives must hold one matching community plugin.json", () => {
  const workDir = mkdtempSync(join(tmpdir(), "lithe-store-test-"));
  try {
    const entry = validEntry();
    const version = entry.versions[1];
    const build = (manifest) => {
      const packageDir = join(workDir, "pkg", entry.id);
      rmSync(join(workDir, "pkg"), { recursive: true, force: true });
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "plugin.json"), JSON.stringify(manifest));
      const archive = join(workDir, "plugin.zip");
      rmSync(archive, { force: true });
      execFileSync("zip", ["-qr", archive, entry.id], { cwd: join(workDir, "pkg") });
      return archive;
    };
    const manifest = {
      schemaVersion: 0, id: entry.id, version: version.version, pluginAPIVersion: 0,
      requires: structuredClone(version.requires), vendor: { signatureRequirement: "none" },
    };
    assert.deepEqual(inspectArchive(build(manifest), entry, version), []);
    assert.match(inspectArchive(build({ ...manifest, version: "9.9.9" }), entry, version).join(), /plugin\.package\.mismatch/);
    assert.match(
      inspectArchive(build({ ...manifest, vendor: { signatureRequirement: "publisherPackage" } }), entry, version).join(),
      /signatureRequirement/,
    );
    assert.match(inspectArchive(build({ ...manifest, id: "io.other" }), entry, version).join(), /exactly one plugin\.json/);
    // Without an ID (an unlisted plugin) every manifest that declares one is returned.
    assert.deepEqual(readPackageManifests(build({ ...manifest, id: "io.other" })).manifests.map((found) => found.id), ["io.other"]);
    assert.deepEqual(readPackageManifests(build({ version: "1.0.0" })).manifests, []);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});


test("a member name that unzip would read as an option is unsafe and never opened", () => {
  const work = mkdtempSync(join(tmpdir(), "lithe-store-test-"));
  try {
    mkdirSync(join(work, "-x"));
    writeFileSync(join(work, "-x", "plugin.json"), JSON.stringify({ id: "io.github.alice.zig" }));
    execFileSync("zip", ["-q", "-r", "plugin.zip", "./-x"], { cwd: work });
    const { manifests, unsafe } = readPackageManifests(join(work, "plugin.zip"));
    assert.deepEqual(manifests, []);
    assert.ok(unsafe.includes("-x/plugin.json"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the overview renders one escaped card per plugin with a default icon", () => {
  const entry = validEntry();
  delete entry.icon;
  entry.name = "<Zig>";
  const html = renderOverview({ schemaVersion: 0, plugins: [entry] });
  assert.match(html, /&lt;Zig&gt;/);
  assert.match(html, /assets\/plugin-default\.svg/);
  assert.equal(html.match(/<td /g).length, 2, "the last row is padded to two columns");
  assert.ok(html.startsWith(START) && html.endsWith(END));
});

test("overview helpers derive category, systems and truncated text", () => {
  assert.equal(categoryOf({ tags: ["go", "language"] }), "语言支持");
  assert.equal(categoryOf({ tags: ["vcs", "svn"] }), "版本控制");
  assert.equal(categoryOf({ tags: ["misc"] }), "其他");
  const version = { downloads: [{ platforms: ["windows-x64"] }, { platforms: ["darwin-arm64", "darwin-x64"] }] };
  assert.deepEqual(systemsOf(version), ["macOS", "Windows"]);
  assert.equal(truncate("abcdef", 3), "abc…");
  assert.equal(truncate("abc", 3), "abc");
});

test("rendering refuses a README without the overview markers", () => {
  assert.throws(() => renderReadme("# Lithe Store\n", { plugins: [] }), /markers/);
});

test("recommendations validation accepts store catalog and rejects contract/policy errors", () => {
  const realIndex = JSON.parse(readFileSync(new URL("../lithe-plugin-index.json", import.meta.url)));
  const realRecommendations = JSON.parse(
    readFileSync(new URL("../lithe-plugin-recommendations.json", import.meta.url)),
  );
  assert.deepEqual(validateRecommendations(realRecommendations, realIndex), []);

  const index = {
    schemaVersion: 0,
    plugins: [{ id: "io.example.a" }, { id: "io.example.b" }],
  };
  assert.deepEqual(
    validateRecommendations(
      {
        schemaVersion: 0,
        recommendations: [
          { pluginID: "io.example.a", markers: ["a.toml"], coveredBy: ["io.example.b"] },
          { pluginID: "io.example.b", extensions: ["b"] },
        ],
      },
      index,
    ),
    [],
  );

  assert.match(
    validateRecommendations(
      { schemaVersion: 0, recommendations: [{ pluginID: "io.example.unknown", markers: ["x"] }] },
      index,
    ).join(),
    /unknown pluginID/,
  );
  assert.match(
    validateRecommendations(
      {
        schemaVersion: 0,
        recommendations: [
          { pluginID: "io.example.a", markers: ["a"] },
          { pluginID: "io.example.a", extensions: ["a"] },
        ],
      },
      index,
    ).join(),
    /plugin\.recommendations\.duplicate/,
  );
  assert.match(
    validateRecommendations(
      {
        schemaVersion: 0,
        recommendations: [{ pluginID: "io.example.a", markers: ["a"], coveredBy: ["io.example.a"] }],
      },
      index,
    ).join(),
    /coveredBy/,
  );
  assert.match(
    validateRecommendations(
      { schemaVersion: 0, recommendations: [{ pluginID: "io.example.a", markers: ["../a"] }] },
      index,
    ).join(),
    /markers/,
  );
  assert.match(
    validateRecommendations(
      { schemaVersion: 0, recommendations: [{ pluginID: "io.example.a", extensions: [".a"] }] },
      index,
    ).join(),
    /extensions/,
  );
  assert.match(
    validateRecommendations(
      { schemaVersion: 0, recommendations: [{ pluginID: "io.example.a" }] },
      index,
    ).join(),
    /marker or extension/,
  );
  assert.match(
    validateRecommendations(
      {
        schemaVersion: 0,
        recommendations: [
          { pluginID: "io.example.b", markers: ["b"] },
          { pluginID: "io.example.a", markers: ["a"] },
        ],
      },
      index,
    ).join(),
    /sorted/,
  );
});
