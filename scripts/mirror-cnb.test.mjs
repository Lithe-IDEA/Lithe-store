import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { run, selectVersionsToMirror } from "./mirror-cnb.mjs";
import { validateRuntimeMirrors } from "./validate-runtime-mirrors.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function startMockServers(githubFiles) {
  const releases = new Map();
  let nextId = 1;
  const events = [];

  const ghServer = http.createServer((req, res) => {
    events.push(`GH GET ${req.url}`);
    const body = githubFiles.get(req.url);
    if (body === undefined) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200);
    res.end(body);
  });

  const cnbServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);

    if (url.pathname.startsWith("/download/")) {
      const [, , tag, name] = url.pathname.split("/");
      const rel = releases.get(tag);
      const asset = rel?.assets.find((a) => a.name === name);
      if (!asset) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200);
      res.end(asset.content);
      return;
    }

    if (url.pathname.startsWith("/upload/")) {
      const [, , tag, name] = url.pathname.split("/");
      const rel = releases.get(tag);
      events.push(`CNB PUT ${tag}/${name}`);
      const existing = rel.assets.find((a) => a.name === name);
      const content = rawBody.toString("utf8");
      if (existing) {
        existing.content = content;
      } else {
        rel.assets.push({
          id: `a-${rel.assets.length + 1}`,
          name,
          content,
          browser_download_url: `http://127.0.0.1:${cnbServer.address().port}/download/${tag}/${name}`,
        });
      }
      res.writeHead(200);
      res.end("ok");
      return;
    }

    if (req.headers.authorization !== "Bearer cnb-secret") {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }

    const prefix = "/lithe-idea/Lithe-store/-/releases";
    if (url.pathname === prefix && req.method === "GET") {
      const page = Number(url.searchParams.get("page") || "1");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(page === 1 ? [...releases.values()] : []));
      return;
    }
    if (url.pathname === prefix && req.method === "POST") {
      const body = JSON.parse(rawBody.toString("utf8"));
      const rel = { id: `rel-${nextId++}`, ...body, assets: [] };
      releases.set(body.tag_name, rel);
      events.push(`CNB POST release ${body.tag_name}`);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rel));
      return;
    }
    if (url.pathname.startsWith(`${prefix}/tags/`) && req.method === "GET") {
      const tag = decodeURIComponent(url.pathname.slice(`${prefix}/tags/`.length));
      const rel = releases.get(tag);
      if (!rel) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rel));
      return;
    }
    const matchDelRel = new RegExp(`^${prefix}/([^/]+)$`).exec(url.pathname);
    if (matchDelRel && req.method === "DELETE") {
      const id = decodeURIComponent(matchDelRel[1]);
      for (const [tag, rel] of releases) {
        if (rel.id === id) {
          releases.delete(tag);
          events.push(`CNB DELETE release ${tag}`);
          break;
        }
      }
      res.writeHead(200);
      res.end("{}");
      return;
    }
    const matchUpload = new RegExp(`^${prefix}/([^/]+)/asset-upload-url$`).exec(url.pathname);
    if (matchUpload && req.method === "POST") {
      const id = decodeURIComponent(matchUpload[1]);
      const rel = [...releases.values()].find((r) => r.id === id);
      const body = JSON.parse(rawBody.toString("utf8"));
      const base = `http://127.0.0.1:${cnbServer.address().port}`;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        upload_url: `${base}/upload/${rel.tag_name}/${body.asset_name}`,
        verify_url: `${base}${prefix}/${id}/asset-upload-confirmation/tok/${body.asset_name}`,
      }));
      return;
    }
    const matchConfirm = new RegExp(`^${prefix}/([^/]+)/asset-upload-confirmation/tok/(.+)$`).exec(url.pathname);
    if (matchConfirm && req.method === "POST") {
      res.writeHead(200);
      res.end("{}");
      return;
    }
    const matchDelAsset = new RegExp(`^${prefix}/([^/]+)/assets/([^/]+)$`).exec(url.pathname);
    if (matchDelAsset && req.method === "DELETE") {
      const id = decodeURIComponent(matchDelAsset[1]);
      const aid = decodeURIComponent(matchDelAsset[2]);
      const rel = [...releases.values()].find((r) => r.id === id);
      rel.assets = rel.assets.filter((a) => a.id !== aid);
      events.push(`CNB DELETE asset ${aid}`);
      res.writeHead(200);
      res.end("{}");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  return Promise.all([
    new Promise((resolve) => ghServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${ghServer.address().port}`))),
    new Promise((resolve) => cnbServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${cnbServer.address().port}`))),
  ]).then(([ghBase, cnbBase]) => ({
    ghBase,
    cnbBase,
    releases,
    events,
    close: () => Promise.all([
      new Promise((r) => ghServer.close(r)),
      new Promise((r) => cnbServer.close(r)),
    ]),
  }));
}

test("selectVersionsToMirror keeps newest N plus distinct pluginAPIVersion fallback", () => {
  const picked = selectVersionsToMirror([
    { version: "1.0.0", pluginAPIVersion: 0 },
    { version: "2.1.0", pluginAPIVersion: 1 },
    { version: "2.0.0", pluginAPIVersion: 1 },
  ], 2);
  assert.deepEqual(picked.map((v) => v.version), ["2.1.0", "2.0.0", "1.0.0"]);
});

test("mirror-cnb syncs latest versions, skips unchanged assets on rerun, prunes old versions and delisted plugins", { timeout: 30000 }, async () => {
  const files = new Map([
    ["/v1.0.0/demo-1.0.0-darwin.zip", "zip-1.0.0"],
    ["/v1.1.0/demo-1.1.0-darwin.zip", "zip-1.1.0"],
    ["/v1.2.0/demo-1.2.0-darwin.zip", "zip-1.2.0"],
    ["/v1.2.0/demo-1.2.0-darwin.from-1.1.0.zip.zst", "delta-1.1-to-1.2"],
    ["/icons/demo.svg", "<svg/>"],
  ]);
  const mock = await startMockServers(files);
  const work = await mkdtemp(path.join(os.tmpdir(), "lithe-store-mirror-test-"));
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  try {
    process.chdir(work);
    process.env.CNB_TOKEN = "cnb-secret";
    process.env.CNB_API_BASE = mock.cnbBase;
    process.env.CNB_WEB_BASE = mock.cnbBase;

    const index = {
      schemaVersion: 0,
      plugins: [{
        id: "dev.lithe.test.demo",
        name: "Demo",
        icon: `${mock.ghBase}/icons/demo.svg`,
        versions: [
          {
            version: "1.0.0",
            pluginAPIVersion: 1,
            downloads: [{ platforms: ["darwin-arm64"], downloadURL: `${mock.ghBase}/v1.0.0/demo-1.0.0-darwin.zip`, sha256: sha256("zip-1.0.0") }],
          },
          {
            version: "1.1.0",
            pluginAPIVersion: 1,
            downloads: [{ platforms: ["darwin-arm64"], downloadURL: `${mock.ghBase}/v1.1.0/demo-1.1.0-darwin.zip`, sha256: sha256("zip-1.1.0") }],
          },
          {
            version: "1.2.0",
            pluginAPIVersion: 1,
            downloads: [{ platforms: ["darwin-arm64"], downloadURL: `${mock.ghBase}/v1.2.0/demo-1.2.0-darwin.zip`, sha256: sha256("zip-1.2.0") }],
          },
        ],
      }],
    };
    const deltas = {
      schemaVersion: 0,
      patches: [
        {
          pluginID: "dev.lithe.test.demo",
          platform: "darwin-arm64",
          fromVersion: "1.1.0",
          toVersion: "1.2.0",
          downloadURL: `${mock.ghBase}/v1.2.0/demo-1.2.0-darwin.from-1.1.0.zip.zst`,
          sha256: sha256("delta-1.1-to-1.2"),
        },
        {
          pluginID: "dev.lithe.test.demo",
          platform: "darwin-arm64",
          fromVersion: "0.9.0",
          toVersion: "1.0.0",
          downloadURL: `${mock.ghBase}/v1.0.0/demo-1.0.0-darwin.from-0.9.0.zip.zst`,
          sha256: sha256("unused"),
        },
      ],
    };
    await writeFile(path.join(work, "lithe-plugin-index.json"), JSON.stringify(index));
    await writeFile(path.join(work, "lithe-plugin-deltas.json"), JSON.stringify(deltas));

    // Seed a delisted plugin release to verify cleanup.
    mock.releases.set("plugin-dev.lithe.test.removed", { id: "rel-old", tag_name: "plugin-dev.lithe.test.removed", assets: [] });

    await run(["--keep-versions", "2", "--skip-git-push"]);

    const demoRel = mock.releases.get("plugin-dev.lithe.test.demo");
    assert.ok(demoRel);
    assert.deepEqual(
      demoRel.assets.map((a) => a.name).sort(),
      [".mirror-checksums.json", "demo-1.1.0-darwin.zip", "demo-1.2.0-darwin.from-1.1.0.zip.zst", "demo-1.2.0-darwin.zip"],
    );
    assert.equal(mock.releases.has("plugin-dev.lithe.test.removed"), false);
    assert.deepEqual(
      mock.releases.get("plugin-icons").assets.map((a) => a.name).sort(),
      [".mirror-checksums.json", "dev.lithe.test.demo.svg"],
    );

    // Rerun with no changes: nothing should be re-downloaded from GitHub!
    const eventCount = mock.events.length;
    await run(["--keep-versions", "2", "--skip-git-push"]);
    const rerunEvents = mock.events.slice(eventCount);
    assert.equal(rerunEvents.some((e) => e.startsWith("GH GET")), false);
    assert.equal(rerunEvents.some((e) => e.startsWith("CNB PUT")), false);

    // An entry that names another icon file replaces the mirrored one, and nothing else.
    files.set("/icons/redrawn.svg", "<svg><path/></svg>");
    index.plugins[0].icon = `${mock.ghBase}/icons/redrawn.svg`;
    await writeFile(path.join(work, "lithe-plugin-index.json"), JSON.stringify(index));
    const redrawnFrom = mock.events.length;
    await run(["--keep-versions", "2", "--skip-git-push"]);
    assert.deepEqual(
      mock.events.slice(redrawnFrom).filter((e) => /^(GH GET|CNB PUT)/.test(e)),
      ["GH GET /icons/redrawn.svg", "CNB PUT plugin-icons/dev.lithe.test.demo.svg", "CNB PUT plugin-icons/.mirror-checksums.json"],
    );
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
    await rm(work, { recursive: true, force: true });
    await mock.close();
  }
});

test("mirror-cnb refuses to upload on SHA-256 mismatch", { timeout: 30000 }, async () => {
  const files = new Map([["/v1.0.0/bad.zip", "tampered"]]);
  const mock = await startMockServers(files);
  const work = await mkdtemp(path.join(os.tmpdir(), "lithe-store-badsha-"));
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  try {
    process.chdir(work);
    process.env.CNB_TOKEN = "cnb-secret";
    process.env.CNB_API_BASE = mock.cnbBase;
    process.env.CNB_WEB_BASE = mock.cnbBase;
    await writeFile(path.join(work, "lithe-plugin-index.json"), JSON.stringify({
      schemaVersion: 0,
      plugins: [{
        id: "dev.lithe.test.bad",
        name: "Bad",
        versions: [{
          version: "1.0.0",
          pluginAPIVersion: 1,
          downloads: [{ platforms: ["darwin-arm64"], downloadURL: `${mock.ghBase}/v1.0.0/bad.zip`, sha256: "0".repeat(64) }],
        }],
      }],
    }));
    await writeFile(path.join(work, "lithe-plugin-deltas.json"), JSON.stringify({ schemaVersion: 0, patches: [] }));

    await assert.rejects(() => run(["--skip-git-push"]), /SHA-256 mismatch/);
    assert.equal(mock.events.some((e) => e.startsWith("CNB PUT")), false);
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
    await rm(work, { recursive: true, force: true });
    await mock.close();
  }
});

test("mirror-cnb syncs managed runtime mirrors, skips unchanged assets, prunes removed entries, and rejects SHA-256 mismatch", { timeout: 30000 }, async () => {
  const files = new Map([
    ["/jdtls/jdtls-1.61.0.tar.gz", "jdtls-archive-bytes"],
    ["/jdtls/old-runtime.tar.gz", "old-runtime-bytes"],
  ]);
  const mock = await startMockServers(files);
  const work = await mkdtemp(path.join(os.tmpdir(), "lithe-store-runtimes-"));
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  try {
    process.chdir(work);
    process.env.CNB_TOKEN = "cnb-secret";
    process.env.CNB_API_BASE = mock.cnbBase;
    process.env.CNB_WEB_BASE = mock.cnbBase;

    await writeFile(path.join(work, "lithe-plugin-index.json"), JSON.stringify({ schemaVersion: 0, plugins: [] }));
    await writeFile(path.join(work, "lithe-plugin-deltas.json"), JSON.stringify({ schemaVersion: 0, patches: [] }));
    await writeFile(path.join(work, "lithe-runtime-mirrors.json"), JSON.stringify({
      schemaVersion: 0,
      runtimes: [{
        id: "eclipse-jdtls-1.61.0",
        assetName: "jdtls-1.61.0.tar.gz",
        sourceURL: `${mock.ghBase}/jdtls/jdtls-1.61.0.tar.gz`,
        sha256: sha256("jdtls-archive-bytes"),
        license: "EPL-2.0",
        licenseURL: "https://www.eclipse.org/org/documents/epl-2.0/EPL-2.0.txt",
      }],
    }));

    await run(["--skip-git-push"]);

    const runtimesRel = mock.releases.get("managed-runtimes");
    assert.ok(runtimesRel);
    assert.match(runtimesRel.body || "", /EPL-2\.0/);
    assert.deepEqual(
      runtimesRel.assets.map((a) => a.name).sort(),
      [".mirror-checksums.json", "jdtls-1.61.0.tar.gz"],
    );

    // Rerun with identical manifest: zero re-downloads or uploads.
    const eventCount = mock.events.length;
    await run(["--skip-git-push"]);
    const rerunEvents = mock.events.slice(eventCount);
    assert.equal(rerunEvents.some((e) => e.startsWith("GH GET")), false);
    assert.equal(rerunEvents.some((e) => e.startsWith("CNB PUT")), false);

    // Removing an older asset from the manifest prunes it from the release.
    runtimesRel.assets.push({ id: "stale-asset", name: "stale-runtime.tar.gz" });
    await run(["--skip-git-push"]);
    assert.deepEqual(
      runtimesRel.assets.map((a) => a.name).sort(),
      [".mirror-checksums.json", "jdtls-1.61.0.tar.gz"],
    );

    // Mismatched SHA-256 refuses to upload.
    await writeFile(path.join(work, "lithe-runtime-mirrors.json"), JSON.stringify({
      schemaVersion: 0,
      runtimes: [{
        id: "eclipse-jdtls-1.61.0",
        assetName: "jdtls-bad.tar.gz",
        sourceURL: `${mock.ghBase}/jdtls/jdtls-1.61.0.tar.gz`,
        sha256: "0".repeat(64),
        license: "EPL-2.0",
        licenseURL: "https://www.eclipse.org/org/documents/epl-2.0/EPL-2.0.txt",
      }],
    }));
    const badStart = mock.events.length;
    await assert.rejects(() => run(["--skip-git-push"]), /SHA-256 mismatch/);
    assert.equal(mock.events.slice(badStart).some((e) => e.startsWith("CNB PUT")), false);
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
    await rm(work, { recursive: true, force: true });
    await mock.close();
  }
});

test("validateRuntimeMirrors accepts valid manifest and rejects invalid fields, order, or unsafe URLs", () => {
  const valid = {
    schemaVersion: 0,
    runtimes: [{
      id: "eclipse-jdtls-1.61.0",
      assetName: "jdt-language-server-1.61.0-202609031315.tar.gz",
      sourceURL: "https://download.eclipse.org/jdtls/milestones/1.61.0/jdt-language-server-1.61.0-202609031315.tar.gz",
      sha256: "338e7e73d61836651ba2453919a0d34fa763eb4e7c03342092309bffb8934c64",
      license: "EPL-2.0",
      licenseURL: "https://www.eclipse.org/org/documents/epl-2.0/EPL-2.0.txt",
    }],
  };
  assert.deepEqual(validateRuntimeMirrors(valid), []);

  const bad = {
    schemaVersion: 1,
    runtimes: [
      {
        id: "z-runtime",
        assetName: "../bad.tar.gz",
        sourceURL: "http://insecure.example/a.tar.gz",
        sha256: "not-hex",
        license: "",
        licenseURL: "https://user:pass@example.com/license",
      },
      {
        id: "a-runtime",
        assetName: "ok.tar.gz",
        sourceURL: "https://example.com/ok.tar.gz",
        sha256: "a".repeat(64),
        license: "MIT",
        licenseURL: "https://example.com/license",
      },
    ],
  };
  const problems = validateRuntimeMirrors(bad);
  assert.ok(problems.some((p) => p.includes("schemaVersion")));
  assert.ok(problems.some((p) => p.includes("assetName")));
  assert.ok(problems.some((p) => p.includes("sourceURL")));
  assert.ok(problems.some((p) => p.includes("sha256")));
  assert.ok(problems.some((p) => p.includes("licenseURL")));
  assert.ok(problems.some((p) => p.includes("sorted")));
});
