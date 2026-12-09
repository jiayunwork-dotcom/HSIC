// Shared publish invariants for apps/app/dist (the directory handed to static
// hosting).
//
// Source maps are build-time Sentry debugging artifacts only:
//   * the ordinary `vite build` emits no maps at all (see vite.config.js),
//   * the Sentry upload build emits "hidden" maps, uploads them and the Sentry
//     plugin deletes them afterwards; the publish guard below is a backstop.
// The standalone artifact exports (build-artifact.mjs) write the two
// momentum*.html pages at the dist root and never upload anything.
//
// This module is intentionally framework-free so the Vite config, the artifact
// script and the regression tests can all exercise the same rules.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const defaultDistDir = path.join(appRoot, "dist");

// The two self-contained artifact exports that live next to the site build.
// `vite build` must never delete or rewrite them.
export const ARTIFACT_PAGES = ["momentum.html", "momentum.local.html"];

const TEXT_ASSET_EXTENSIONS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".css"]);

// Matches a source-map reference in every form the supported asset types use:
//   //# sourceMappingURL=foo.js.map
//   //@ sourceMappingURL=foo.js.map   (legacy)
//   /*# sourceMappingURL=foo.css.map */
//   //# sourceMappingURL=data:application/json;base64,...   (inline map)
// The trailing whitespace/comment delimiter is consumed so no blank artifact is
// left behind. `//# debugId=...` is deliberately NOT matched.
const MAPPING_REFERENCE_PATTERN =
  /[ \t]*(?:\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*|\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\/[ \t]*)/g;

/** Remove every sourceMappingURL comment (line or block, external or inline). */
export function stripMappingReferences(text) {
  return text.replace(MAPPING_REFERENCE_PATTERN, "");
}

/** Recursively list files under `dir`. Returns [] when the directory is missing. */
export async function walkFiles(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

/** All `*.map` files under `dir` (source maps must not reach static hosting). */
export async function findSourceMaps(dir) {
  const files = await walkFiles(dir);
  return files.filter((file) => file.endsWith(".map")).sort();
}

/** Delete every `*.map` file under `dir`; returns the absolute paths removed. */
export async function removeSourceMaps(dir) {
  const maps = await findSourceMaps(dir);
  await Promise.all(
    maps.map((file) => fs.rm(file, { force: true }).catch((error) => {
      throw new Error(`Could not remove source map ${file}: ${error.message}`);
    })),
  );
  return maps;
}

/**
 * Find source-map references inside public text assets.
 * Returns `[{ file, references: string[] }]` for files that contain at least
 * one `sourceMappingURL` comment.
 */
export async function findMappingReferences(dir) {
  const hits = [];
  for (const file of await walkFiles(dir)) {
    if (!TEXT_ASSET_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const text = await fs.readFile(file, "utf8");
    const references = text.match(new RegExp(MAPPING_REFERENCE_PATTERN.source, "g"));
    if (references && references.length > 0) hits.push({ file, references });
  }
  return hits;
}

/**
 * Enforce the publish contract on a built directory:
 *  1. delete all `.map` files (Sentry has already consumed them by this point),
 *  2. strip any lingering sourceMappingURL comments from HTML/JS/CSS.
 * Returns what was changed so callers can log it / tests can assert it.
 */
export async function sanitizePublishedDir(dir) {
  const removedMaps = await removeSourceMaps(dir);
  const strippedFiles = [];
  for (const file of await walkFiles(dir)) {
    if (!TEXT_ASSET_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const text = await fs.readFile(file, "utf8");
    const cleaned = stripMappingReferences(text);
    if (cleaned !== text) {
      await fs.writeFile(file, cleaned, "utf8");
      strippedFiles.push(file);
    }
  }
  return { removedMaps, strippedFiles };
}

/**
 * Vite/Rollup plugin that keeps `dist` a clean, mergeable publication:
 *
 * - `buildStart`: removes the previous hashed `assets/` directory so replaced
 *   chunks from the earlier release leave the publish directory, and sweeps
 *   stale maps. The artifact pages at the dist root are never touched.
 * - `closeBundle`: backstop after the Sentry plugin's upload/delete phase:
 *   no `.map` and no mapping references may remain in the shipped tree.
 *
 * `distDir` is injectable for hermetic regression tests.
 */
export function publishGuardPlugin({ distDir = defaultDistDir, log = console.log } = {}) {
  return {
    name: "molted-publish-guard",
    async buildStart() {
      await fs.rm(path.join(distDir, "assets"), { recursive: true, force: true });
      await removeSourceMaps(distDir);
    },
    async closeBundle() {
      const { removedMaps, strippedFiles } = await sanitizePublishedDir(distDir);
      if (removedMaps.length > 0 || strippedFiles.length > 0) {
        log(
          `[publish-guard] publish directory ${path.relative(process.cwd(), distDir) || distDir}: ` +
            `removed ${removedMaps.length} source map(s), stripped mapping references in ${strippedFiles.length} file(s)`,
        );
      }
    },
  };
}

/**
 * Write a file atomically (temp file in the same directory + rename) so a
 * concurrent build/export never observes a half-written page.
 */
export async function writeFileAtomic(file, contents) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    await fs.writeFile(temp, contents, "utf8");
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
