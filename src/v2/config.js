import "../env.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Every tunable of the v2 pipeline in one place. Stages read their slice from
// ctx.config; nothing reads process.env directly except resolveConfig().
//
// Model choice is per stage on purpose: critique must be able to run on a
// different model (and provider) from the compose stage it judges.
export const DEFAULT_CONFIG = {
  stages: {
    perceive: { provider: "gemini", model: "gemini-2.5-flash" },
    plan: { provider: "gemini", model: "gemini-2.5-flash" },
    compose: { provider: "gemini", model: "gemini-2.5-flash" },
    critique: { provider: "openai", model: "gpt-4.1-mini" },
    render: { provider: "openai", model: "gpt-image-2" }
  },
  // The agent orchestrator's own model: it decides which stage (tool) runs next.
  // The stages keep their models above, so workflow vs agent differs only in who
  // orchestrates. maxTurns bounds one run (one round); past it the agent is stopped
  // and whatever it has is presented.
  agent: { provider: "gemini", model: "gemini-2.5-flash", maxTurns: 40 },
  // How many directions may run COMPOSE -> RENDER -> CRITIQUE at once (workflow), or
  // how many same-kind tool calls from one agent turn may overlap (agent). 1 = the
  // original sequential behaviour. Same value must be used for both orchestrators when
  // comparing them.
  concurrency: { directions: 1 },
  budget: {
    // Per orchestrator run (one round). A reaction starts a new round with a fresh budget.
    maxRenders: 6,
    maxRevisionsPerDirection: 2
  },
  retrieve: {
    minPerLayer: 5,
    maxPerLayer: 8,
    maxPerProduct: 2,
    weights: { colour: 0.55, style: 0.2, light: 0.15, preference: 0.1 }
  },
  faithfulness: {
    // CIEDE2000 between the render's dominant covering colour and the swatch.
    // Provisional: calibrate on the first live renders (see docs/v2-design.md).
    threshold: 15,
    // Lightness counts half: real fabric in a lit room is darker or lighter than a flat
    // swatch photo, while a hue change means the wrong product (textile practice, CMC 2:1).
    kL: 2
  },
  critique: {
    enabled: true,
    // "code": the verdict is computed from the scores (same rule for every model);
    // "model": the model's own verdict, as before (to replay older runs).
    verdict: "code",
    threshold: 3, // every gating score must reach this to ACCEPT
    dropAt: 1, // any gating score at or below this → DROP, otherwise REVISE
    advisory: ["installed"], // scored and shown as a caveat; never decides the verdict
    samples: 1, // critiques per render; more than 1 → per-criterion median
    borderlineSamples: 0 // extra critiques when a gating score sits at the threshold or one below
  },
  // Live mode reuses a saved model answer when a stage gets identical input. Turn it
  // off ("fresh run") to make every call again, e.g. to see how much answers vary.
  cache: { enabled: true },
  present: { min: 2, max: 3 },
  // The v3 salesman mode (docs/v3-design.md). Duel guardrails are enforced in the
  // tools; the same numbers drive the code policy, so both play by one set of rules.
  salesman: {
    duel: {
      minAxisDiff: 0.25, // the named axis must actually differ
      maxOtherAxisDiff: 0.35, // every other active axis must stay close: one experiment at a time
      minChallengerP: 0.1 // no decoys: the code model must give the challenger a real chance
    },
    // null = the champion is always the top of the ranking. A number p keeps the sitting
    // champion until the new top beats it with P ≥ p (an option, pending a decision).
    championSwitchP: null,
    maxDuels: 7,
    minDuelsBeforeClose: 3,
    ready: { streak: 3, minP: 0.7, stableTop: 3 },
    reflectAfter: 2,
    reofferCloseAfter: 2, // duels after a declined close before offering again
    revealChampionAt: 1,
    speculativeRenders: 8
  },
  paths: {
    traces: "traces",
    renders: "var/renders",
    cache: "var/cache",
    uploads: "var/uploads",
    fixtures: "test/fixtures/v2"
  },
  // USD per million tokens. Rough list prices, used only for trace cost estimates;
  // verify before relying on them. null = unknown, reported as "unpriced".
  // cachedInput: price of tokens served from the context cache. imageOutput: price of
  // image-modality output tokens (the model's other output is billed at `output`).
  // Gemini rows from https://ai.google.dev/gemini-api/docs/pricing (standard tier,
  // prompts <= 200k tokens), checked 2026-10-16.
  prices: {
    "gemini-2.5-flash": { input: 0.3, output: 2.5, cachedInput: 0.03 },
    "gemini-2.5-pro": { input: 1.25, output: 10 },
    "gemini-3.1-pro-preview": { input: 2, output: 12, cachedInput: 0.2 },
    "gpt-4.1-mini": { input: 0.4, output: 1.6 },
    "gpt-4.1": { input: 2, output: 8 },
    "gpt-image-2": null,
    "gemini-3.1-flash-image": { input: 0.5, output: 3, imageOutput: 60 }
  }
};

const STAGE_NAMES = Object.keys(DEFAULT_CONFIG.stages);

/**
 * Builds the run config. Mode is "mock" unless DESIGN_AGENT_LIVE=1 is set in the
 * environment by the user; asking for live without it is an error, never a silent
 * downgrade.
 */
export function resolveConfig(overrides = {}, env = process.env) {
  const config = deepMerge(structuredClone(DEFAULT_CONFIG), overrides);

  for (const stage of STAGE_NAMES) {
    const key = stage.toUpperCase();
    if (env[`V2_${key}_PROVIDER`]) config.stages[stage].provider = env[`V2_${key}_PROVIDER`];
    if (env[`V2_${key}_MODEL`]) config.stages[stage].model = env[`V2_${key}_MODEL`];
    // Gemini 2.5 thinking budget in tokens (0 = off, -1 = dynamic). Unset = provider default.
    if (env[`V2_${key}_THINKING_BUDGET`] !== undefined && env[`V2_${key}_THINKING_BUDGET`] !== "") {
      config.stages[stage].thinkingBudget = Number(env[`V2_${key}_THINKING_BUDGET`]);
    }
  }

  if (env.V2_CONCURRENCY) config.concurrency.directions = Math.max(1, Number(env.V2_CONCURRENCY) | 0);
  if (env.V2_AGENT_PROVIDER) config.agent.provider = env.V2_AGENT_PROVIDER;
  if (env.V2_AGENT_MODEL) config.agent.model = env.V2_AGENT_MODEL;
  if (env.V2_AGENT_MAX_TURNS) config.agent.maxTurns = Number(env.V2_AGENT_MAX_TURNS);

  // Output folders can be redirected (the test suite points them at a temp dir, so
  // tests never write into the traces you are reading).
  for (const [key, name] of [["traces", "V2_TRACES_DIR"], ["renders", "V2_RENDERS_DIR"], ["uploads", "V2_UPLOADS_DIR"]]) {
    if (env[name] && !overrides.paths?.[key]) config.paths[key] = env[name];
  }

  const liveAllowed = env.DESIGN_AGENT_LIVE === "1";
  const requested = overrides.mode ?? (liveAllowed ? "live" : "mock");
  if (requested === "live" && !liveAllowed) {
    throw new Error("Live mode needs DESIGN_AGENT_LIVE=1 in the environment. Refusing to make paid calls.");
  }
  if (!["mock", "live", "baseline"].includes(requested)) {
    throw new Error(`Unknown mode "${requested}". Use mock, live or baseline.`);
  }
  config.mode = requested;
  config.liveAllowed = liveAllowed;
  return config;
}

export function resolvePath(config, key) {
  return path.resolve(ROOT_DIR, config.paths[key]);
}

export function catalogDir(env = process.env) {
  return env.DESIGN_AGENT_CATALOG_DIR
    ? path.resolve(ROOT_DIR, env.DESIGN_AGENT_CATALOG_DIR)
    : path.join(ROOT_DIR, "window-products-v1");
}

/** A compact view of the config for traces: what shaped this run. */
export function summarizeConfig(config) {
  return {
    mode: config.mode,
    stages: config.stages,
    agent: config.agent,
    concurrency: config.concurrency,
    budget: config.budget,
    retrieve: config.retrieve,
    faithfulness: config.faithfulness,
    critique: config.critique,
    cache: config.cache,
    present: config.present
  };
}

function deepMerge(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    if (value && typeof value === "object" && !Array.isArray(value) && target[key] && typeof target[key] === "object") {
      deepMerge(target[key], value);
    } else if (value !== undefined) {
      target[key] = value;
    }
  }
  return target;
}
