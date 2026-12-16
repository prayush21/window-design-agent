import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config.js";

// What a trace needs to be read months later: which build ran it, which prompt
// sources, which catalog, and which tester. Without this, two sessions from a study
// cannot be told apart once the code or the catalog has moved on.
//
// Everything here is computed once per process (per catalog) and is cheap to stamp
// on every run.

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");

let build;
/** The git commit this server runs, and whether the tree had local edits. */
export function buildInfo(env = process.env) {
  if (build) return build;
  // A deployed image has no .git; the deploy sets the commit it was built from.
  if (env.DESIGN_AGENT_BUILD_SHA) {
    build = { gitSha: env.DESIGN_AGENT_BUILD_SHA, branch: env.DESIGN_AGENT_BUILD_BRANCH || null, dirty: null };
    return build;
  }
  const git = (...args) => execFileSync("git", args, { cwd: ROOT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    build = {
      gitSha: git("rev-parse", "HEAD"),
      branch: git("rev-parse", "--abbrev-ref", "HEAD"),
      // Tracked files only: untracked traces/ or var/ do not make a build "dirty".
      dirty: git("status", "--porcelain", "--untracked-files=no").length > 0
    };
  } catch {
    build = { gitSha: null, branch: null, dirty: null };
  }
  return build;
}

// The files that hold model instructions. Their content hash changes when a prompt
// does, even before it is committed, which the git SHA alone would miss.
const PROMPT_SOURCES = ["src/v2/stages", "src/v2/agent/prompt.js", "src/v2/guidelines.js", "src/v2/lexicon.js"];

let prompts;
/** sha256 (12 hex) of each prompt-bearing source file, plus one hash over all of them. */
export function promptHashes() {
  if (prompts) return prompts;
  const files = PROMPT_SOURCES.flatMap((rel) => {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) return [];
    if (!fs.statSync(abs).isDirectory()) return [rel];
    return fs.readdirSync(abs).filter((f) => f.endsWith(".js")).sort().map((f) => path.posix.join(rel, f));
  });
  const byFile = Object.fromEntries(files.map((rel) => [rel, sha(fs.readFileSync(path.join(ROOT_DIR, rel))).slice(0, 12)]));
  prompts = { all: sha(JSON.stringify(byFile)).slice(0, 12), byFile };
  return prompts;
}

const catalogs = new WeakMap();
/**
 * A fingerprint of the catalog the run saw: folder name, counts, and a hash over
 * every variant's IDs and swatch file size. Sorted, so file-system order does not
 * change it. Paths are left out, so the same catalog on two machines matches.
 */
export function catalogFingerprint(index, dir) {
  if (!index) return null;
  const name = dir ? path.basename(dir) : null;
  if (catalogs.has(index)) return { ...catalogs.get(index), name };
  const rows = [...index.variants.values()]
    .map((v) => {
      let size = null;
      try {
        size = v.swatchImagePath ? fs.statSync(v.swatchImagePath).size : null;
      } catch {}
      return `${v.productId}|${v.variantId}|${size ?? ""}`;
    })
    .sort();
  const fingerprint = {
    products: index.products.size,
    variants: index.variants.size,
    sha: sha(rows.join("\n")).slice(0, 12)
  };
  catalogs.set(index, fingerprint);
  return { ...fingerprint, name };
}

const TESTER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Who ran a request. `id` is a random ID the browser keeps for itself; `label` is a
 * participant code from the study link (?p=P07). Both are self-reported and only
 * used to group sessions. No IP address is stored.
 */
export function testerInfo(req, body = {}, { owner = false } = {}) {
  const clean = (value) => (typeof value === "string" && TESTER_ID.test(value.trim()) ? value.trim() : null);
  return {
    id: clean(body.tester?.id),
    label: clean(body.tester?.label),
    owner,
    userAgent: req?.headers?.["user-agent"] ? String(req.headers["user-agent"]).slice(0, 200) : null
  };
}

/** One provenance entry: stamped on every run (a reaction is a new run). */
export function runProvenance({ catalog, catalogDir, tester, round, orchestrator }) {
  return {
    at: new Date().toISOString(),
    round,
    orchestrator,
    build: buildInfo(),
    prompts: promptHashes().all,
    catalog: catalogFingerprint(catalog, catalogDir),
    tester: tester || null
  };
}
