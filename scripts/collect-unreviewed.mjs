#!/usr/bin/env node
// Collects plugins nobody reviewed into lithe-plugin-unreviewed.json: every public
// GitHub repository its author tagged with the `lithe-idea` topic and that published
// a stable release following docs/publishing.md. Lithe shows them apart from the
// reviewed lithe-plugin-index.json, which this script only reads.
//
// The list only holds what the reviewed index does not: a plugin leaves it once a
// maintainer lists it, once its repository loses the topic, is archived or deleted,
// or once lithe-plugin-blocklist.json names the repository or its owner.
//
// Everything read here comes from strangers. The script never extracts or runs an
// archive, bounds what it downloads, and takes the author from the repository owner
// rather than from what the package claims.
//
// Usage:
//   node scripts/collect-unreviewed.mjs [--topic <topic>] [--dry-run]
//   node scripts/collect-unreviewed.mjs --prune   # apply the index and blocklist, without the network
//   node scripts/collect-unreviewed.mjs --check   # validate the committed files
// GITHUB_TOKEN is used for API requests when set.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DISCOVERY_OWNER, compareVersions, downloadOnce, entryFromRepository, github, platformsForAsset, trackEntry,
} from "./track-releases.mjs";
import {
  LANGUAGE_TAG, formatIndex, iconProblem, readArchiveBytes, releaseTagConvention, repositoryKey, splitReleaseTag, validateIndex,
} from "./validate-index.mjs";

export const TOPIC = "lithe-idea";
const INDEX_PATH = "lithe-plugin-index.json";
const LIST_PATH = "lithe-plugin-unreviewed.json";
const BLOCKLIST_PATH = "lithe-plugin-blocklist.json";
// Lithe refuses an index over 5 MiB, so the list stops well before that.
const MAX_LIST_BYTES = 4 * 1024 * 1024;
export const MAX_PLUGINS = 500;
export const MAX_VERSIONS = 20;
const MAX_NAME = 100;
// Control characters and the marks that reorder text, which could disguise a name.
const DISGUISE = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const MIB = 1024 * 1024;
// What a repository may say about its plugin beside GitHub's own texts, both optional.
const ASSETS = "assets";
const ICON_PATH = `${ASSETS}/icon.svg`;
const LISTING_PATH = `${ASSETS}/listing.json`;
const MAX_ASSET_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 350; // GitHub's own limit for a repository description.
const MAX_TRANSLATIONS = 20;
const LIMITS = { archive: 256 * MIB, repository: 1024 * MIB, run: 8 * 1024 * MIB };
const SEARCH_PAGE = 100;
// GitHub's search never returns more results than this.
const SEARCH_LIMIT = 1000;

const ownerOf = (key) => key.split("/")[0];

/** Whether an ID is `io.github.<owner>.<name>`, the only namespace a repository proves without a review. */
export function inOwnerNamespace(id, owner) {
  const prefix = `io.github.${owner.toLowerCase()}.`;
  return typeof id === "string" && id.startsWith(prefix) && id.length > prefix.length;
}

/** Problems of the blocklist document; an empty list means it can be used. */
export function validateBlocklist(blocklist) {
  if (blocklist?.schemaVersion !== 0 || !Array.isArray(blocklist.blocked)) {
    return ["blocklist: expected { schemaVersion: 0, blocked: [] }"];
  }
  return blocklist.blocked.flatMap((rule, position) => {
    const label = `blocked[${position}]`;
    const problems = [];
    const names = Object.keys(rule ?? {}).filter((key) => key !== "reason");
    if (names.length !== 1 || !["owner", "repository"].includes(names[0])) {
      problems.push(`${label}: name exactly one of \`owner\` or \`repository\``);
    } else if (!(names[0] === "owner" ? /^[A-Za-z0-9-]+$/ : /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/).test(rule[names[0]])) {
      problems.push(`${label}: \`${names[0]}\` must be ${names[0] === "owner" ? "a GitHub login" : "<owner>/<repo>"}`);
    }
    if (typeof rule?.reason !== "string" || rule.reason.trim() === "") problems.push(`${label}: \`reason\` is required`);
    return problems;
  });
}

/** Whether the blocklist names `owner/repo` or its owner, in any letter case. */
export function isBlocked(blocklist, key) {
  const wanted = key.toLowerCase();
  return blocklist.blocked.some((rule) =>
    rule.owner?.toLowerCase() === ownerOf(wanted) || rule.repository?.toLowerCase() === wanted);
}

/** The list without what the reviewed index holds or the blocklist names. */
export function prune(list, index, blocklist) {
  const reviewed = new Set(index.plugins.map((entry) => entry.id));
  return {
    ...list,
    plugins: list.plugins.filter((entry) => !reviewed.has(entry.id) && !isBlocked(blocklist, repositoryKey(entry))),
  };
}

/**
 * Problems that keep the list from being published. An ID the reviewed index also
 * holds is not one: a pull request that reviews a plugin adds it there first, Lithe
 * prefers the reviewed entry, and the next run drops the other.
 */
export function validateUnreviewed(list, blocklist) {
  const problems = [...validateIndex(list), ...validateBlocklist(blocklist)];
  if (problems.length > 0) return problems;
  if (list.plugins.length > MAX_PLUGINS) problems.push(`the list holds more than ${MAX_PLUGINS} plugins`);
  if (Buffer.byteLength(formatIndex(list)) > MAX_LIST_BYTES) problems.push("the list is larger than 4 MiB");
  for (const entry of list.plugins) {
    const key = repositoryKey(entry);
    if (!inOwnerNamespace(entry.id, ownerOf(key))) {
      problems.push(`${entry.id}: plugin.index.ownerNamespace: the ID must start with io.github.${ownerOf(key)}.`);
    }
    if (isBlocked(blocklist, key)) {
      problems.push(`${entry.id}: ${key} is blocked; run node scripts/collect-unreviewed.mjs --prune`);
    }
  }
  return problems;
}

/** Every repository GitHub's search finds under `topic`. Throws rather than return a partial answer. */
export async function taggedRepositories(topic, request) {
  const found = new Map();
  const query = encodeURIComponent(`topic:${topic} archived:false fork:false`);
  for (let page = 1; page * SEARCH_PAGE <= SEARCH_LIMIT; page += 1) {
    const result = await request(`search/repositories?q=${query}&sort=stars&order=desc&per_page=${SEARCH_PAGE}&page=${page}`);
    if (result.incomplete_results) throw new Error("GitHub's search timed out with a partial answer");
    // A repository starred between two pages can appear on both.
    for (const repository of result.items) found.set(repository.full_name.toLowerCase(), repository);
    if (result.items.length < SEARCH_PAGE) break;
  }
  return found;
}

const isListable = (repository, topic) =>
  !repository.private && !repository.archived && !repository.fork && !repository.disabled
  && (repository.topics ?? []).includes(topic);

/** Downloads archives within the size limits of one archive, one repository and the whole run. */
export function boundedDownloader(limits = LIMITS, fetchArchive = fetch) {
  let run = 0;
  return () => {
    let repository = 0;
    return async (url) => {
      const allowed = Math.min(limits.archive, limits.repository - repository, limits.run - run);
      const response = await fetchArchive(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        repository += chunk.length;
        run += chunk.length;
        // Leaving the loop cancels the rest of the download.
        if (size > allowed) throw new Error("the archive is over the download limit");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    };
  };
}

/** The repository's stable plugin releases by tag prefix, newest version first, at most MAX_VERSIONS each. */
export function releaseGroups(releases) {
  const groups = new Map();
  for (const release of releases) {
    const tag = splitReleaseTag(release.tag_name);
    if (!tag || release.draft || release.prerelease) continue;
    if (!(release.assets ?? []).some((asset) => platformsForAsset(asset.name))) continue;
    if (!groups.has(tag.prefix)) groups.set(tag.prefix, []);
    groups.get(tag.prefix).push({ release, version: tag.version });
  }
  for (const [prefix, group] of groups) {
    group.sort((left, right) => compareVersions(right.version, left.version));
    groups.set(prefix, group.slice(0, MAX_VERSIONS).map(({ release }) => release));
  }
  return groups;
}

/** Reads one small file; the answer is untrusted, so its size is checked while it arrives. */
const downloadAsset = (url) =>
  boundedDownloader({ archive: MAX_ASSET_BYTES, repository: MAX_ASSET_BYTES, run: MAX_ASSET_BYTES })()(url);

/** The translated descriptions of a listing file. Throws when any of it is unusable. */
function listingDescriptions(bytes) {
  const translations = JSON.parse(bytes.toString("utf8"))?.localizedDescriptions ?? {};
  const entries = typeof translations === "object" && !Array.isArray(translations) ? Object.entries(translations) : null;
  if (!entries || entries.length > MAX_TRANSLATIONS) throw new Error("`localizedDescriptions` must be a small object");
  return Object.fromEntries(entries.map(([tag, value]) => {
    const text = typeof value === "string" ? value.replace(DISGUISE, " ").trim() : "";
    if (!LANGUAGE_TAG.test(tag) || text === "" || text.length > MAX_DESCRIPTION) {
      throw new Error(`the description for ${JSON.stringify(tag)} must be a language tag with 1 to ${MAX_DESCRIPTION} characters`);
    }
    return [tag, text];
  }));
}

/**
 * The icon and translated descriptions a repository keeps in ICON_PATH and LISTING_PATH,
 * read at the commit that last changed their folder. An unusable file is reported and
 * left out, and one that could not be read stays as `previous` had it; neither unlists
 * the plugin.
 */
async function presentation(repository, previous, { request, downloadFile }) {
  const { icon, localizedDescriptions } = previous ?? {};
  const problems = [];
  const report = (path, error) => problems.push(`${repository.full_name} ${path}: ${error.message}`);
  let commit;
  try {
    [commit] = await request(`repos/${repository.full_name}/commits?path=${ASSETS}&per_page=1`);
  } catch (error) {
    report(ASSETS, error);
    return { icon, localizedDescriptions, problems };
  }
  if (!commit) return { problems };

  const read = async (path, before, use) => {
    const url = `https://raw.githubusercontent.com/${repository.full_name}/${commit.sha}/${path}`;
    if (url === before) return before;
    let bytes;
    try {
      bytes = await downloadFile(url);
    } catch (error) {
      if (error.message === "HTTP 404") return undefined;
      report(path, error);
      return before;
    }
    try {
      return use(bytes, url);
    } catch (error) {
      report(path, error);
      return undefined;
    }
  };
  return {
    icon: await read(ICON_PATH, icon, (bytes, url) => {
      const problem = iconProblem(bytes);
      if (problem) throw new Error(problem);
      return url;
    }),
    localizedDescriptions: await read(LISTING_PATH, localizedDescriptions, listingDescriptions),
    problems,
  };
}

/** `entry` with what its repository states now, in the field order of the index schema. */
function withRepositoryTexts(entry, repository, topic, { icon, localizedDescriptions }) {
  const { id, name, repository: url, homepage, versions } = entry;
  const license = repository.license?.spdx_id;
  // Every plugin here has the topic, so it says nothing as a tag.
  const tags = repository.topics.filter((tag) => tag !== topic);
  return {
    id,
    name,
    author: repository.owner.login,
    repository: url,
    homepage,
    description: repository.description?.replace(DISGUISE, " ").trim() || entry.description,
    ...(Object.keys(localizedDescriptions ?? {}).length > 0 ? { localizedDescriptions } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    license: license && license !== "NOASSERTION" ? license : entry.license,
    ...(icon ? { icon } : {}),
    versions,
  };
}

/** The listings of one tagged repository, continuing from the `known` ones. */
async function repositoryEntries(repository, known, index, topic, {
  request, downloadArchive, downloadFile, readManifests,
}) {
  const key = repository.full_name.toLowerCase();
  const owner = repository.owner.login;
  const skipped = [];
  const entries = [];
  const releases = await request(`repos/${repository.full_name}/releases?per_page=100`);
  const groups = releaseGroups(releases);
  if (groups.size === 0) skipped.push(`${repository.full_name}: no stable release with a plugin archive yet`);
  // A plugin of this repository that is already reviewed keeps its releases to itself.
  const reviewedPrefixes = new Set(index.plugins
    .filter((entry) => repositoryKey(entry) === key).map((entry) => releaseTagConvention(entry).prefix));
  const io = { downloadArchive: downloadOnce(downloadArchive), readManifests };
  // Every plugin of the repository shares these, so they are read once.
  let shown;

  for (const [prefix, group] of groups) {
    if (reviewedPrefixes.has(prefix)) continue;
    const label = `${repository.full_name} ${prefix}*`;
    // A listed plugin only needs its texts refreshed, not its archives read again.
    const previous = known.find((entry) => releaseTagConvention(entry).prefix === prefix);
    const draft = previous ? { entry: previous } : await entryFromRepository(repository, group, io);
    if (draft.problems) {
      skipped.push(`${label}: ${draft.problems.join("; ")}`);
      continue;
    }
    if (!shown) {
      shown = await presentation(repository, known[0], { request, downloadFile });
      skipped.push(...shown.problems);
    }
    const entry = withRepositoryTexts(draft.entry, repository, topic, shown);
    const problem = entryProblem(entry, owner, index, entries);
    if (problem) {
      skipped.push(`${label}: ${problem}`);
      continue;
    }
    const listable = new Set(group.flatMap((release) => release.assets.map((asset) => asset.browser_download_url)));
    // A deleted or withdrawn release leaves the list with it.
    entry.versions = entry.versions.filter((version) =>
      version.downloads.every((download) => listable.has(download.downloadURL)));
    const result = await trackEntry(entry, group, io);
    skipped.push(...result.skipped);
    if (entry.versions.length > 0) entries.push(entry);
  }
  return { entries, skipped };
}

function entryProblem(entry, owner, index, siblings) {
  if (!inOwnerNamespace(entry.id, owner)) {
    return `plugin.json id ${JSON.stringify(entry.id)} must start with io.github.${owner.toLowerCase()}.`;
  }
  if (index.plugins.some((reviewed) => reviewed.id === entry.id)) return `${entry.id} is already in the reviewed index`;
  if (siblings.some((sibling) => sibling.id === entry.id)) return `${entry.id} is already listed under another tag prefix`;
  if (typeof entry.name !== "string" || entry.name.length > MAX_NAME || entry.name.search(DISGUISE) >= 0) {
    return `plugin.json displayName must be plain text of at most ${MAX_NAME} characters`;
  }
  return null;
}

/**
 * Builds the next list from the current one. A repository GitHub does not answer for
 * keeps the entries it had; a failed search throws, so an outage never empties the list.
 */
export async function collect({ index, list, blocklist, topic = TOPIC }, {
  request = github, downloader = boundedDownloader(), downloadFile = downloadAsset, readManifests = readArchiveBytes,
} = {}) {
  const skipped = [];
  const current = prune(list, index, blocklist);
  const known = Map.groupBy(current.plugins, repositoryKey);
  const repositories = await taggedRepositories(topic, request);
  // The search index lags and flickers, so ask GitHub itself before dropping a listed one.
  for (const key of known.keys()) {
    if (repositories.has(key)) continue;
    try {
      const repository = await request(`repos/${key}`);
      if (repository.full_name.toLowerCase() === key) repositories.set(key, repository);
    } catch (error) {
      if (!/HTTP (404|451)$/.test(error.message)) repositories.set(key, null);
    }
  }

  const plugins = [];
  const keep = (key, reason) => {
    plugins.push(...(known.get(key) ?? []));
    skipped.push(`${key}: ${reason}`);
  };
  // Listed plugins first, so new repositories can never push them past MAX_PLUGINS.
  const ordered = [...repositories].sort(([left], [right]) => Number(known.has(right)) - Number(known.has(left)));
  for (const [key, repository] of ordered) {
    if (repository === null) {
      keep(key, "GitHub did not answer; kept as it was");
      continue;
    }
    // The tracker already lists the organization's own plugins in the reviewed index.
    if (ownerOf(key) === DISCOVERY_OWNER.toLowerCase() || !isListable(repository, topic)) continue;
    if (isBlocked(blocklist, key)) {
      skipped.push(`${key}: blocked`);
      continue;
    }
    try {
      const result = await repositoryEntries(repository, known.get(key) ?? [], index, topic, {
        request, downloadArchive: downloader(), downloadFile, readManifests,
      });
      skipped.push(...result.skipped);
      const room = MAX_PLUGINS - plugins.length;
      if (result.entries.length > room) skipped.push(`${key}: the list is full (${MAX_PLUGINS} plugins)`);
      plugins.push(...result.entries.slice(0, room));
    } catch (error) {
      keep(key, error.message);
    }
  }
  plugins.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { list: { schemaVersion: 0, plugins }, skipped };
}

/** What changed between two lists, as `id@version` lines without any author-written text. */
export function describeChanges(before, after) {
  const versions = (list) => new Set(list.plugins.flatMap((entry) =>
    entry.versions.map((version) => `${entry.id}@${version.version}`)));
  const [old, next] = [versions(before), versions(after)];
  return [
    ...[...next].filter((line) => !old.has(line)).map((line) => `+ ${line}`),
    ...[...old].filter((line) => !next.has(line)).map((line) => `- ${line}`),
  ];
}

const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));

async function main(argv) {
  const index = readJSON(INDEX_PATH);
  const list = readJSON(LIST_PATH);
  const blocklist = readJSON(BLOCKLIST_PATH);
  const report = (problems) => {
    for (const problem of problems) console.error(`✗ ${problem}`);
    return problems.length > 0 ? 1 : 0;
  };
  if (argv.includes("--check")) {
    const problems = validateUnreviewed(list, blocklist);
    if (readFileSync(LIST_PATH, "utf8") !== formatIndex(list)) problems.push(`${LIST_PATH} is not canonically formatted`);
    if (problems.length === 0) console.log(`✓ ${LIST_PATH}: ${list.plugins.length} plugin(s) valid`);
    return report(problems);
  }
  const blocklistProblems = validateBlocklist(blocklist);
  if (blocklistProblems.length > 0) return report(blocklistProblems);

  const topicFlag = argv.indexOf("--topic");
  const result = argv.includes("--prune")
    ? { list: prune(list, index, blocklist), skipped: [] }
    : await collect({ index, list, blocklist, topic: topicFlag >= 0 ? argv[topicFlag + 1] : TOPIC });
  const problems = validateUnreviewed(result.list, blocklist);
  if (problems.length > 0) return report(problems);

  const changes = describeChanges(list, result.list);
  for (const line of [...changes, ...result.skipped.map((reason) => `! ${reason}`)]) console.log(line);
  console.log(`${result.list.plugins.length} unreviewed plugin(s)`);
  if (!argv.includes("--dry-run")) writeFileSync(LIST_PATH, formatIndex(result.list));
  if (process.env.GITHUB_STEP_SUMMARY) {
    // Indented, so nothing a stranger wrote is rendered as Markdown.
    const block = (title, lines) => (lines.length === 0 ? "" : `\n${title}\n\n${lines.map((line) => `    ${line.replace(/\s+/g, " ")}`).join("\n")}\n`);
    writeFileSync(process.env.GITHUB_STEP_SUMMARY,
      `${result.list.plugins.length} 个未审核插件。\n${block("变化：", changes)}${block("没有收录：", result.skipped)}`, { flag: "a" });
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
