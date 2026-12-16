import fs from "node:fs";
import path from "node:path";

// Two kinds of human judgement on a session, stored next to the traces (not in git:
// they quote participants and point at traces that are not committed either):
//
//   traces/reviews/notes.json   the owner's review of a session: a 1-5 quality
//                               rating, short tags, a free-text note
//   trace.ratings[]             the tester's own answers after picking a design:
//                               satisfaction and confidence, 1-5 (the study plan's
//                               person-level outcomes)
//
// Both are written by small, validated calls, never by the agent.

export const SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/;
const TAG = /^[a-z0-9][a-z0-9 _-]{0,31}$/;

export function reviewsFile(tracesDir) {
  return path.join(tracesDir, "reviews", "notes.json");
}

export function readReviews(tracesDir) {
  const file = reviewsFile(tracesDir);
  if (!fs.existsSync(file)) return { version: 1, reviews: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Saves (replaces) the owner's review of one session. Empty review = deleted. */
export function saveReview(tracesDir, sessionId, body = {}) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error("Bad session id.");
  if (!fs.existsSync(path.join(tracesDir, `${sessionId}.json`))) throw new Error("No trace for that session.");
  const rating = body.rating == null || body.rating === "" ? null : Number(body.rating);
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) throw new Error("rating must be 1-5 or empty.");
  const tags = [...new Set((Array.isArray(body.tags) ? body.tags : String(body.tags || "").split(","))
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean))];
  const badTag = tags.find((t) => !TAG.test(t));
  if (badTag) throw new Error(`Tag "${badTag}" must be short lowercase words.`);
  const note = String(body.note || "").slice(0, 4000);

  const store = readReviews(tracesDir);
  if (rating === null && tags.length === 0 && !note.trim()) {
    delete store.reviews[sessionId];
  } else {
    store.reviews[sessionId] = { rating, tags: tags.slice(0, 12), note, reviewedAt: new Date().toISOString() };
  }
  writeJson(reviewsFile(tracesDir), store);
  return store.reviews[sessionId] ?? null;
}

/**
 * Validates a tester's post-pick answers. Returns the entry to append to the trace.
 * proposalId must be one the session presented.
 */
export function testerRating(trace, body = {}, tester = null) {
  const scale = (value, name) => {
    if (value == null || value === "") return null;
    const n = Number(value);
    if (!(Number.isInteger(n) && n >= 1 && n <= 5)) throw new Error(`${name} must be 1-5.`);
    return n;
  };
  const satisfaction = scale(body.satisfaction, "satisfaction");
  const confidence = scale(body.confidence, "confidence");
  if (satisfaction === null && confidence === null) throw new Error("Send satisfaction or confidence (1-5).");
  const presented = new Set((trace.presentation?.items || []).map((i) => i.proposalId));
  const proposalId = body.proposalId ?? null;
  if (proposalId !== null && !presented.has(proposalId)) throw new Error("That design was not shown in this session.");
  return {
    proposalId,
    round: trace.presentation?.round ?? null,
    satisfaction,
    confidence,
    comment: body.comment ? String(body.comment).slice(0, 1000) : null,
    testerId: tester?.id ?? null,
    at: new Date().toISOString()
  };
}

/** Appends a tester rating to the trace file in place (the agent is not running). */
export function appendRating(tracesDir, sessionId, body, tester) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error("Bad session id.");
  const file = path.join(tracesDir, `${sessionId}.json`);
  if (!fs.existsSync(file)) throw new Error("Session not found.");
  const trace = JSON.parse(fs.readFileSync(file, "utf8"));
  const entry = testerRating(trace, body, tester);
  trace.ratings = [...(trace.ratings || []), entry];
  trace.updatedAt = new Date().toISOString();
  writeJson(file, trace);
  return entry;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename, so a crash never leaves half a file where the reviews were.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}
