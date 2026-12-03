#!/usr/bin/env node
// Validates lithe-runtime-mirrors.json before mirroring external managed
// runtime archives to CNB.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT_FIELDS = new Set(["schemaVersion", "runtimes"]);
const ENTRY_FIELDS = new Set(["id", "assetName", "sourceURL", "sha256", "license", "licenseURL"]);
const RUNTIME_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RESERVED_ASSET_NAME = ".mirror-checksums.json";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

function isValidHTTPSURL(value) {
  if (!isNonEmptyTrimmedString(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isValidAssetName(value) {
  return isNonEmptyTrimmedString(value)
    && value !== "."
    && value !== ".."
    && value !== RESERVED_ASSET_NAME
    && !value.includes("/")
    && !value.includes("\\");
}

/** Validates a managed runtime mirror catalog and returns human-readable errors. */
export function validateRuntimeMirrors(manifest) {
  if (!isObject(manifest)) return ["runtime mirrors root must be an object"];
  const problems = [];

  for (const key of Object.keys(manifest)) {
    if (!ROOT_FIELDS.has(key)) {
      problems.push(`unknown top-level field \`${key}\``);
    }
  }
  if (manifest.schemaVersion !== 0) {
    problems.push(`unsupported \`schemaVersion\`: ${JSON.stringify(manifest.schemaVersion)} (expected 0)`);
  }
  if (!Array.isArray(manifest.runtimes)) {
    problems.push("`runtimes` must be an array");
    return problems;
  }

  const seenIDs = new Set();
  const seenAssets = new Set();
  let previousID = "";

  manifest.runtimes.forEach((entry, index) => {
    const label = `runtimes[${index}]`;
    if (!isObject(entry)) {
      problems.push(`${label}: entry must be an object`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_FIELDS.has(key)) {
        problems.push(`${label}.${key}: unknown field \`${key}\``);
      }
    }

    if (!isNonEmptyTrimmedString(entry.id) || !RUNTIME_ID.test(entry.id)) {
      problems.push(`${label}.id: must match ${RUNTIME_ID}`);
    } else {
      if (seenIDs.has(entry.id)) {
        problems.push(`${label}.id: duplicate runtime id \`${entry.id}\``);
      }
      seenIDs.add(entry.id);
      if (previousID && entry.id < previousID) {
        problems.push(`store policy: ${label}.id \`${entry.id}\` must be sorted after \`${previousID}\``);
      }
      previousID = entry.id;
    }

    if (!isValidAssetName(entry.assetName)) {
      problems.push(`${label}.assetName: must be a safe single-segment filename`);
    } else if (seenAssets.has(entry.assetName)) {
      problems.push(`${label}.assetName: duplicate assetName \`${entry.assetName}\``);
    } else {
      seenAssets.add(entry.assetName);
    }

    if (!isValidHTTPSURL(entry.sourceURL)) {
      problems.push(`${label}.sourceURL: must be a valid credential-free https:// URL`);
    }
    if (typeof entry.sha256 !== "string" || !SHA256_HEX.test(entry.sha256)) {
      problems.push(`${label}.sha256: must be a 64-character lowercase hex SHA-256 digest`);
    }
    if (!isNonEmptyTrimmedString(entry.license)) {
      problems.push(`${label}.license: must be a non-empty license identifier`);
    }
    if (!isValidHTTPSURL(entry.licenseURL)) {
      problems.push(`${label}.licenseURL: must be a valid credential-free https:// URL`);
    }
  });

  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const targetPath = process.argv[2] || "lithe-runtime-mirrors.json";
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(targetPath, "utf8"));
  } catch (err) {
    console.error(`Failed to read ${targetPath}: ${err.message}`);
    process.exit(1);
  }
  const problems = validateRuntimeMirrors(parsed);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`Validated ${parsed.runtimes.length} runtime mirror(s) in ${targetPath}.`);
}
