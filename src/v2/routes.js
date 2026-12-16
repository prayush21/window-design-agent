import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMimeType } from "../catalog.js";
import { evalPaths, listRoomPhotos } from "../eval/label-api.js";
import { isOwner } from "../access.js";
import { ROOT_DIR, catalogDir, resolveConfig, resolvePath } from "./config.js";
import { testerInfo } from "./provenance.js";
import { appendRating, readReviews, saveReview } from "./reviews.js";
import { listSessions, roomPhotoUrl } from "./trace-index.js";

const tracesDir = () => resolvePath(resolveConfig(), "traces");

// Validation errors from a small write are the caller's mistake (400), not a crash.
function badRequestOr(res, fn) {
  try {
    return sendJson(res, fn());
  } catch (error) {
    return sendJson(res, { error: error.message }, 400);
  }
}
import { runSession } from "./engine.js";
import { ORCHESTRATORS } from "./orchestrators/index.js";
import { createSession, loadSession } from "./session.js";
import { toolDefinitions } from "./stages/index.js";
import { GUIDELINES } from "./guidelines.js";
import { loadCatalogIndex } from "./catalog-index.js";
import { listRenders, readCritiqueLabels, readPairwise, saveCritiqueLabel, savePairwise, v1TopPicks, v2EvalPaths } from "../eval/v2-labels.js";

// /api/v2/* and the v2 UI. Mounted by src/server.js ahead of v1's static handler;
// v1 routes are untouched. Mode comes from the environment: mock unless the user
// started the server with DESIGN_AGENT_LIVE=1.

const MAX_BODY_BYTES = 24 * 1024 * 1024;

export async function handleV2Request(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  try {
    if (req.method === "GET" && (url.pathname === "/v2" || url.pathname === "/v2/")) {
      return sendFile(res, path.join(ROOT_DIR, "public", "v2", "index.html"));
    }
    if (req.method === "GET" && url.pathname === "/v2/report") {
      const file = path.join(resolvePath(resolveConfig(), "traces"), "report", "index.html");
      if (!fs.existsSync(file)) return sendJson(res, { error: "No report yet. Run: npm run v2:report" }, 404);
      return sendFile(res, file);
    }
    if (req.method === "GET" && url.pathname.startsWith("/v2-renders/")) {
      const config = resolveConfig();
      return serveUnder(res, resolvePath(config, "renders"), url.pathname.replace(/^\/v2-renders\//, ""));
    }
    if (req.method === "GET" && url.pathname.startsWith("/v2-uploads/")) {
      const config = resolveConfig();
      return serveUnder(res, resolvePath(config, "uploads"), url.pathname.replace(/^\/v2-uploads\//, ""));
    }
    if (!url.pathname.startsWith("/api/v2/")) return false;

    if (route === "GET /api/v2/config") {
      const config = resolveConfig();
      return sendJson(res, {
        mode: config.mode,
        liveAllowed: config.liveAllowed,
        stages: config.stages,
        budget: config.budget,
        orchestrators: Object.keys(ORCHESTRATORS),
        roomTypes: Object.entries(GUIDELINES.rooms).map(([id, room]) => ({ id, label: room.label }))
      });
    }
    if (route === "GET /api/v2/rooms") {
      return sendJson(res, { rooms: listRoomPhotos(evalPaths(ROOT_DIR).roomsDir) });
    }
    if (route === "GET /api/v2/tools") {
      return sendJson(res, { tools: toolDefinitions() });
    }
    if (route === "POST /api/v2/sessions") {
      return await startSession(req, res, url);
    }
    const sessionMatch = url.pathname.match(/^\/api\/v2\/sessions\/([A-Za-z0-9_-]+)(\/react)?$/);
    if (sessionMatch && req.method === "GET" && !sessionMatch[2]) {
      const file = sessionFile(sessionMatch[1]);
      if (!fs.existsSync(file)) return sendJson(res, { error: "Session not found." }, 404);
      return sendJson(res, publicSession(loadSession(file)));
    }
    if (sessionMatch && req.method === "POST" && sessionMatch[2]) {
      return await reactToSession(req, res, url, sessionMatch[1]);
    }
    // The tester's own satisfaction/confidence after a pick. Not paid, not owner-only.
    const ratingMatch = url.pathname.match(/^\/api\/v2\/sessions\/([A-Za-z0-9_-]+)\/rating$/);
    if (ratingMatch && req.method === "POST") {
      const body = await readJson(req);
      return badRequestOr(res, () => ({ saved: appendRating(tracesDir(), ratingMatch[1], body, requestTester(req, body)) }));
    }
    if (url.pathname.startsWith("/api/v2/eval/")) {
      return await handleEval(req, res, route);
    }
    if (route === "GET /api/v2/traces") {
      return sendJson(res, { traces: listTraces() });
    }
    const traceMatch = url.pathname.match(/^\/api\/v2\/traces\/([A-Za-z0-9_-]+)$/);
    if (traceMatch && req.method === "GET") {
      const file = path.join(tracesDir(), `${traceMatch[1]}.json`);
      if (!fs.existsSync(file)) return sendJson(res, { error: "Trace not found." }, 404);
      const trace = JSON.parse(fs.readFileSync(file, "utf8"));
      const review = readReviews(tracesDir()).reviews[trace.sessionId] ?? null;
      return sendJson(res, { ...trace, roomPhotoUrl: roomPhotoUrl(trace.roomPhoto), review });
    }
    // The owner's review of a session (owner-only: everything under /api/v2/traces is).
    const reviewMatch = url.pathname.match(/^\/api\/v2\/traces\/([A-Za-z0-9_-]+)\/review$/);
    if (reviewMatch && req.method === "POST") {
      const body = await readJson(req);
      return badRequestOr(res, () => ({ saved: saveReview(tracesDir(), reviewMatch[1], body) }));
    }
    return sendJson(res, { error: `No v2 route for ${route}.` }, 404);
  } catch (error) {
    if (!res.headersSent) sendJson(res, { error: error.message }, 500);
    else res.end(`${JSON.stringify({ type: "error", message: error.message })}\n`);
    return true;
  }
}

// `fresh: true` turns the live response cache off for this run.
const runConfig = (body) => resolveConfig(body.fresh ? { cache: { enabled: false } } : {});

async function startSession(req, res, url) {
  const body = await readJson(req);
  const config = runConfig(body);
  const orchestrator = url.searchParams.get("orchestrator") || body.orchestrator || "workflow";

  let roomPhotoPath;
  let roomId = null;
  if (body.roomId) {
    const room = listRoomPhotos(evalPaths(ROOT_DIR).roomsDir).find((r) => r.id === body.roomId);
    if (!room) return sendJson(res, { error: `Unknown room "${body.roomId}".` }, 400);
    roomPhotoPath = path.join("evals", room.photo);
    roomId = room.id;
  } else if (body.imageDataUrl) {
    roomPhotoPath = saveUpload(body.imageDataUrl, resolvePath(config, "uploads"));
  } else {
    return sendJson(res, { error: "Send roomId (an eval room) or imageDataUrl." }, 400);
  }

  const session = createSession({
    roomPhotoPath,
    roomId,
    userInput: { text: body.text || null, roomType: body.roomType || null }
  });
  return streamRun(res, session, { config, orchestrator, tester: requestTester(req, body) });
}

const requestTester = (req, body) => testerInfo(req, body, { owner: isOwner(req) });

async function reactToSession(req, res, url, sessionId) {
  const body = await readJson(req);
  const config = runConfig(body);
  const session = readSession(sessionId);
  session.pendingReaction = body.reaction;
  const orchestrator = url.searchParams.get("orchestrator") || session.orchestrator || "workflow";
  return streamRun(res, session, { config, orchestrator, tester: requestTester(req, body) });
}

// Streams orchestrator events as NDJSON so the UI can show the brief, directions
// and renders as they arrive. The last line carries the whole session.
async function streamRun(res, session, { config, orchestrator, tester }) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  const write = (event) => res.write(`${JSON.stringify(event)}\n`);
  write({ type: "session", sessionId: session.sessionId, mode: config.mode, cache: config.cache.enabled, orchestrator, roomPhoto: photoUrl(session) });
  try {
    await runSession(session, { config, orchestrator, onEvent: write, tester });
  } catch {
    // runSession already emitted an error event and saved the session.
  }
  write({ type: "final", session: publicSession(session) });
  res.end();
  return true;
}

// Labelling (critique agreement) and blind v1-vs-v2 comparison.
async function handleEval(req, res, route) {
  const paths = v2EvalPaths(ROOT_DIR);
  const config = resolveConfig();
  if (route === "GET /api/v2/eval/renders") {
    const labels = readCritiqueLabels(paths.critiqueLabels).labels;
    return sendJson(res, { renders: listRenders(readAllTraces(), labels) });
  }
  if (route === "POST /api/v2/eval/critique-labels") {
    return sendJson(res, { saved: saveCritiqueLabel(paths.critiqueLabels, await readJson(req)) });
  }
  if (route === "GET /api/v2/eval/pairs") {
    const catalog = await loadCatalogIndex({ catalogDir: catalogDir(), cacheDir: resolvePath(config, "cache") });
    const { picks, skipped, runsDir } = v1TopPicks(paths.v1RunsDir, catalog);
    const latest = new Map();
    for (const trace of readAllTraces()) {
      const roomId = trace.roomPhoto?.roomId;
      const top = trace.presentation?.items?.[0];
      if (!roomId || !top) continue;
      if (!latest.has(roomId) || latest.get(roomId).trace.updatedAt < trace.updatedAt) latest.set(roomId, { trace, top });
    }
    const describe = (variantId) => {
      const v = catalog.variants.get(variantId);
      return v && { variantId, productId: v.productId, name: v.name, category: v.category, hex: v.hex, swatchImageUrl: v.swatchImageUrl, productImageUrl: catalog.products.get(v.productId)?.imageUrl };
    };
    const pairs = [...latest.entries()].map(([roomId, { trace, top }]) => ({
      roomId,
      roomPhotoUrl: `/eval-rooms/${encodeURIComponent(path.basename(trace.roomPhoto.path))}`,
      v2: { sessionId: trace.sessionId, mode: trace.mode, proposalId: top.proposalId, renderUrl: top.renderUrl, ...describe(top.visual.variantId) },
      v1: picks[roomId] ? { ...picks[roomId], ...describe(picks[roomId].variantId) } : null
    }));
    return sendJson(res, { pairs, skippedV1Picks: skipped, v1RunsDir: path.relative(ROOT_DIR, runsDir) || runsDir, judgments: readPairwise(paths.pairwise).judgments });
  }
  if (route === "POST /api/v2/eval/pairwise") {
    return sendJson(res, { saved: savePairwise(paths.pairwise, await readJson(req)) });
  }
  return sendJson(res, { error: `No eval route for ${route}.` }, 404);
}

function readAllTraces() {
  const dir = resolvePath(resolveConfig(), "traces");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    .filter((t) => t.traceVersion === 1);
}

function sessionFile(sessionId) {
  return path.join(resolvePath(resolveConfig(), "traces"), "sessions", `${sessionId}.session.json`);
}

function readSession(sessionId) {
  const file = sessionFile(sessionId);
  if (!fs.existsSync(file)) throw new Error(`Session ${sessionId} not found.`);
  return loadSession(file);
}

function publicSession(session) {
  return { ...session, roomPhotoUrl: photoUrl(session) };
}

function photoUrl(session) {
  return roomPhotoUrl(session.input.roomPhoto);
}

// One row per trace for the session browser: enough to filter and to spot the
// sessions worth opening (tester feedback, errors, cost) without loading them all.
// One row per trace for the session browser (shared with v2:export).
function listTraces() {
  return listSessions(tracesDir());
}

function saveUpload(dataUrl, dir) {
  const match = String(dataUrl).match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/);
  if (!match) throw new Error("imageDataUrl must be a base64 JPEG, PNG or WebP data URL.");
  const bytes = Buffer.from(match[2], "base64");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sha.slice(0, 24)}.${match[1] === "jpg" ? "jpeg" : match[1]}`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  return path.relative(ROOT_DIR, file);
}

function serveUnder(res, dir, relative) {
  const file = path.normalize(path.join(dir, decodeURIComponent(relative)));
  if (!file.startsWith(dir)) return sendJson(res, { error: "Forbidden." }, 403);
  return sendFile(res, file);
}

function sendFile(res, file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(res, { error: "Not found." }, 404);
  const type = file.endsWith(".html") ? "text/html; charset=utf-8" : getMimeType(file);
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
  return true;
}

function sendJson(res, body, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body, null, 2));
  return true;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });
    req.on("error", reject);
  });
}
