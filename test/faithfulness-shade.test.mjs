import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolvePath } from "../src/v2/config.js";
import { runSingleStage } from "../src/v2/engine.js";
import { ROOT_DIR, testConfig } from "./helpers.mjs";

// Regression (trace uploaded-room-20261016020714-40b6b1): light greige drapery CUR2600102B3 (#aba39d).
// The pleat-shadow cluster (#473c35) edged out the lit-fabric cluster (#796a5d) by 1% of the changed
// pixels, so a good render measured ΔE 20 and was rejected. Fixtures: the two live renders, copied to test/fixtures.
const config = testConfig();
const region = { x: 0.088, y: 0.179, w: 0.825, h: 0.613 };
const roomPhoto = { path: "evals/rooms/uploaded_room.jpg", sha256: "0".repeat(64) };

for (const [imagePath, tag] of [["5ae95b80007d3acd701ca675.jpg", "attempt 1"], ["dd66ee35e6fff51dc1b2ab98.jpg", "attempt 2"]]) {
  test(`pleat shadows do not fail a correct drapery render (${tag})`, async () => {
    const dir = resolvePath(config, "renders");
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, "test", "fixtures", imagePath), path.join(dir, imagePath));
    const render = { renderId: `shade-${tag}`, proposalId: "p", productId: "CUR26001", variantId: "CUR2600102B3", attempt: 1, imagePath, cacheKey: imagePath, provider: "gemini", model: "x", promptHash: "x" };
    const { output } = await runSingleStage("faithfulness", { render, windowRegion: region, roomPhoto }, { config });
    assert.equal(output.pass, true, `ΔE ${output.deltaE} measured ${output.measuredHex}`);
    assert.ok(output.deltaE < 12, `ΔE ${output.deltaE}`);
  });
}
