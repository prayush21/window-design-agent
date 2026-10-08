import * as agent from "./agent.js";
import * as workflow from "./workflow.js";

// Orchestrators are swappable: each exports name and run(session, ctx) → async
// iterator of events. The API and CLI choose one by name (?orchestrator=…), so an
// agent orchestrator and the fixed workflow can be compared on the same input.

export const ORCHESTRATORS = { [workflow.name]: workflow, [agent.name]: agent };

export function getOrchestrator(name = "workflow") {
  const orchestrator = ORCHESTRATORS[name];
  if (!orchestrator) {
    throw new Error(`Unknown orchestrator "${name}". Available: ${Object.keys(ORCHESTRATORS).join(", ")}`);
  }
  return orchestrator;
}
