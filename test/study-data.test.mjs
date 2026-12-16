import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePath } from "../src/v2/config.js";
import { runSession } from "../src/v2/engine.js";
import { appendRating, readReviews, saveReview } from "../src/v2/reviews.js";
import { listSessions } from "../src/v2/trace-index.js";
import { exportTraces, toCsv } from "../src/v2/cli/export.js";
import { createBundle, importBundle } from "../src/v2/cli/bundle.js";
import { testerInfo } from "../src/v2/provenance.js";
import { evalRooms, newSession, testConfig } from "./helpers.mjs";

// The study-data path: a tester picks and rates, the owner reviews, the data is
// exported to CSV and moved between machines as a bundle.

async function pickedSession(config) {
  const session = newSession(evalRooms()[0]);
  await runSession(session, { config, tester: testerInfo(null, { tester: { id: "t-1", label: "P01" } }) });
  const proposalId = session.presentation.items[0].proposalId;
  session.pendingReaction = { kind: "pick", proposalId };
  const { traceFile } = await runSession(session, { config });
  return { session, proposalId, traceFile };
}

test("a tester rating is stored in the trace and survives the next trace write", async () => {
  const config = testConfig();
  const dir = resolvePath(config, "traces");
  const { session, proposalId, traceFile } = await pickedSession(config);

  const saved = appendRating(dir, session.sessionId, { proposalId, satisfaction: 4, confidence: "3", comment: "=cmd()" }, { id: "t-1" });
  assert.equal(saved.satisfaction, 4);
  assert.equal(saved.confidence, 3);
  assert.throws(() => appendRating(dir, session.sessionId, { proposalId, satisfaction: 6 }), /1-5/);
  assert.throws(() => appendRating(dir, session.sessionId, { proposalId: "not-shown", satisfaction: 3 }), /not shown/);
  assert.throws(() => appendRating(dir, session.sessionId, {}), /satisfaction or confidence/);

  // Another run writing the trace must not drop a rating it never loaded.
  const before = JSON.parse(fs.readFileSync(traceFile, "utf8")).provenance.runs.length;
  session.pendingReaction = { kind: "feedback", proposalId: null, text: "warmer" };
  session.cursor.next = "await-reaction";
  await runSession(session, { config }).catch(() => {});
  const trace = JSON.parse(fs.readFileSync(traceFile, "utf8"));
  assert.equal(trace.provenance.runs.length, before + 1, "the trace was written again");
  assert.equal(trace.ratings.length, 1);
  assert.equal(trace.traceSchemaErrors, undefined, JSON.stringify(trace.traceSchemaErrors));
});

test("the owner's review is validated, listed, and cleared when emptied", async () => {
  const config = testConfig();
  const dir = resolvePath(config, "traces");
  const { session } = await pickedSession(config);

  const review = saveReview(dir, session.sessionId, { rating: "4", tags: "Good, slow, good", note: "fine" });
  assert.deepEqual(review.tags, ["good", "slow"]);
  assert.throws(() => saveReview(dir, session.sessionId, { rating: 9 }), /rating/);
  assert.throws(() => saveReview(dir, session.sessionId, { tags: "<b>" }), /Tag/);
  assert.throws(() => saveReview(dir, "../etc", { rating: 3 }), /session id/);

  const row = listSessions(dir).find((r) => r.sessionId === session.sessionId);
  assert.deepEqual(row.review, { rating: 4, tags: ["good", "slow"], hasNote: true });
  assert.equal(row.picked, true);

  assert.equal(saveReview(dir, session.sessionId, { rating: "", tags: "", note: " " }), null);
  assert.equal(readReviews(dir).reviews[session.sessionId], undefined);
});

test("v2:export writes one table per kind of record, with filters", async () => {
  const config = testConfig();
  const dir = resolvePath(config, "traces");
  const { session, proposalId } = await pickedSession(config);
  appendRating(dir, session.sessionId, { proposalId, satisfaction: 5, confidence: 2, comment: "=HYPERLINK(1)" });
  saveReview(dir, session.sessionId, { rating: 3, tags: "ok" });

  const out = fs.mkdtempSync(path.join(os.tmpdir(), "v2-export-"));
  const { counts } = exportTraces({ dir, out, jsonl: true });
  assert.equal(counts.sessions, 1);
  assert.ok(counts.stages > 5 && counts.proposals > 0);
  assert.equal(counts.reactions, 1);
  assert.equal(counts.ratings, 1);
  const sessions = fs.readFileSync(path.join(out, "sessions.csv"), "utf8");
  assert.match(sessions, /P01/);
  assert.match(sessions.split("\n")[0], /satisfaction,confidence/);
  // Participant text never reaches a spreadsheet as a formula.
  assert.match(fs.readFileSync(path.join(out, "ratings.csv"), "utf8"), /"?'=HYPERLINK\(1\)"?/);
  assert.equal(fs.readFileSync(path.join(out, "sessions.jsonl"), "utf8").trim().split("\n").length, 1);

  assert.equal(exportTraces({ dir, out, mode: "live" }).counts.sessions, 0);
  assert.equal(exportTraces({ dir, out, since: "2999-01-01" }).counts.sessions, 0);
});

test("CSV quoting follows RFC 4180", () => {
  assert.equal(toCsv([{ a: 'he said "hi", ok', b: 1 }, { a: null, c: "x\ny" }]), 'a,b,c\n"he said ""hi"", ok",1,\n,,"x\ny"\n');
});

test("a bundle moves traces, renders and reviews; import keeps newer local data", async () => {
  const configA = testConfig();
  const a = { traces: resolvePath(configA, "traces"), renders: resolvePath(configA, "renders"), uploads: resolvePath(configA, "uploads") };
  const { session } = await pickedSession(configA);
  saveReview(a.traces, session.sessionId, { rating: 5, tags: "laptop" });

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "v2-bundle-out-")), "b.tgz");
  const made = createBundle(a, file);
  assert.equal(made.traces, 1);
  assert.ok(made.renders > 0);
  assert.equal(made.reviews, 1);

  const configB = testConfig();
  const b = { traces: resolvePath(configB, "traces"), renders: resolvePath(configB, "renders"), uploads: resolvePath(configB, "uploads") };
  assert.deepEqual(importBundle(file, b, { dryRun: true }).added, 1);
  assert.equal(fs.existsSync(path.join(b.traces, `${session.sessionId}.json`)), false, "dry run writes nothing");

  const first = importBundle(file, b);
  assert.equal(first.added, 1);
  assert.equal(first.reviews, 1);
  assert.ok(first.renders > 0);
  assert.ok(fs.existsSync(path.join(b.traces, "sessions", `${session.sessionId}.session.json`)));
  assert.equal(readReviews(b.traces).reviews[session.sessionId].tags[0], "laptop");

  // Importing the same bundle again changes nothing: the local copy is as new.
  const again = importBundle(file, b);
  assert.equal(again.added + again.updated, 0);
  assert.equal(again.skippedOlder, 1);
});
