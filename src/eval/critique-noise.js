import "../env.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT_DIR, resolveConfig, resolvePath } from "../v2/config.js";
import { runSingleStage } from "../v2/engine.js";
import { SCORE_KEYS, verdictFromScores } from "../v2/stages/critique.js";

// npm run v2:critique-noise — how stable is the critic on renders that do not change?
// Critiques the same saved renders several times and reports how often the verdict
// and each score move. Works with any provider/model the critique stage supports, so
// judges can be compared on one footing.
//
//   --traces a.json,b.json   traces to take critiques from (default: every live trace)
//   --renders id1,id2        only these renderIds
//   --repeat n               live critiques per render (default 5)
//   --provider p --model m   judge to test (default: config.stages.critique)
//   --samples n --borderline n   critique.samples / critique.borderlineSamples
//   --verdict code|model     who sets the verdict (default: config)
//   --replay                 no calls: re-apply the verdict rule to recorded scores
//   --yes                    actually make the paid calls (otherwise print the estimate)

const USAGE = `Usage: npm run v2:critique-noise -- [--traces a.json,b.json] [--renders id,...] [--repeat 5]
       [--provider p] [--model m] [--samples n] [--borderline n] [--verdict code|model] [--replay] [--yes]\n`;

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) return process.stdout.write(USAGE), 0;

  const tracesDir = path.join(ROOT_DIR, "traces");
  const files = args.traces?.length
    ? args.traces.map((f) => path.resolve(ROOT_DIR, f))
    : fs.readdirSync(tracesDir).filter((f) => f.endsWith(".json")).map((f) => path.join(tracesDir, f));
  const targets = collectTargets(files, args.renders);
  if (targets.length === 0) {
    process.stderr.write("No critiqued renders found in those traces.\n");
    return 1;
  }

  if (args.replay) {
    const report = summarize(targets.map((t) => ({ ...t, runs: t.recorded })), rulesFrom(args));
    print(report, "replay of recorded scores (no calls)");
    return 0;
  }

  const overrides = { mode: "live", cache: { enabled: false }, critique: rulesFrom(args) };
  if (args.provider || args.model) overrides.stages = { critique: { ...(args.provider && { provider: args.provider }), ...(args.model && { model: args.model }) } };
  let config;
  try {
    config = resolveConfig(overrides);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const judge = `${config.stages.critique.provider}/${config.stages.critique.model}`;
  const perCall = meanRecordedCost(targets, config.stages.critique.model);
  const calls = targets.length * args.repeat * Math.max(1, config.critique.samples);
  const estimate = perCall == null ? "unknown (no priced critique by this model in the traces)" : `about $${(perCall * calls).toFixed(2)}`;
  process.stdout.write(`\ncritique noise · judge ${judge} · ${targets.length} renders × ${args.repeat} · ${calls}+ calls · ${estimate}\n`);
  if (!args.yes) {
    process.stdout.write("Add --yes to make these paid calls.\n");
    return 0;
  }

  for (const t of targets) {
    t.runs = await Promise.all(
      Array.from({ length: args.repeat }, async () => {
        try {
          const { output, record } = await runSingleStage("critique", structuredClone(t.input), { config });
          const cost = (record?.attempts || []).reduce((a, x) => a + (x.costUsd || 0), 0);
          return { verdict: output.verdict, modelVerdict: output.modelVerdict ?? output.verdict, scores: output.scores, reason: output.reason, cost, source: output.source };
        } catch (error) {
          return { error: String(error.message || error) };
        }
      })
    );
    process.stdout.write(`  ${t.label}: ${t.runs.map((r) => (r.error ? "ERR" : r.verdict[0])).join("")}\n`);
  }

  const report = summarize(targets, rulesFrom(args), judge);
  const outDir = resolvePath(config, "traces");
  fs.mkdirSync(path.join(outDir, "noise"), { recursive: true });
  const outFile = path.join(outDir, "noise", `critique-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify({ judge, rules: config.critique, report, targets: targets.map(({ input, ...t }) => t) }, null, 1)}\n`);
  print(report, `live · ${judge}`);
  process.stdout.write(`\nsaved ${path.relative(ROOT_DIR, outFile)}\n`);
  return 0;
}

// One target per distinct (render image, proposal) pair that some trace critiqued.
function collectTargets(files, onlyRenders) {
  const byKey = new Map();
  for (const file of files) {
    let trace;
    try {
      trace = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (trace.mode !== "live") continue;
    for (const s of trace.stages || []) {
      if (s.stage !== "critique" || !s.input?.render || !s.output?.scores || s.output.source !== "model") continue;
      if (onlyRenders?.length && !onlyRenders.includes(s.input.render.renderId)) continue;
      const key = `${s.input.render.imagePath}|${s.input.proposal.proposalId}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          label: `${trace.roomPhoto?.roomId ?? "room"} ${s.input.render.renderId} ${s.input.proposal.visual.variantId}`,
          input: s.input,
          recorded: [],
          costs: []
        });
      }
      const t = byKey.get(key);
      t.recorded.push({ verdict: s.output.verdict, modelVerdict: s.output.modelVerdict ?? s.output.verdict, scores: s.output.scores, from: path.basename(file) });
      const a = s.attempts?.at(-1);
      if (a?.costUsd != null) t.costs.push({ model: a.model, cost: a.costUsd });
    }
  }
  return [...byKey.values()];
}

// Agreement statistics. "flip rate" is the chance that two runs on the same render
// disagree (1 − Σp²), the number that matters when two sessions are compared.
export function summarize(targets, rules, judge = null) {
  const rows = [];
  for (const t of targets) {
    const runs = (t.runs || []).filter((r) => r && !r.error && r.scores);
    if (runs.length === 0) continue;
    const codeVerdicts = runs.map((r) => verdictFromScores(r.scores, rules));
    const modelVerdicts = runs.map((r) => r.modelVerdict).filter(Boolean);
    rows.push({
      label: t.label,
      n: runs.length,
      code: dist(codeVerdicts),
      model: dist(modelVerdicts),
      flipCode: flip(codeVerdicts),
      flipModel: modelVerdicts.length ? flip(modelVerdicts) : null,
      sd: Object.fromEntries(SCORE_KEYS.map((k) => [k, sd(runs.map((r) => r.scores[k]))])),
      cost: runs.reduce((a, r) => a + (r.cost || 0), 0)
    });
  }
  const meanOf = (f) => (rows.length ? rows.reduce((a, r) => a + (f(r) ?? 0), 0) / rows.length : null);
  return {
    judge,
    renders: rows.length,
    meanFlipCode: meanOf((r) => r.flipCode),
    meanFlipModel: meanOf((r) => r.flipModel),
    meanSd: Object.fromEntries(SCORE_KEYS.map((k) => [k, meanOf((r) => r.sd[k])])),
    cost: rows.reduce((a, r) => a + r.cost, 0),
    rows
  };
}

function print(report, title) {
  process.stdout.write(`\n${title}\n`);
  for (const r of report.rows) {
    process.stdout.write(
      `  ${r.label.padEnd(48)} n=${r.n}  code ${fmtDist(r.code)}  model ${fmtDist(r.model)}  flip code ${pct(r.flipCode)} model ${pct(r.flipModel)}  sd ${SCORE_KEYS.map((k) => `${k[0]}${r.sd[k].toFixed(2)}`).join(" ")}\n`
    );
  }
  process.stdout.write(
    `\n  mean flip rate: code-set verdict ${pct(report.meanFlipCode)} · model's own verdict ${pct(report.meanFlipModel)}\n` +
      `  mean score sd: ${SCORE_KEYS.map((k) => `${k} ${report.meanSd[k]?.toFixed(2)}`).join(" · ")}\n` +
      (report.cost ? `  cost $${report.cost.toFixed(3)}\n` : "")
  );
}

function rulesFrom(args) {
  const base = resolveConfig({}).critique;
  return {
    ...base,
    ...(args.verdict && { verdict: args.verdict }),
    ...(args.samples != null && { samples: args.samples }),
    ...(args.borderline != null && { borderlineSamples: args.borderline })
  };
}

function meanRecordedCost(targets, model) {
  const costs = targets.flatMap((t) => t.costs).filter((c) => c.model === model).map((c) => c.cost);
  return costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
}

const dist = (xs) => xs.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {});
const flip = (xs) => 1 - Object.values(dist(xs)).reduce((a, c) => a + (c / xs.length) ** 2, 0);
const sd = (xs) => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
};
const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const fmtDist = (d) => Object.entries(d).map(([k, v]) => `${k[0]}${v}`).join("/") || "–";

function parseArgs(argv) {
  const args = { repeat: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--traces") args.traces = next().split(",");
    else if (a === "--renders") args.renders = next().split(",");
    else if (a === "--repeat") args.repeat = Number(next());
    else if (a === "--provider") args.provider = next();
    else if (a === "--model") args.model = next();
    else if (a === "--samples") args.samples = Number(next());
    else if (a === "--borderline") args.borderline = Number(next());
    else if (a === "--verdict") args.verdict = next();
    else if (a === "--replay") args.replay = true;
    else if (a === "--yes") args.yes = true;
  }
  return args;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code ?? 0));
}
