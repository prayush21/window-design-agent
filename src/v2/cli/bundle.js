import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT_DIR, resolveConfig, resolvePath } from "../config.js";
import { readReviews, reviewsFile } from "../reviews.js";
import { readTraceFiles } from "../trace-index.js";

// Moving study data off the machine that served it (the Windows laptop) without
// copying folders by hand:
//
//   on the laptop:   npm run v2:bundle            → var/bundles/traces-<time>.tgz
//   on your Mac:     npm run v2:import -- <file>   → merged into this traces/
//
// A bundle holds the traces, saved sessions, reviews, and only the renders and
// uploaded photos those traces point at. Import never overwrites newer data: a
// trace is replaced only by a copy updated later, and reviews merge per session.
// Uses the system `tar` (built into macOS and Windows 10+).

const USAGE = `Usage:
  npm run v2:bundle -- [--since YYYY-MM-DD] [--out file.tgz]
  npm run v2:import -- <bundle.tgz> [--dry-run]
`;

export async function main(argv = process.argv.slice(2)) {
  // package.json runs `bundle.js bundle …` (v2:bundle) or `bundle.js import …` (v2:import).
  const command = argv[0] === "import" ? "import" : "bundle";
  const rest = ["import", "bundle"].includes(argv[0]) ? argv.slice(1) : argv;
  if (rest.includes("--help")) return process.stdout.write(USAGE), 0;
  const config = resolveConfig({ mode: "mock" });
  const dirs = { traces: resolvePath(config, "traces"), renders: resolvePath(config, "renders"), uploads: resolvePath(config, "uploads") };

  if (command === "import") {
    const file = rest.find((a) => !a.startsWith("--"));
    if (!file) return process.stderr.write(USAGE), 1;
    const report = importBundle(path.resolve(process.cwd(), file), dirs, { dryRun: rest.includes("--dry-run") });
    process.stdout.write(`${rest.includes("--dry-run") ? "would import" : "imported"}  ${JSON.stringify(report)}\n`);
    return 0;
  }

  const args = { since: null, out: null };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--since") args.since = rest[(i += 1)];
    else if (rest[i] === "--out") args.out = rest[(i += 1)];
    else return process.stderr.write(`Unknown option ${rest[i]}\n${USAGE}`), 1;
  }
  const out = args.out ? path.resolve(process.cwd(), args.out) : path.join(ROOT_DIR, "var", "bundles", `traces-${new Date().toISOString().replace(/[:.]/g, "-")}.tgz`);
  const report = createBundle(dirs, out, args);
  process.stdout.write(`bundle  ${path.relative(ROOT_DIR, out) || out}\n  ${report.traces} traces, ${report.renders} renders, ${report.uploads} uploads, ${report.reviews} reviews\n`);
  return 0;
}

export function createBundle(dirs, out, { since = null } = {}) {
  const traces = readTraceFiles(dirs.traces).filter((t) => !since || t.startedAt >= new Date(since).toISOString());
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "v2-bundle-"));
  try {
    const put = (from, rel) => {
      if (!fs.existsSync(from)) return false;
      const to = path.join(staging, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      return true;
    };
    let renders = 0;
    let uploads = 0;
    for (const t of traces) {
      put(path.join(dirs.traces, `${t.sessionId}.json`), path.join("traces", `${t.sessionId}.json`));
      put(path.join(dirs.traces, "sessions", `${t.sessionId}.session.json`), path.join("traces", "sessions", `${t.sessionId}.session.json`));
      for (const r of t.renders || []) if (r.imagePath && put(path.join(dirs.renders, r.imagePath), path.join("renders", r.imagePath))) renders += 1;
      // Eval-room photos are in git; only an uploaded photo has to travel.
      if (!t.roomPhoto?.roomId && t.roomPhoto?.path) {
        const name = path.basename(t.roomPhoto.path);
        if (put(path.join(dirs.uploads, name), path.join("uploads", name))) uploads += 1;
      }
    }
    const ids = new Set(traces.map((t) => t.sessionId));
    const reviews = Object.fromEntries(Object.entries(readReviews(dirs.traces).reviews).filter(([id]) => ids.has(id)));
    fs.mkdirSync(path.join(staging, "traces", "reviews"), { recursive: true });
    fs.writeFileSync(path.join(staging, "traces", "reviews", "notes.json"), `${JSON.stringify({ version: 1, reviews }, null, 2)}\n`);
    fs.writeFileSync(path.join(staging, "bundle.json"), `${JSON.stringify({ bundleVersion: 1, createdAt: new Date().toISOString(), since, traces: traces.length }, null, 2)}\n`);

    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync("tar", ["-czf", out, "-C", staging, "."], { stdio: "ignore" });
    return { traces: traces.length, renders, uploads, reviews: Object.keys(reviews).length };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function importBundle(file, dirs, { dryRun = false } = {}) {
  if (!fs.existsSync(file)) throw new Error(`No such bundle: ${file}`);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "v2-import-"));
  try {
    execFileSync("tar", ["-xzf", file, "-C", staging], { stdio: "ignore" });
    removeLinks(staging); // a link inside a bundle could point anywhere on this machine
    if (!fs.existsSync(path.join(staging, "bundle.json"))) throw new Error("Not a v2 trace bundle (no bundle.json).");
    // A bundle is data: refuse anything that is not a plain file in the expected folders.
    const safe = (name) => /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith(".");
    const report = { added: 0, updated: 0, skippedOlder: 0, renders: 0, uploads: 0, reviews: 0 };

    const incoming = readTraceFiles(path.join(staging, "traces"));
    for (const t of incoming) {
      if (!safe(`${t.sessionId}.json`)) continue;
      const target = path.join(dirs.traces, `${t.sessionId}.json`);
      const local = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : null;
      if (local && local.updatedAt >= t.updatedAt) {
        report.skippedOlder += 1;
        continue;
      }
      report[local ? "updated" : "added"] += 1;
      if (dryRun) continue;
      copy(path.join(staging, "traces", `${t.sessionId}.json`), target);
      copy(path.join(staging, "traces", "sessions", `${t.sessionId}.session.json`), path.join(dirs.traces, "sessions", `${t.sessionId}.session.json`));
    }
    for (const [sub, key, dir] of [["renders", "renders", dirs.renders], ["uploads", "uploads", dirs.uploads]]) {
      const from = path.join(staging, sub);
      if (!fs.existsSync(from)) continue;
      for (const name of fs.readdirSync(from).filter(safe)) {
        if (fs.existsSync(path.join(dir, name))) continue; // content-addressed: same name, same image
        report[key] += 1;
        if (!dryRun) copy(path.join(from, name), path.join(dir, name));
      }
    }
    // Reviews merge per session; the later review wins.
    const theirs = readReviews(path.join(staging, "traces")).reviews;
    const mine = readReviews(dirs.traces);
    for (const [id, review] of Object.entries(theirs)) {
      if (!mine.reviews[id] || mine.reviews[id].reviewedAt < review.reviewedAt) {
        mine.reviews[id] = review;
        report.reviews += 1;
      }
    }
    if (!dryRun && report.reviews) {
      fs.mkdirSync(path.dirname(reviewsFile(dirs.traces)), { recursive: true });
      fs.writeFileSync(reviewsFile(dirs.traces), `${JSON.stringify(mine, null, 2)}\n`);
    }
    return report;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function removeLinks(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) removeLinks(full);
    else if (!entry.isFile()) fs.rmSync(full, { force: true });
  }
}

function copy(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code || 0),
    (error) => {
      process.stderr.write(`${error.stack || error.message}\n`);
      process.exit(1);
    }
  );
}
