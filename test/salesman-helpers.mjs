import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "../src/v2/config.js";
import { buildBrief } from "../src/v2/stages/brief.js";
import { evalRooms } from "./helpers.mjs";

// Briefs for the salesman tests: each eval room's mock PERCEIVE answer (the last,
// valid fixture response) through BRIEF. No model call.

export function perceivedEnvironment(roomId) {
  const file = path.join(ROOT_DIR, "test", "fixtures", "v2", `${roomId}.json`);
  const { fixtures } = JSON.parse(fs.readFileSync(file, "utf8"));
  const perceive = fixtures.find((f) => f.stage === "perceive");
  return perceive.responses.at(-1).json;
}

export function roomBrief(roomId, userInput = {}) {
  return buildBrief(perceivedEnvironment(roomId), userInput);
}

export function evalRoomIds() {
  return evalRooms().map((room) => room.id);
}

/** A deterministic PRNG (mulberry32) for simulated people. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function spearman(a, b) {
  const rank = (xs) => {
    const order = xs.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]);
    const r = new Array(xs.length);
    let i = 0;
    while (i < order.length) {
      let j = i;
      while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
      for (let k = i; k <= j; k += 1) r[order[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i += 1) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}
