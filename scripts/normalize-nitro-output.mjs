#!/usr/bin/env node
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

const outputRoot = resolve(".vercel/output");
const rawEpoch = process.env.SOURCE_DATE_EPOCH;

async function outputFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await outputFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

if (rawEpoch !== undefined) {
  const epochSeconds = Number(rawEpoch);
  if (!Number.isInteger(epochSeconds) || epochSeconds < 0) {
    throw new Error("SOURCE_DATE_EPOCH must be a non-negative integer");
  }
  const nitroPath = resolve(outputRoot, "nitro.json");
  try {
    const document = JSON.parse(await readFile(nitroPath, "utf8"));
    document.date = new Date(epochSeconds * 1000).toISOString();
    await writeFile(nitroPath, JSON.stringify(document, null, 2) + "\n");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

for (const path of await outputFiles(outputRoot)) {
  if (!path.endsWith(".mjs")) continue;
  const original = await readFile(path, "utf8");
  let normalized = original;
  if (basename(path).startsWith("_tanstack-start-manifest_")) {
    normalized = normalized.replace(/(filePath:\s*["'])[^"']*\/(src\/[^"']+)(["'])/g, "$1$2$3");
  }
  normalized = normalized.replace(/_lazy_[A-Za-z0-9_-]+/g, "_lazy_ssr_renderer");
  if (normalized !== original) await writeFile(path, normalized);
}
