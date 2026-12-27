import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  MAX_VERSIONS, TOPIC, boundedDownloader, collect, describeChanges, inOwnerNamespace, isBlocked, prune, releaseGroups,
  validateBlocklist, validateUnreviewed,
} from "./collect-unreviewed.mjs";
import { formatIndex } from "./validate-index.mjs";

const NOBODY = { schemaVersion: 0, blocked: [] };
const EMPTY = { schemaVersion: 0, plugins: [] };
const quick = { timeout: 5_000 };

function repository(fullName, overrides = {}) {
  return {
    full_name: fullName,
    html_url: `https://github.com/${fullName}`,
    owner: { login: fullName.split("/")[0] },
    description: "Zig support.",
    license: { spdx_id: "MIT" },
    topics: [TOPIC, "zig"],
    private: false, archived: false, fork: false,
    ...overrides,
  };
}

function release(fullName, tag, overrides = {}) {
  const name = `plugin-${tag}-darwin.zip`;
  const url = `https://github.com/${fullName}/releases/download/${tag}/${name}`;
  return {
    tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-20T00:00:00Z",
    assets: [{ name, browser_download_url: url }], ...overrides,
  };
}

// The archive bytes are the manifest itself, so tests need neither the network nor unzip.
const manifest = (id, version, overrides = {}) => ({
  schemaVersion: 0, id, version, pluginAPIVersion: 0, requires: { languages: 0 }, displayName: "Zig",
  vendor: { displayName: "Lithe", signatureRequirement: "none" }, ...overrides,
});

/** A GitHub made of repositories, their releases and the manifest each archive URL holds. */
function github({ repositories = [], releases = {}, manifests = {}, search, unavailable = [], files = {} }) {
  const downloads = [];
  const requests = [];
  const fileReads = [];
  return {
    downloads,
    fileReads,
    requests,
    io: {
      request: async (path) => {
        requests.push(path);
        if (path.startsWith("search/repositories?")) return search ?? { items: repositories };
        const commits = /^repos\/([^?]+)\/commits\?path=assets&/.exec(path);
        if (commits) return files[commits[1]] ? [{ sha: files[commits[1]].sha }] : [];
        const [, name, rest] = /^repos\/([^/]+\/[^/?]+)(\/releases)?/.exec(path);
        if (unavailable.includes(name.toLowerCase())) throw new Error(`GET ${path}: HTTP 502`);
        if (rest) return releases[name] ?? [];
        const found = repositories.find((candidate) => candidate.full_name.toLowerCase() === name.toLowerCase());
        if (!found) throw new Error(`GET ${path}: HTTP 404`);
        return found;
      },
      downloader: () => async (url) => {
        downloads.push(url);
        const tag = url.split("/").at(-2);
        return Buffer.from(JSON.stringify(manifests[`${url.split("/")[3]}/${url.split("/")[4]}@${tag}`]));
      },
      downloadFile: async (url) => {
        const [, name, sha, path] = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/(.+)$/.exec(url);
        assert.equal(sha, files[name].sha);
        fileReads.push(path);
        const content = files[name][path];
        if (content === undefined) throw new Error("HTTP 404");
        if (content instanceof Error) throw content;
        return Buffer.from(content);
      },
      readManifests: (bytes, id) => {
        const found = JSON.parse(bytes);
        return { manifests: id === undefined || found.id === id ? [found] : [], unsafe: [] };
      },
    },
  };
}

const run = (hub, state = {}) =>
  collect({ index: EMPTY, list: EMPTY, blocklist: NOBODY, ...state }, hub.io);

function zigHub(overrides = {}) {
  return github({
    repositories: [repository("Alice/zig")],
    releases: { "Alice/zig": [release("Alice/zig", "v1.0.0")] },
    manifests: { "Alice/zig@v1.0.0": manifest("io.github.alice.zig", "1.0.0") },
    ...overrides,
  });
}

test("a tagged repository is listed with its owner as the author, whatever the package claims", quick, async () => {
  const { list, skipped } = await run(zigHub());
  assert.deepEqual(skipped, []);
  const [entry] = list.plugins;
  assert.equal(entry.id, "io.github.alice.zig");
  assert.equal(entry.author, "Alice");
  assert.deepEqual(entry.tags, ["zig"]);
  assert.equal(entry.versions[0].version, "1.0.0");
  assert.deepEqual(validateUnreviewed(list, NOBODY), []);
});

test("an ID outside the owner's namespace is refused", quick, async () => {
  for (const id of ["io.github.lithe-idea.java-support", "io.github.alice-fake.zig", "com.example.zig"]) {
    const { list, skipped } = await run(zigHub({ manifests: { "Alice/zig@v1.0.0": manifest(id, "1.0.0") } }));
    assert.deepEqual(list.plugins, [], id);
    assert.match(skipped[0], /must start with io\.github\.alice\./);
  }
  assert.ok(inOwnerNamespace("io.github.alice.zig", "Alice"));
  assert.ok(!inOwnerNamespace("io.github.alice.", "Alice"));
});

test("names that hide or reorder text are refused", quick, async () => {
  for (const displayName of ["Zig\u202Egiz", "Zig\nLithe", "Z".repeat(101)]) {
    const hub = zigHub({ manifests: { "Alice/zig@v1.0.0": manifest("io.github.alice.zig", "1.0.0", { displayName }) } });
    const { list, skipped } = await run(hub);
    assert.deepEqual(list.plugins, []);
    assert.match(skipped[0], /displayName/);
  }
});

test("forks, archived and organization repositories are not collected, nor is one without the topic", quick, async () => {
  const repositories = [
    repository("alice/fork", { fork: true }), repository("alice/old", { archived: true }),
    repository("alice/untagged", { topics: ["zig"] }), repository("Lithe-IDEA/lithe-plugin-zig"),
  ];
  const hub = github({ repositories });
  assert.deepEqual((await run(hub)).list.plugins, []);
  assert.equal(hub.requests.filter((path) => path.includes("/releases")).length, 0);
});

test("the reviewed index and the blocklist both take a plugin off the list", quick, async () => {
  const { list } = await run(zigHub());
  const blockOwner = { schemaVersion: 0, blocked: [{ owner: "ALICE", reason: "malware" }] };
  const blockRepository = { schemaVersion: 0, blocked: [{ repository: "alice/ZIG", reason: "malware" }] };
  assert.deepEqual(prune(list, list, NOBODY).plugins, []);
  for (const blocklist of [blockOwner, blockRepository]) {
    assert.deepEqual(prune(list, EMPTY, blocklist).plugins, []);
    assert.match(validateUnreviewed(list, blocklist)[0], /is blocked/);
    // The topic is still there, and it must not bring the plugin back.
    const hub = zigHub();
    assert.deepEqual((await run(hub, { list, blocklist })).list.plugins, []);
    assert.deepEqual(hub.downloads, []);
  }
  assert.ok(!isBlocked(blockRepository, "alice/zig-two"));
  const reviewed = await run(zigHub(), { index: list, list });
  assert.deepEqual(reviewed.list.plugins, []);
});

test("a reviewed plugin keeps its releases while another plugin of its repository is collected", quick, async () => {
  const name = "alice/tools";
  const hub = github({
    repositories: [repository(name)],
    releases: { [name]: [release(name, "zig-v1.1.0"), release(name, "nim-v0.1.0"), release(name, "zig-v1.0.0")] },
    manifests: {
      [`${name}@zig-v1.0.0`]: manifest("io.github.alice.zig", "1.0.0"),
      [`${name}@zig-v1.1.0`]: manifest("io.github.alice.zig", "1.1.0"),
      [`${name}@nim-v0.1.0`]: manifest("io.github.alice.nim", "0.1.0"),
    },
  });
  const both = await run(hub);
  assert.deepEqual(both.list.plugins.map((entry) => [entry.id, entry.versions.length]),
    [["io.github.alice.nim", 1], ["io.github.alice.zig", 2]]);
  const index = { schemaVersion: 0, plugins: [both.list.plugins[1]] };
  const { list } = await run(hub, { index });
  assert.deepEqual(list.plugins.map((entry) => entry.id), ["io.github.alice.nim"]);
});

test("a second run only downloads new releases, and follows withdrawn ones and new texts", quick, async () => {
  const first = await run(zigHub());
  const hub = zigHub({
    repositories: [repository("Alice/zig", { description: "Zig, faster.", topics: [TOPIC] })],
    releases: { "Alice/zig": [release("Alice/zig", "v1.1.0"), release("Alice/zig", "v1.0.0")] },
    manifests: { "Alice/zig@v1.1.0": manifest("io.github.alice.zig", "1.1.0") },
  });
  const second = await run(hub, { list: first.list });
  assert.equal(hub.downloads.length, 1);
  assert.deepEqual(second.list.plugins[0].versions.map((version) => version.version), ["1.1.0", "1.0.0"]);
  assert.equal(second.list.plugins[0].description, "Zig, faster.");
  assert.equal("tags" in second.list.plugins[0], false);
  assert.deepEqual(describeChanges(first.list, second.list), ["+ io.github.alice.zig@1.1.0"]);

  const withdrawn = await run(zigHub({
    releases: { "Alice/zig": [release("Alice/zig", "v1.1.0", { prerelease: true }), release("Alice/zig", "v1.0.0")] },
  }), { list: second.list });
  assert.deepEqual(describeChanges(second.list, withdrawn.list), ["- io.github.alice.zig@1.1.0"]);
});

test("the icon and translated descriptions come from the repository, pinned to a commit", quick, async () => {
  const listing = JSON.stringify({ localizedDescriptions: { "zh-Hans": " Zig \u202E支持。" } });
  const files = { "Alice/zig": { sha: "a1", "assets/icon.svg": "<svg></svg>", "assets/listing.json": listing } };
  const first = await run(zigHub({ files }));
  assert.deepEqual(first.skipped, []);
  const [entry] = first.list.plugins;
  assert.equal(entry.icon, "https://raw.githubusercontent.com/Alice/zig/a1/assets/icon.svg");
  assert.deepEqual(entry.localizedDescriptions, { "zh-Hans": "Zig  支持。" });
  assert.deepEqual(validateUnreviewed(first.list, NOBODY), []);

  const again = zigHub({ files });
  assert.deepEqual((await run(again, { list: first.list })).list, first.list);
  assert.deepEqual(again.fileReads, ["assets/listing.json"]);

  // An outage keeps what was listed, while deleting the files drops it.
  const outage = new Error("HTTP 503");
  const down = await run(zigHub({
    files: { "Alice/zig": { sha: "b2", "assets/icon.svg": outage, "assets/listing.json": outage } },
  }), { list: first.list });
  assert.deepEqual(down.list, first.list);
  assert.equal(down.skipped.length, 2);
  const gone = await run(zigHub({ files: { "Alice/zig": { sha: "c3" } } }), { list: first.list });
  assert.deepEqual(gone.skipped, []);
  assert.equal("icon" in gone.list.plugins[0], false);
  assert.equal("localizedDescriptions" in gone.list.plugins[0], false);
});

test("an unusable icon or listing file is reported and the plugin stays listed", quick, async () => {
  const icons = ["<svg><script/></svg>", "PNG"];
  const listings = ["{", "null", '{"localizedDescriptions":{"zh Hans":"x"}}', '{"localizedDescriptions":{"zh":7}}',
    JSON.stringify({ localizedDescriptions: { zh: "x".repeat(351) } })];
  for (const [path, contents] of [["assets/icon.svg", icons], ["assets/listing.json", listings]]) {
    for (const content of contents) {
      const { list, skipped } = await run(zigHub({ files: { "Alice/zig": { sha: "a1", [path]: content } } }));
      assert.equal(list.plugins.length, 1, content);
      assert.equal("icon" in list.plugins[0] || "localizedDescriptions" in list.plugins[0], false, content);
      if (content !== "null") assert.match(skipped[0], new RegExp(path), content);
    }
  }
});

test("an outage never empties the list", quick, async () => {
  const { list } = await run(zigHub());
  const partial = zigHub({ search: { items: [], incomplete_results: true } });
  await assert.rejects(run(partial, { list }), /partial answer/);

  // Missing from the search but still tagged, and a repository GitHub cannot answer for.
  assert.deepEqual((await run(zigHub({ search: { items: [] } }), { list })).list, list);
  const down = await run(zigHub({ search: { items: [] }, unavailable: ["alice/zig"] }), { list });
  assert.deepEqual(down.list, list);
  assert.match(down.skipped[0], /did not answer/);
  assert.deepEqual((await run(zigHub({ unavailable: ["alice/zig"] }), { list })).list, list);

  const deleted = await run(github({ search: { items: [] } }), { list });
  assert.deepEqual(deleted.list.plugins, []);
});

test("each tag prefix keeps its newest stable versions", () => {
  const many = Array.from({ length: MAX_VERSIONS + 5 }, (_, minor) => release("a/b", `v1.${minor}.0`));
  const groups = releaseGroups([...many, release("a/b", "latest"), release("a/b", "x-v1.0.0", { draft: true })]);
  assert.deepEqual([...groups.keys()], ["v"]);
  assert.equal(groups.get("v").length, MAX_VERSIONS);
  assert.equal(groups.get("v")[0].tag_name, `v1.${MAX_VERSIONS + 4}.0`);
});

test("downloads stop at the archive, repository and run limits", quick, async () => {
  const body = () => ({ ok: true, body: [Buffer.alloc(6), Buffer.alloc(4)] });
  const limited = (limits) => boundedDownloader({ archive: 100, repository: 100, run: 100, ...limits }, async () => body());
  assert.equal((await limited({})()("u")).length, 10);
  await assert.rejects(limited({ archive: 9 })()("u"), /download limit/);
  const perRepository = limited({ repository: 15 });
  const one = perRepository();
  await one("u");
  await assert.rejects(one("u"), /download limit/);
  assert.equal((await perRepository()("u")).length, 10);
  const perRun = limited({ run: 15 });
  await perRun()("u");
  await assert.rejects(perRun()("u"), /download limit/);
});

test("the blocklist names one owner or repository, with a reason", () => {
  const problems = (...blocked) => validateBlocklist({ schemaVersion: 0, blocked });
  assert.deepEqual(problems({ owner: "mallory", reason: "malware" }, { repository: "a/b.c", reason: "copy" }), []);
  for (const rule of [
    { owner: "mallory" }, { reason: "x" }, { owner: "a", repository: "a/b", reason: "x" },
    { repository: "https://github.com/a/b", reason: "x" }, { id: "io.github.a.b", reason: "x" }, null,
  ]) assert.notDeepEqual(problems(rule), [], JSON.stringify(rule));
  assert.notDeepEqual(validateBlocklist([]), []);
});

test("the published list and blocklist are valid", () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  const text = read("lithe-plugin-unreviewed.json");
  const list = JSON.parse(text);
  assert.deepEqual(validateUnreviewed(list, JSON.parse(read("lithe-plugin-blocklist.json"))), []);
  assert.equal(text, formatIndex(list));
});
