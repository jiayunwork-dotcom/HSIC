// Regression tests for the apps/app/dist publish contract:
//
//  1. the shipped tree never contains .map files or sourceMappingURL references;
//  2. `vite build` replaces hashed assets but keeps the momentum*.html exports;
//  3. `npm run build:artifact` and `-- --local` each (re)generate their own page
//     without touching the other one or the site files and never upload Sentry;
//  4. with SENTRY_AUTH_TOKEN + a reachable Sentry-compatible endpoint, the build
//     uploads debug-id maps whose mappings resolve the released bundles back to
//     the exact original source file / line / column.
//
// The Sentry end-to-end test runs the real Vite config (with a local mock
// Sentry server) and a self-contained VLQ decoder, so it needs no extra
// dependency and no network access beyond loopback.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import {
  appRoot,
  defaultDistDir,
  stripMappingReferences,
  findSourceMaps,
  removeSourceMaps,
  findMappingReferences,
  sanitizePublishedDir,
  publishGuardPlugin,
  writeFileAtomic,
} from "../scripts/publish.mjs";

const scriptPath = path.join(appRoot, "scripts", "build-artifact.mjs");

async function tmpDir(prefix) {
  return await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function runArtifact(args = []) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: appRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("stripMappingReferences removes external, legacy and inline map comments but keeps debugId", () => {
  const js = 'const a = 1;\n//# sourceMappingURL=index-abc.js.map\nconst b = 2;\n';
  const out = stripMappingReferences(js);
  assert.ok(!out.includes("sourceMappingURL"));
  assert.ok(out.includes("const a = 1;") && out.includes("const b = 2;"));

  const legacy = '//@ sourceMappingURL=old.js.map\n';
  assert.ok(!stripMappingReferences(legacy).includes("sourceMappingURL"));

  const css = 'a{color:red}\n/*# sourceMappingURL=index-abc.css.map */\n';
  const cssOut = stripMappingReferences(css);
  assert.ok(!cssOut.includes("sourceMappingURL"));
  assert.ok(cssOut.includes("a{color:red}"));

  const inline = 'var x=1;\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n';
  assert.ok(!stripMappingReferences(inline).includes("sourceMappingURL"));

  const withDebugId = 'var n=1;\n//# debugId=5610d553-6384-4dca-ba14-c0b9bb89a456\n';
  assert.equal(stripMappingReferences(withDebugId), withDebugId);
});

test("findSourceMaps / removeSourceMaps only touch .map files", async () => {
  const dir = await tmpDir("molted-maps-");
  await fsp.mkdir(path.join(dir, "assets"), { recursive: true });
  await fsp.writeFile(path.join(dir, "assets", "a.js"), "console.log(1)");
  await fsp.writeFile(path.join(dir, "assets", "a.js.map"), "{}");
  await fsp.writeFile(path.join(dir, "b.css.map"), "{}");
  await fsp.writeFile(path.join(dir, "b.css"), "a{}");

  const maps = await findSourceMaps(dir);
  assert.equal(maps.length, 2);
  assert.ok(maps.every((m) => m.endsWith(".map")));

  const removed = await removeSourceMaps(dir);
  assert.equal(removed.length, 2);
  assert.ok(!fs.existsSync(path.join(dir, "assets", "a.js.map")));
  assert.ok(!fs.existsSync(path.join(dir, "b.css.map")));
  assert.ok(fs.existsSync(path.join(dir, "assets", "a.js")));
  assert.ok(fs.existsSync(path.join(dir, "b.css")));
  await fsp.rm(dir, { recursive: true, force: true });
});

test("findMappingReferences reports references in html/js/css", async () => {
  const dir = await tmpDir("molted-refs-");
  await fsp.writeFile(path.join(dir, "index.html"), '<script src="./a.js"></script>');
  await fsp.writeFile(path.join(dir, "a.js"), '//# sourceMappingURL=a.js.map\n');
  await fsp.writeFile(path.join(dir, "b.css"), '/*# sourceMappingURL=b.css.map */');
  const hits = await findMappingReferences(dir);
  const files = hits.map((h) => path.basename(h.file)).sort();
  assert.deepEqual(files, ["a.js", "b.css"]);
  await fsp.rm(dir, { recursive: true, force: true });
});

test("writeFileAtomic replaces a file and never leaves temp files", async () => {
  const dir = await tmpDir("molted-atomic-");
  const file = path.join(dir, "momentum.html");
  await writeFileAtomic(file, "one");
  await writeFileAtomic(file, "two");
  assert.equal(await fsp.readFile(file, "utf8"), "two");
  const leftovers = (await fsp.readdir(dir)).filter((f) => f.startsWith("."));
  assert.deepEqual(leftovers, []);
  await fsp.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// publishGuardPlugin: the vite build contract on a throwaway dist
// ---------------------------------------------------------------------------

test("publishGuard removes replaced assets and maps but preserves artifact pages byte-for-byte", async () => {
  const dir = await tmpDir("molted-guard-");
  await fsp.mkdir(path.join(dir, "assets"), { recursive: true });
  await fsp.mkdir(path.join(dir, "fonts"), { recursive: true });
  const pages = {
    "momentum.html": "<html>sentinel artifact A</html>\n",
    "momentum.local.html": "<html>sentinel local B</html>\n",
  };
  for (const [name, content] of Object.entries(pages)) {
    await fsp.writeFile(path.join(dir, name), content);
  }
  await fsp.writeFile(path.join(dir, "index.html"), "<html>site</html>");
  await fsp.writeFile(path.join(dir, "fonts", "nunito.woff2"), "FONT");
  // Previous release: hashed chunks that must leave the publish directory.
  await fsp.writeFile(path.join(dir, "assets", "old-AAAA.js"), "old");
  await fsp.writeFile(path.join(dir, "assets", "old-AAAA.css"), "old{}");
  await fsp.writeFile(path.join(dir, "assets", "old-AAAA.js.map"), "{}");

  const plugin = publishGuardPlugin({ distDir: dir, log: () => {} });
  await plugin.buildStart();

  assert.ok(!fs.existsSync(path.join(dir, "assets", "old-AAAA.js")), "old chunk removed");
  assert.ok(!fs.existsSync(path.join(dir, "assets", "old-AAAA.css")), "old css removed");
  assert.ok(!fs.existsSync(path.join(dir, "assets")), "assets directory replaced wholesale");
  assert.equal(await fsp.readFile(path.join(dir, "momentum.html"), "utf8"), pages["momentum.html"]);
  assert.equal(await fsp.readFile(path.join(dir, "momentum.local.html"), "utf8"), pages["momentum.local.html"]);
  assert.ok(fs.existsSync(path.join(dir, "index.html")));
  assert.ok(fs.existsSync(path.join(dir, "fonts", "nunito.woff2")));

  // Simulate the newly emitted build: chunks plus hidden-map leftovers / refs.
  await fsp.mkdir(path.join(dir, "assets"), { recursive: true });
  await fsp.writeFile(path.join(dir, "assets", "new-BBBB.js"), 'console.log(1);\n//# sourceMappingURL=new-BBBB.js.map\n');
  await fsp.writeFile(path.join(dir, "assets", "new-BBBB.js.map"), '{"version":3}');
  await fsp.writeFile(path.join(dir, "assets", "new-BBBB.css"), 'a{}\n/*# sourceMappingURL=new-BBBB.css.map */\n');
  await plugin.closeBundle();

  assert.equal((await findSourceMaps(dir)).length, 0, "no map survives closeBundle");
  assert.equal((await findMappingReferences(dir)).length, 0, "no mapping reference survives");
  const js = await fsp.readFile(path.join(dir, "assets", "new-BBBB.js"), "utf8");
  assert.ok(js.includes("console.log(1)") && !js.includes("sourceMappingURL"));
  assert.equal(await fsp.readFile(path.join(dir, "momentum.html"), "utf8"), pages["momentum.html"]);
  assert.equal(await fsp.readFile(path.join(dir, "momentum.local.html"), "utf8"), pages["momentum.local.html"]);

  await fsp.rm(dir, { recursive: true, force: true });
});

test("sanitizePublishedDir is a no-op on a clean tree", async () => {
  const dir = await tmpDir("molted-clean-");
  await fsp.writeFile(path.join(dir, "index.html"), "<html></html>");
  await fsp.mkdir(path.join(dir, "assets"));
  await fsp.writeFile(path.join(dir, "assets", "a.js"), "console.log(1)");
  const result = await sanitizePublishedDir(dir);
  assert.deepEqual(result.removedMaps, []);
  assert.deepEqual(result.strippedFiles, []);
  await fsp.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Real artifact exports (the existing npm scripts, no new entry points)
// ---------------------------------------------------------------------------

test("build:artifact --local generates momentum.local.html with /node_modules libraries and no maps", () => {
  const r = runArtifact(["--local"]);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const file = path.join(defaultDistDir, "momentum.local.html");
  assert.ok(fs.existsSync(file), "momentum.local.html exists");
  const html = fs.readFileSync(file, "utf8");
  assert.ok(html.includes('<div id="root"></div>'), "self-contained page shell");
  assert.ok(html.includes("/node_modules/react/"), "local build uses /node_modules libraries");
  assert.ok(!html.includes("cdn.jsdelivr.net"), "local build does not use the CDN");
  assert.ok(!html.includes("sourceMappingURL"), "artifact page has no mapping reference");
});

test("build:artifact generates momentum.html from the CDN and leaves the local page byte-identical", () => {
  const localFile = path.join(defaultDistDir, "momentum.local.html");
  const localBefore = fs.readFileSync(localFile);
  const r = runArtifact();
  assert.equal(r.status, 0, r.stderr || r.stdout);

  const pageFile = path.join(defaultDistDir, "momentum.html");
  assert.ok(fs.existsSync(pageFile), "momentum.html exists");
  const html = fs.readFileSync(pageFile, "utf8");
  assert.ok(html.includes("cdn.jsdelivr.net/npm/react@"), "default export uses the jsDelivr CDN");
  assert.ok(!html.includes("/node_modules/react/"), "CDN export does not reference /node_modules");
  assert.ok(!html.includes("sourceMappingURL"), "artifact page has no mapping reference");

  assert.deepEqual(fs.readFileSync(localFile), localBefore, "the other export page is untouched");
});

test("rebuilding the local page leaves momentum.html byte-identical and the publish dir map-free", () => {
  const pageFile = path.join(defaultDistDir, "momentum.html");
  const pageBefore = fs.readFileSync(pageFile);
  const r = runArtifact(["--local"]);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.deepEqual(fs.readFileSync(pageFile), pageBefore, "updating the local page keeps momentum.html");

  return findSourceMaps(defaultDistDir).then((maps) => {
    assert.deepEqual(maps, [], "artifact exports leave no .map in dist");
  });
});

// ---------------------------------------------------------------------------
// Sentry upload + accurate source resolution over a loopback mock
// ---------------------------------------------------------------------------

// Minimal Source Map VLQ decoder / mapper (no third-party dependency).
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeVlqSegment(text) {
  const values = [];
  let result = 0;
  let shift = 0;
  for (let i = 0; i < text.length; i++) {
    const digit = B64.indexOf(text[i]);
    const continuation = digit & 32;
    result += (digit & 31) << shift;
    if (continuation) {
      shift += 5;
    } else {
      const negative = result & 1;
      const value = result >> 1;
      values.push(negative ? -value : value);
      result = 0;
      shift = 0;
    }
  }
  return values;
}

function decodeMappings(map) {
  const segments = [];
  let generatedLine = 0;
  // Source/original/name deltas accumulate across the WHOLE mapping stream;
  // only the generated column resets at every line (';').
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  for (const line of map.mappings.split(";")) {
    generatedLine += 1;
    let generatedColumn = 0;
    if (!line) continue;
    for (const segment of line.split(",")) {
      if (!segment) continue;
      const v = decodeVlqSegment(segment);
      generatedColumn += v[0];
      if (v.length >= 4) {
        sourceIndex += v[1];
        originalLine += v[2];
        originalColumn += v[3];
      }
      if (v.length >= 5) nameIndex += v[4];
      segments.push({
        generatedLine,
        generatedColumn,
        sourceIndex,
        originalLine: originalLine + 1,
        originalColumn,
        nameIndex,
      });
    }
  }
  return segments;
}

function originalPositionFor(segments, line, column) {
  let best = null;
  for (const s of segments) {
    if (s.generatedLine < line) continue;
    if (s.generatedLine > line) break;
    if (s.generatedColumn <= column) {
      if (!best || s.generatedColumn > best.generatedColumn) best = s;
    } else {
      break;
    }
  }
  return best;
}

function parseMultipartFiles(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!match) return [];
  const boundary = Buffer.from(`--${match[1] || match[2].trim()}`);
  const files = [];
  let cursor = body.indexOf(boundary);
  while (cursor !== -1) {
    const next = body.indexOf(boundary, cursor + boundary.length);
    if (next === -1) break;
    let part = body.subarray(cursor + boundary.length, next);
    if (part.subarray(0, 2).equals(Buffer.from("\r\n"))) part = part.subarray(2);
    if (part.subarray(part.length - 2).equals(Buffer.from("\r\n"))) part = part.subarray(0, -2);
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.toString("utf8", 0, headerEnd);
      const content = part.subarray(headerEnd + 4);
      const filename = /filename="([^"]+)"/i.exec(headers)?.[1];
      if (filename) files.push({ filename: path.basename(filename), content });
    }
    cursor = next;
  }
  return files;
}

function startMockSentry() {
  const uploaded = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://127.0.0.1");
      const p = url.pathname;
      const now = new Date().toISOString();
      let payload = {};
      if (req.method === "GET" && p.includes("/chunk-upload")) {
        payload = {
          url: `http://127.0.0.1:${server.address().port}${p}`,
          chunkSize: 8 * 1024 * 1024,
          chunksPerRequest: 64,
          maxFileSize: 2 * 1024 * 1024 * 1024,
          maxRequestSize: 40 * 1024 * 1024,
          maxWait: 60,
          hashAlgorithm: "sha1",
          concurrency: 4,
          compression: ["gzip"],
        };
      } else if (p.includes("/files/") && req.method === "POST") {
        uploaded.push(...parseMultipartFiles(body, req.headers["content-type"]));
        payload = { id: `file-${uploaded.length}`, name: "upload", sha1: "a".repeat(40), size: body.length, dateCreated: now, headers: {} };
      } else if (p.includes("/files/") && req.method === "GET") {
        payload = [];
      } else if (p.endsWith("/releases/") || /\/releases\/?$/.test(p)) {
        let version = "mock-release";
        try { version = JSON.parse(body.toString("utf8")).version || version; } catch {}
        payload = {
          id: "rel-1", version, shortVersion: version, ref: version,
          dateCreated: now, dateReleased: now, dateFinished: null,
          lastEvent: null, lastCommit: null, newGroups: 0, commitCount: 0,
          projects: [{ id: "1", name: "molted-app", slug: "molted-app" }],
        };
      } else if (p.includes("/commits") || p.includes("/repos")) {
        payload = [];
      } else {
        payload = {};
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, uploaded }));
  });
}

function runViteBuildWith(env) {
  const viteBin = resolveViteBin();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [viteBin, "build"], {
      cwd: appRoot,
      env: { ...process.env, ...env },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

function resolveViteBin() {
  const candidates = [
    path.join(appRoot, "node_modules", "vite", "bin", "vite.js"),
    path.join(appRoot, "..", "node_modules", "vite", "bin", "vite.js"),
    path.join(appRoot, "..", "..", "node_modules", "vite", "bin", "vite.js"),
  ];
  const viteBin = candidates.find((p) => fs.existsSync(p));
  assert.ok(viteBin, "vite bin resolved for the build E2E tests");
  return viteBin;
}

function spawnCommand(command, args, { env = {}, timeoutMs = 150_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: appRoot, env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

test("Sentry upload build ships maps to a Sentry-compatible endpoint and resolves exact source positions", async () => {
  const mock = await startMockSentry();
  const prepDir = await tmpDir("molted-sentry-prep-");
  try {
    const result = await runViteBuildWith({
      SENTRY_AUTH_TOKEN: "test-token",
      SENTRY_URL: `http://127.0.0.1:${mock.port}`,
      SENTRY_ORG: "molted",
      SENTRY_PROJECT: "molted-app",
      SENTRY_TEST_OVERRIDE_TEMP_DIR: prepDir,
    });

    assert.equal(result.code, 0, `token build exits 0\n${result.output.slice(-4000)}`);
    assert.ok(
      /Successfully uploaded source maps to Sentry/.test(result.output),
      `plugin reports a successful upload\n${result.output.slice(-4000)}`,
    );

    // The mock received the three debug-id bundles + their maps.
    const mapParts = mock.uploaded.filter((f) => f.filename.endsWith(".map"));
    const jsParts = mock.uploaded.filter((f) => f.filename.endsWith(".js"));
    assert.ok(mapParts.length >= 3, `mock received >=3 maps (got ${mapParts.length}: ${mapParts.map((f) => f.filename).join(", ")})`);
    assert.ok(jsParts.length >= 3, `mock received >=3 scripts (got ${jsParts.length})`);

    // Pair the lazy ClerkGate chunk's script with its map (the 94th source line
    // is the "Un ultim pas" heading in src/screens/ClerkGate.jsx).
    let pair = null;
    for (const mapPart of mapParts) {
      const map = JSON.parse(mapPart.content.toString("utf8"));
      if ((map.sources || []).some((s) => s.endsWith("src/screens/ClerkGate.jsx"))) {
        const base = mapPart.filename.replace(/\.map$/, "");
        const jsPart = jsParts.find((j) => j.filename === base);
        assert.ok(jsPart, `uploaded script ${base} paired with its map`);
        pair = { map, js: jsPart.content.toString("utf8"), name: mapPart.filename };
        break;
      }
    }
    assert.ok(pair, "an uploaded map covers the lazy ClerkGate chunk");
    assert.ok(pair.map.sourcesContent.some((c) => c && c.includes("legal-continue")), "map carries original sourcesContent");
    assert.ok(pair.map.debug_id && pair.map.debugId, "map carries the debug id");

    const marker = "Un ultim pas";
    const offset = pair.js.indexOf(marker);
    assert.ok(offset > 0, "minified lazy bundle contains the known marker");
    const before = pair.js.slice(0, offset);
    const generatedLine = before.split("\n").length;
    const generatedColumn = offset - before.lastIndexOf("\n") - 1;

    const segments = decodeMappings(pair.map);
    const resolved = originalPositionFor(segments, generatedLine, generatedColumn);
    assert.ok(resolved, "mapping resolves the marker position");
    const sourceName = pair.map.sources[resolved.sourceIndex];
    assert.ok(sourceName.endsWith("src/screens/ClerkGate.jsx"), `resolved source is ClerkGate.jsx (got ${sourceName})`);
    assert.equal(resolved.originalLine, 94, `accurate line 94 (got ${resolved.originalLine})`);
    // The segment starts at the opening quote of the string literal (source col 76,
    // 0-based); the marker's U is at col 77 inside that mapped range.
    assert.ok(resolved.originalColumn === 76 || resolved.originalColumn === 77, `accurate column near 76-77 (got ${resolved.originalColumn})`);

    // The published dist tree of this build is map-free as well.
    assert.deepEqual(await findSourceMaps(defaultDistDir), [], "token build leaves no .map in dist after upload");
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
    await fsp.rm(prepDir, { recursive: true, force: true });
  }
}, 180_000);

test("site build and a single artifact export overlapping both land in dist and stay map-free", async () => {
  const viteBin = resolveViteBin();
  // Force the no-upload path even if the outer environment carries a token.
  const noSentryEnv = { SENTRY_AUTH_TOKEN: "", SENTRY_URL: "" };

  const [site, artifact] = await Promise.all([
    spawnCommand(process.execPath, [viteBin, "build"], { env: noSentryEnv }),
    spawnCommand(process.execPath, [scriptPath], { env: noSentryEnv }),
  ]);

  assert.equal(site.code, 0, `overlapping site build succeeds\n${site.output.slice(-3000)}`);
  assert.equal(artifact.code, 0, `overlapping artifact export succeeds\n${artifact.output.slice(-3000)}`);

  const dist = defaultDistDir;
  const indexHtml = fs.readFileSync(path.join(dist, "index.html"), "utf8");
  const entryMatch = /src="(\.\/assets\/[^"]+\.js)"/.exec(indexHtml);
  assert.ok(entryMatch, "site index.html references an entry script");
  assert.ok(fs.existsSync(path.join(dist, entryMatch[1].replace(/^\.\//, ""))), "entry script exists after the overlap");

  const page = fs.readFileSync(path.join(dist, "momentum.html"), "utf8");
  assert.ok(page.includes('<div id="root"></div>'), "the overlapping artifact export is the full page");
  assert.ok(page.includes("cdn.jsdelivr.net"), "the default artifact variant was produced");

  assert.deepEqual(await findSourceMaps(dist), [], "the merged publish directory has no .map files");
  assert.deepEqual(await findMappingReferences(dist), [], "no mapping references remain in public assets");
}, 180_000);
