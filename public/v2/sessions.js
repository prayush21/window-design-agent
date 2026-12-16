// Session browser (owner only): every trace in traces/, filterable, and one
// session at a time as the tester saw it (presented designs, their feedback) next to
// what the agent did (stage timeline with models, cost, raw answers, decisions).
// Reads /api/v2/traces and /api/v2/traces/:id; writes nothing.

const $ = (selector, root = document) => root.querySelector(selector);
const app = $("#app");
let rows = null;

window.addEventListener("popstate", route);
route();

function route() {
  const params = new URLSearchParams(location.search);
  const compare = params.get("compare")?.split(",").filter(Boolean);
  if (compare?.length === 2) return showCompare(compare[0], compare[1]);
  const id = params.get("id");
  return id ? showSession(id) : showList();
}

const selected = new Set();

function go(params) {
  const url = new URL(location.href);
  url.search = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "" && v != null && v !== false)).toString();
  history.pushState(null, "", url);
  route();
}

// ------------------------------------------------------------------ List

async function showList() {
  document.title = "Sessions";
  try {
    rows ??= (await getJson("/api/v2/traces")).traces;
  } catch (error) {
    app.innerHTML = `<div class="empty">Could not load traces: ${esc(error.message)}</div>`;
    return;
  }
  const params = new URLSearchParams(location.search);
  const options = (values) => [...new Set(values.filter(Boolean))].sort();
  const testers = options(rows.map(testerName));

  app.innerHTML = `
    <form class="filters" id="filters">
      <label>Search<input type="search" name="q" placeholder="session, room, tester, feedback…" value="${esc(params.get("q") || "")}" /></label>
      ${select("mode", "Mode", options(rows.map((r) => r.mode)), params)}
      ${select("orch", "Orchestrator", options(rows.map((r) => r.orchestrator)), params)}
      ${select("tester", "Tester", testers, params)}
      ${select("build", "Build", options(rows.map((r) => r.build)), params)}
      ${select("tag", "Tag", options(rows.flatMap((r) => r.review?.tags || [])), params)}
      <label class="check"><input type="checkbox" name="feedback" ${params.get("feedback") ? "checked" : ""} /> With tester reactions</label>
      <label class="check"><input type="checkbox" name="errors" ${params.get("errors") ? "checked" : ""} /> Errors only</label>
      <label class="check"><input type="checkbox" name="unreviewed" ${params.get("unreviewed") ? "checked" : ""} /> Not reviewed yet</label>
      <label class="check"><input type="checkbox" name="mine" ${params.get("mine") ? "checked" : ""} /> Hide my own runs</label>
      <span class="count" id="count"></span>
      <button type="button" id="compare" disabled>Compare 2 selected</button>
    </form>
    <div id="table"></div>`;
  $("#compare").addEventListener("click", () => go({ compare: [...selected].join(",") }));

  const form = $("#filters");
  const apply = () => {
    const data = Object.fromEntries(new FormData(form));
    const url = new URL(location.href);
    url.search = new URLSearchParams(Object.entries(data).filter(([, v]) => v)).toString();
    history.replaceState(null, "", url);
    drawTable(filterRows(data));
  };
  form.addEventListener("input", apply);
  form.addEventListener("submit", (event) => event.preventDefault());
  apply();
}

function select(name, label, values, params) {
  const current = params.get(name) || "";
  return `<label>${esc(label)}<select name="${name}"><option value="">All</option>${values
    .map((v) => `<option ${v === current ? "selected" : ""}>${esc(v)}</option>`)
    .join("")}</select></label>`;
}

function filterRows(f) {
  const q = (f.q || "").trim().toLowerCase();
  return rows.filter((r) => {
    if (f.mode && r.mode !== f.mode) return false;
    if (f.orch && r.orchestrator !== f.orch) return false;
    if (f.tester && testerName(r) !== f.tester) return false;
    if (f.build && r.build !== f.build) return false;
    if (f.feedback && r.reactions === 0) return false;
    if (f.errors && !r.errored) return false;
    if (f.tag && !(r.review?.tags || []).includes(f.tag)) return false;
    if (f.unreviewed && r.review) return false;
    if (f.mine && r.tester?.owner) return false;
    if (q) {
      const hay = [r.sessionId, r.roomId, testerName(r), r.tester?.id, ...(r.feedback || []), ...(r.review?.tags || [])].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function drawTable(list) {
  $("#count").textContent = `${list.length} of ${rows.length} session${rows.length === 1 ? "" : "s"}`;
  if (list.length === 0) {
    $("#table").innerHTML = `<div class="empty">${rows.length === 0 ? "No traces yet. Run a session in the agent first." : "No sessions match these filters."}</div>`;
    return;
  }
  $("#table").innerHTML = `<table class="sessions">
    <thead><tr><th title="Select two to compare">⇆</th><th></th><th>Session</th><th>Tester</th><th class="hide-sm">When</th><th class="hide-sm">Run</th><th>What happened</th><th>Review</th><th class="num hide-sm">Time</th><th class="num">Cost</th></tr></thead>
    <tbody>${list.map(rowHtml).join("")}</tbody></table>`;
  const syncCompare = () => {
    $("#compare").disabled = selected.size !== 2;
    $("#compare").textContent = selected.size === 2 ? "Compare 2 selected" : `Select 2 to compare (${selected.size})`;
  };
  syncCompare();
  $("#table").onclick = (event) => {
    const box = event.target.closest("input[data-select]");
    if (box) {
      if (box.checked) selected.add(box.dataset.select);
      else selected.delete(box.dataset.select);
      // Two at most: selecting a third drops the oldest choice.
      while (selected.size > 2) {
        const first = selected.values().next().value;
        selected.delete(first);
        const other = $(`input[data-select="${CSS.escape(first)}"]`);
        if (other) other.checked = false;
      }
      syncCompare();
      return;
    }
    const row = event.target.closest("tr.row");
    if (!row || event.target.closest("a, td.pick")) return;
    go({ id: row.dataset.id });
  };
  $("#table").querySelectorAll("tr.row a").forEach((a) =>
    a.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      go({ id: a.closest("tr").dataset.id });
    })
  );
}

function rowHtml(r) {
  const img = r.thumbUrl || r.roomPhotoUrl;
  return `<tr class="row" data-id="${esc(r.sessionId)}">
    <td class="pick"><input type="checkbox" data-select="${esc(r.sessionId)}" aria-label="Select ${esc(r.sessionId)} to compare" ${selected.has(r.sessionId) ? "checked" : ""} /></td>
    <td>${img ? `<img class="thumb" src="${esc(img)}" alt="" loading="lazy" />` : `<div class="thumb"></div>`}</td>
    <td><a href="?id=${encodeURIComponent(r.sessionId)}"><strong>${esc(r.roomId || "upload")}</strong></a><br /><span class="muted small">${esc(r.sessionId)}</span></td>
    <td>${esc(testerName(r) || "—")}${r.tester?.owner ? ` <span class="pill">you</span>` : ""}</td>
    <td class="hide-sm" title="${esc(r.startedAt)}">${esc(when(r.startedAt))}</td>
    <td class="hide-sm"><span class="pill ${r.mode === "live" ? "live" : ""}">${esc(r.mode)}</span><span class="pill">${esc(r.orchestrator)}</span><br />
      <span class="muted small">${r.build ? `build ${esc(r.build)}` : "no build info"}</span>${r.dirty ? ` <span class="pill dirty" title="Uncommitted edits when this ran">edited</span>` : ""}</td>
    <td>${r.errored ? `<span class="pill err">error</span>` : ""}${r.picked ? `<span class="pill picked">picked one</span>` : ""}
      <span class="muted small">${r.presented} shown · ${r.renders} renders · ${r.rounds} round${r.rounds === 1 ? "" : "s"}${r.warnings ? ` · ${r.warnings} warnings` : ""}</span>
      ${r.feedback?.length ? `<div class="feedback-snippet">“${esc(r.feedback.at(-1))}”${r.feedback.length > 1 ? ` <span class="muted small">+${r.feedback.length - 1} more</span>` : ""}</div>` : ""}
      ${r.satisfaction != null || r.confidence != null ? `<div class="small">tester: happy <strong>${r.satisfaction ?? "–"}</strong>/5 · sure <strong>${r.confidence ?? "–"}</strong>/5</div>` : ""}</td>
    <td>${r.review ? `${r.review.rating ? `<strong>${"★".repeat(r.review.rating)}</strong><span class="muted">${"★".repeat(5 - r.review.rating)}</span>` : ""}${r.review.hasNote ? ` <span title="Has a note">✎</span>` : ""}<br />${(r.review.tags || []).map((t) => `<span class="pill">${esc(t)}</span>`).join("")}` : `<span class="muted small">—</span>`}</td>
    <td class="num hide-sm">${r.latencyMs != null ? seconds(r.latencyMs) : ""}</td>
    <td class="num">${money(r.costUsd)}</td>
  </tr>`;
}

// ------------------------------------------------------------------ One session

async function showSession(id) {
  app.innerHTML = `<p class="muted">Loading ${esc(id)}…</p>`;
  let trace;
  try {
    trace = await getJson(`/api/v2/traces/${encodeURIComponent(id)}`);
  } catch (error) {
    app.innerHTML = `<p><a href="/v2/sessions.html">← All sessions</a></p><div class="empty">Could not load ${esc(id)}: ${esc(error.message)}</div>`;
    return;
  }
  document.title = `${trace.roomPhoto?.roomId || "Session"} · Sessions`;
  const prov = trace.provenance || { runs: [] };
  const lastRun = prov.runs.at(-1);
  const t = trace.totals || {};

  app.innerHTML = `<div class="detail">
    <p><a href="/v2/sessions.html" id="back">← All sessions</a></p>
    <section class="detail-head">
      ${trace.roomPhotoUrl ? `<img src="${esc(trace.roomPhotoUrl)}" alt="Room photo" />` : `<div></div>`}
      <div>
        <h2>${esc(trace.roomPhoto?.roomId || "Uploaded photo")} <span class="pill ${trace.mode === "live" ? "live" : ""}">${esc(trace.mode)}</span><span class="pill">${esc(trace.orchestrator)}</span></h2>
        <p class="muted small"><code>${esc(trace.sessionId)}</code> · <a href="/v2/?session=${encodeURIComponent(trace.sessionId)}" target="_blank" rel="noopener">open in agent</a> · <a href="/api/v2/traces/${encodeURIComponent(trace.sessionId)}" target="_blank" rel="noopener">raw JSON</a></p>
        <div class="meta">
          ${metaItem("Tester", prov.tester ? `${prov.tester.label || "no code"}${prov.tester.owner ? " (you)" : ""}` : "unknown (before provenance)")}
          ${metaItem("Tester ID", prov.tester?.id || "—")}
          ${metaItem("Started", `${when(trace.startedAt)}`)}
          ${metaItem("Build", lastRun ? `${(lastRun.build?.gitSha || "?").slice(0, 7)} · ${lastRun.build?.branch || "?"}${lastRun.build?.dirty ? " · edited" : ""}` : "—")}
          ${metaItem("Prompts", lastRun?.prompts || "—")}
          ${metaItem("Catalog", lastRun?.catalog ? `${lastRun.catalog.name} · ${lastRun.catalog.variants} variants · ${lastRun.catalog.sha}` : "—")}
          ${metaItem("Cost", `${money(t.costUsd)}${t.estimatedCostUsd && trace.mode !== "live" ? ` (live would be ~${money(t.estimatedCostUsd)})` : ""}`)}
          ${metaItem("Model time", t.latencyMs != null ? seconds(t.latencyMs) : "—")}
          ${metaItem("Calls", `${t.llmCalls ?? 0} LLM · ${t.renders ?? 0} renders · ${(trace.stages || []).length} stages`)}
          ${metaItem("Device", prov.tester?.userAgent ? device(prov.tester.userAgent) : "—")}
        </div>
        ${trace.traceSchemaErrors ? `<p class="bad small">Trace failed its schema: ${esc(trace.traceSchemaErrors.slice(0, 3).join("; "))}</p>` : ""}
      </div>
    </section>
    ${reviewSection(trace)}
    ${reactionsSection(trace)}
    ${roundsSection(trace)}
    ${timelineSection(trace)}
    ${listSection("Decisions", trace.decisions, (d) => `<code>${esc(d.policy)}</code> → <strong>${esc(d.decision)}</strong>${d.directionId ? ` <span class="muted">(${esc(d.directionId)}${d.proposalId ? ` · ${esc(d.proposalId)}` : ""})</span>` : ""} ${d.inputs?.by ? `<span class="pill">${esc(d.inputs.by)}</span>` : ""}${d.inputs?.policyWouldDecide && d.inputs.policyWouldDecide !== d.decision ? `<span class="pill dirty">policy would: ${esc(d.inputs.policyWouldDecide)}</span>` : ""}<br /><span class="small">${esc(d.reason)}</span>`)}
    ${listSection("Warnings", trace.warnings, (w) => `<code>${esc(w.stage || "run")}</code> <strong>${esc(w.code)}</strong> ${esc(w.message)}`)}
    ${provenanceSection(prov)}
  </div>`;

  $("#back").addEventListener("click", (event) => {
    event.preventDefault();
    go({});
  });
  wireTimeline(trace);
  wireReview(trace);
}

// The owner's own judgement of the session: 1-5, tags, a note. Saved per session in
// traces/reviews/notes.json; never shown to testers.
function reviewSection(trace) {
  const r = trace.review || {};
  return `<section><h2>Your review <span class="muted small" id="review-state">${r.reviewedAt ? `saved ${esc(when(r.reviewedAt))}` : "not reviewed yet"}</span></h2>
    <form id="review" class="review-form">
      <fieldset class="stars"><legend class="small muted">Overall quality</legend>
        ${[1, 2, 3, 4, 5].map((n) => `<label title="${n} of 5"><input type="radio" name="rating" value="${n}" ${r.rating === n ? "checked" : ""} /><span>${n}</span></label>`).join("")}
        <label title="No rating"><input type="radio" name="rating" value="" ${!r.rating ? "checked" : ""} /><span class="muted">–</span></label>
      </fieldset>
      <label class="small muted">Tags <span>(comma-separated, e.g. wrong-colour, good, slow)</span><input name="tags" type="text" value="${esc((r.tags || []).join(", "))}" /></label>
      <label class="small muted">Note<textarea name="note" rows="3">${esc(r.note || "")}</textarea></label>
      <div><button type="submit">Save review</button> <span id="review-msg" class="small" role="status"></span></div>
    </form></section>`;
}

function wireReview(trace) {
  const form = $("#review");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    $("#review-msg").textContent = "Saving…";
    try {
      const response = await fetch(`/api/v2/traces/${encodeURIComponent(trace.sessionId)}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || response.status);
      $("#review-msg").textContent = body.saved ? "Saved." : "Cleared.";
      $("#review-state").textContent = body.saved ? `saved ${when(body.saved.reviewedAt)}` : "not reviewed yet";
      rows = null; // the list's review column is now stale
    } catch (error) {
      $("#review-msg").innerHTML = `<span class="bad">${esc(error.message)}</span>`;
    }
  });
}

function reactionsSection(trace) {
  const reactions = trace.reactions || [];
  const ratings = (trace.ratings || [])
    .map((r) => `<li>Rated ${r.proposalId ? `<code>${esc(r.proposalId)}</code>` : "the session"}: happy <strong>${r.satisfaction ?? "–"}</strong>/5 · sure it would work <strong>${r.confidence ?? "–"}</strong>/5${r.comment ? `<br /><span class="quote">“${esc(r.comment)}”</span>` : ""}<br /><span class="muted small">${esc(when(r.at))}</span></li>`)
    .join("");
  const body = reactions.length || ratings
    ? `<ol class="reactions">${reactions
        .map((r) => {
          const what =
            r.kind === "pick" ? `Picked <code>${esc(r.proposalId)}</code>`
            : r.kind === "edit-assumption" ? `Corrected ${(r.edits || []).map((e) => `<strong>${esc(e.field)}</strong> → ${esc(JSON.stringify(e.value))}`).join(", ")}`
            : `<span class="quote">“${esc(r.text)}”</span>${r.proposalId ? ` <span class="muted small">on <code>${esc(r.proposalId)}</code></span>` : ` <span class="muted small">(general)</span>`}`;
          return `<li>${what}<br /><span class="muted small">round ${r.round ?? "?"} · ${esc(when(r.at))}</span></li>`;
        })
        .join("")}${ratings}</ol>`
    : `<p class="muted small">The tester did not react: no pick, no feedback.</p>`;
  return `<section><h2>What the tester did</h2>${body}</section>`;
}

function roundsSection(trace) {
  const proposals = trace.proposals || [];
  if (proposals.length === 0) return `<section><h2>Designs</h2><p class="muted small">No proposals were made.</p></section>`;
  const presented = new Set((trace.presentation?.items || []).map((i) => i.proposalId));
  const picked = new Set((trace.reactions || []).filter((r) => r.kind === "pick").map((r) => r.proposalId));
  const directions = new Map((trace.directions || []).map((d) => [d.id, d]));
  const rounds = [...new Set(proposals.map((p) => p.round || 1))].sort((a, b) => a - b);

  return `<section><h2>Designs <span class="muted small">— every proposal, its renders and the critique; outlined = shown to the tester</span></h2>
    ${rounds
      .map((round) => `<div class="round"><h3>Round ${round}</h3><div class="props">${proposals
        .filter((p) => (p.round || 1) === round)
        .map((p) => proposalCard(p, trace, directions.get(p.directionId), { presented: presented.has(p.proposalId), picked: picked.has(p.proposalId) }))
        .join("")}</div></div>`)
      .join("")}</section>`;
}

function proposalCard(p, trace, direction, { presented, picked }) {
  const render = (trace.renders || []).filter((r) => r.proposalId === p.proposalId).at(-1);
  const critique = (trace.critiques || []).filter((c) => c.proposalId === p.proposalId).at(-1);
  const faith = render && (trace.faithfulness || []).find((f) => f.renderId === render.renderId);
  const scores = critique?.scores ? Object.entries(critique.scores).map(([k, v]) => `<span class="pill">${esc(k)} ${v}</span>`).join("") : "";
  return `<article class="prop ${presented ? "presented" : ""} ${picked ? "chosen" : ""}">
    ${render ? `<img src="/v2-renders/${encodeURIComponent(render.imagePath)}" alt="Render of ${esc(p.proposalId)}" loading="lazy" />` : `<div class="noimg small">no render</div>`}
    <div class="prop-body">
      <strong>${esc(direction?.title || p.directionId)}</strong>
      <span class="muted small"><code>${esc(p.proposalId)}</code> · attempt ${p.attempt ?? 1} · ${esc(p.status || "proposed")}${p.source && p.source !== "model" ? ` · ${esc(p.source)}` : ""}${picked ? ` · <span class="ok">picked</span>` : ""}</span>
      <span class="small">visual <code>${esc(p.visual?.variantId)}</code>${p.functional ? ` · functional <code>${esc(p.functional.variantId)}</code>` : ""}</span>
      ${faith ? `<span class="small">ΔE ${faith.deltaE == null ? "n/a" : faith.deltaE.toFixed(1)} <span class="${faith.pass ? "ok" : "bad"}">${faith.pass ? "faithful" : "off-colour"}</span></span>` : ""}
      ${critique ? `<span class="small"><span class="verdict ${esc(critique.verdict)}">${esc(critique.verdict)}</span> ${esc(critique.reason)}</span><div class="scores">${scores}</div>` : ""}
    </div>
  </article>`;
}

// The stage timeline: one bar per stage record, positioned from its start time
// within its round. Rounds can be days apart (a reaction), so each starts at zero.
function timelineSection(trace) {
  const stages = trace.stages || [];
  if (stages.length === 0) return "";
  const byRound = new Map();
  for (const s of stages) {
    const list = byRound.get(s.round ?? 1) || [];
    list.push(s);
    byRound.set(s.round ?? 1, list);
  }
  const html = [...byRound.entries()]
    .map(([round, list]) => {
      const start = Math.min(...list.map((s) => Date.parse(s.startedAt)));
      const end = Math.max(...list.map((s) => Date.parse(s.startedAt) + (s.latencyMs || 0)));
      const span = Math.max(end - start, 1);
      const cost = list.reduce((sum, s) => sum + (s.attempts || []).reduce((a, x) => a + (x.costUsd || 0), 0), 0);
      return `<div class="wf-round">Round ${round} <span class="muted small">· ${seconds(span)} wall clock · ${list.length} stages · ${money(cost)}</span></div>
        ${list
          .map((s) => {
            const left = ((Date.parse(s.startedAt) - start) / span) * 100;
            const width = ((s.latencyMs || 0) / span) * 100;
            const attempt = (s.attempts || []).at(-1);
            const sCost = (s.attempts || []).reduce((a, x) => a + (x.costUsd || 0), 0);
            const label = stageLabel(s);
            return `<button type="button" class="wf-row" data-seq="${s.seq}" aria-expanded="false" title="${esc(`${s.stage} · ${s.outcome || ""} · ${attempt?.model || ""}`)}">
              <span class="wf-name"><strong>${esc(s.stage)}</strong>${label ? ` <span class="muted">${esc(label)}</span>` : ""}</span>
              <span class="wf-track"><span class="wf-bar ${esc(s.kind)} ${esc(s.outcome || "")}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></span></span>
              <span class="num">${seconds(s.latencyMs || 0)}${s.cached ? " ⟲" : ""}</span>
              <span class="num hide-sm">${sCost ? money(sCost) : ""}</span>
            </button><div class="wf-detail" data-detail="${s.seq}" hidden></div>`;
          })
          .join("")}`;
    })
    .join("");
  return `<section class="waterfall"><h2>Timeline <span class="muted small">— click a stage for its model call, raw answer, input and output</span></h2>
    <div class="legend-row"><span><i style="background:var(--inferred)"></i>LLM</span><span><i style="background:#8a5a9a"></i>render</span><span><i style="background:#9a948b"></i>code</span><span><i style="background:var(--assumed)"></i>repaired</span><span><i style="background:var(--bad)"></i>error / fallback</span><span>⟲ cached answer</span></div>
    ${html}</section>`;
}

function wireTimeline(trace) {
  const stages = new Map((trace.stages || []).map((s) => [String(s.seq), s]));
  app.querySelectorAll(".wf-row").forEach((row) =>
    row.addEventListener("click", () => {
      const detail = app.querySelector(`[data-detail="${row.dataset.seq}"]`);
      const open = row.getAttribute("aria-expanded") === "true";
      row.setAttribute("aria-expanded", String(!open));
      detail.hidden = open;
      if (!open && !detail.innerHTML) detail.innerHTML = stageDetail(stages.get(row.dataset.seq));
    })
  );
}

function stageDetail(s) {
  const attempts = (s.attempts || [])
    // Code stages have an attempt with no model call; it says nothing.
    .filter((a) => a.provider || a.errors?.length)
    .map((a) => `<div class="small"><strong>Attempt ${a.attempt}</strong> · ${esc(a.provider || "no model")} ${esc(a.model || "")}${a.wouldBe ? ` <span class="muted">(stands in for ${esc(a.wouldBe.model)})</span>` : ""}
      · ${a.usage?.totalTokens ?? a.usage?.totalTokenCount ?? "?"} tokens · ${money(a.costUsd)}${a.latencyMs != null ? ` · ${seconds(a.latencyMs)}` : ""}
      ${a.requestHash ? ` · request <code>${esc(a.requestHash)}</code>` : ""}${a.valid === false ? ` · <span class="bad">invalid</span>` : ""}
      ${a.errors?.length ? `<ul>${a.errors.map((e) => `<li class="bad">${esc(e)}</li>`).join("")}</ul>` : ""}
      ${(a.rawTexts || (a.rawText ? [a.rawText] : [])).map((text, i, all) => `<details ${all.length === 1 ? "" : ""}><summary>Raw answer${all.length > 1 ? ` ${i + 1} of ${all.length}` : ""} (${text.length} chars)</summary><pre>${esc(text)}</pre></details>`).join("")}
    </div>`)
    .join("");
  return `<div class="small"><strong>${esc(s.stage)}</strong> · ${esc(s.kind)} · outcome <strong>${esc(s.outcome || "?")}</strong> · started ${esc(s.startedAt)}${s.error ? ` · <span class="bad">${esc(s.error)}</span>` : ""}</div>
    ${attempts}
    ${(s.warnings || []).length ? `<ul class="small">${s.warnings.map((w) => `<li><strong>${esc(w.code)}</strong> ${esc(w.message)}</li>`).join("")}</ul>` : ""}
    <details><summary>Input</summary><pre>${esc(json(s.input))}</pre></details>
    <details><summary>Output</summary><pre>${esc(json(s.output))}</pre></details>`;
}

// Which direction or proposal a stage worked on, when its input or output says.
function stageLabel(s) {
  for (const source of [s.input, s.output]) {
    if (!source || typeof source !== "object") continue;
    const id = source.proposalId || source.proposal?.proposalId || source.directionId || source.direction?.id || source.render?.proposalId;
    if (id) return id;
  }
  if (s.stage === "agent" && s.output?.calls) return s.output.calls.map((c) => c.name).join(", ");
  return "";
}

function listSection(title, items, line) {
  if (!items?.length) return "";
  return `<section><details ${title === "Warnings" ? "open" : ""}><summary><h2 style="display:inline">${esc(title)} <span class="muted small">(${items.length})</span></h2></summary>
    <ol class="decisions">${items.map((x) => `<li>${line(x)}</li>`).join("")}</ol></details></section>`;
}

function provenanceSection(prov) {
  if (!prov.runs?.length) return `<section><h2>Provenance</h2><p class="muted small">This trace was written before provenance was recorded.</p></section>`;
  return `<section><details><summary><h2 style="display:inline">Provenance <span class="muted small">(${prov.runs.length} run${prov.runs.length === 1 ? "" : "s"})</span></h2></summary>
    <table class="sessions" style="margin-top:0.6rem"><thead><tr><th>Round</th><th>At</th><th>Build</th><th>Prompts</th><th>Catalog</th><th>Tester</th></tr></thead><tbody>
    ${prov.runs
      .map((r) => `<tr><td>${r.round}</td><td>${esc(when(r.at))}</td><td><code>${esc((r.build?.gitSha || "?").slice(0, 7))}</code> ${esc(r.build?.branch || "")}${r.build?.dirty ? " <span class=\"pill dirty\">edited</span>" : ""}</td>
        <td><code>${esc(r.prompts)}</code></td><td>${r.catalog ? `${esc(r.catalog.name)} <code>${esc(r.catalog.sha)}</code>` : "—"}</td><td>${esc(r.tester ? r.tester.label || r.tester.id || "anonymous" : "—")}</td></tr>`)
      .join("")}</tbody></table>
    ${prov.promptFiles ? `<p class="small muted" style="margin-top:0.6rem">Prompt files: ${Object.entries(prov.promptFiles).map(([f, h]) => `${esc(f.replace("src/v2/", ""))} <code>${esc(h)}</code>`).join(" · ")}</p>` : ""}
    </details></section>`;
}

// ------------------------------------------------------------------ Two sessions side by side
//
// For "did this change help?": what differed between the runs (build, prompts,
// config), then what came out (cost, time, stages, designs, ratings).

async function showCompare(idA, idB) {
  app.innerHTML = `<p class="muted">Loading…</p>`;
  let a, b;
  try {
    [a, b] = await Promise.all([idA, idB].map((id) => getJson(`/api/v2/traces/${encodeURIComponent(id)}`)));
  } catch (error) {
    app.innerHTML = `<p><a href="/v2/sessions.html">← All sessions</a></p><div class="empty">Could not load: ${esc(error.message)}</div>`;
    return;
  }
  document.title = "Compare · Sessions";
  const runA = a.provenance?.runs?.at(-1);
  const runB = b.provenance?.runs?.at(-1);

  const setup = [
    ["Room", a.roomPhoto?.roomId || "upload", b.roomPhoto?.roomId || "upload"],
    ["Room photo", a.roomPhoto?.sha256?.slice(0, 12), b.roomPhoto?.sha256?.slice(0, 12)],
    ["Mode", a.mode, b.mode],
    ["Orchestrator", a.orchestrator, b.orchestrator],
    ["Build", buildText(runA), buildText(runB)],
    ["Prompts", runA?.prompts, runB?.prompts],
    ["Catalog", runA?.catalog?.sha, runB?.catalog?.sha],
    ["Tester", testerLabel(a), testerLabel(b)],
    ["Started", when(a.startedAt), when(b.startedAt)]
  ];
  const configDiff = diffFlat(flatten(a.config || {}), flatten(b.config || {}));
  const promptDiff = diffFlat(a.provenance?.promptFiles || {}, b.provenance?.promptFiles || {});

  const ta = a.totals || {};
  const tb = b.totals || {};
  const pick = (t) => (t.reactions || []).filter((r) => r.kind === "pick").at(-1)?.proposalId || "—";
  const rating = (t, key) => (t.ratings || []).at(-1)?.[key] ?? "—";
  const outcomes = [
    ["Cost", money(ta.costUsd), money(tb.costUsd), ta.costUsd, tb.costUsd],
    ["Model time (sum)", seconds(ta.latencyMs || 0), seconds(tb.latencyMs || 0), ta.latencyMs, tb.latencyMs],
    ["Wall clock, round 1", seconds(wallClock(a, 1)), seconds(wallClock(b, 1)), wallClock(a, 1), wallClock(b, 1)],
    ["LLM calls", ta.llmCalls ?? 0, tb.llmCalls ?? 0],
    ["Renders", ta.renders ?? 0, tb.renders ?? 0],
    ["Designs shown", a.presentation?.items?.length ?? 0, b.presentation?.items?.length ?? 0],
    ["Accepted by critique", countVerdict(a, "ACCEPT"), countVerdict(b, "ACCEPT")],
    ["Warnings", a.warnings?.length ?? 0, b.warnings?.length ?? 0],
    ["Tester picked", pick(a), pick(b)],
    ["Tester: happy", rating(a, "satisfaction"), rating(b, "satisfaction")],
    ["Tester: sure", rating(a, "confidence"), rating(b, "confidence")],
    ["Your review", a.review?.rating ?? "—", b.review?.rating ?? "—"]
  ];
  const stageNames = [...new Set([...Object.keys(ta.byStage || {}), ...Object.keys(tb.byStage || {})])];
  const stageCell = (s) => (s ? `${s.calls}× · ${seconds(s.latencyMs)} · ${money(s.costUsd)}` : "—");

  app.innerHTML = `<div class="detail compare">
    <p><a href="/v2/sessions.html" id="back">← All sessions</a></p>
    ${a.roomPhoto?.sha256 && a.roomPhoto.sha256 !== b.roomPhoto?.sha256 ? `<p class="problem">These two sessions are on different room photos, so differences in the designs are not only the change.</p>` : ""}
    <section class="cmp-head">
      ${[a, b].map((t, i) => `<div><p class="eyebrow">${i ? "B" : "A"}</p>
        ${t.roomPhotoUrl ? `<img src="${esc(t.roomPhotoUrl)}" alt="" />` : ""}
        <p><a href="?id=${encodeURIComponent(t.sessionId)}"><code>${esc(t.sessionId)}</code></a></p></div>`).join("")}
    </section>
    <section><h2>Setup</h2>${cmpTable(["", "A", "B"], setup.map(([k, x, y]) => [k, x ?? "—", y ?? "—", x !== y]))}
      <h3 style="margin-top:1rem">Config differences</h3>
      ${configDiff.length ? cmpTable(["Setting", "A", "B"], configDiff.map(([k, x, y]) => [k, x, y, true])) : `<p class="muted small">Same config.</p>`}
      <h3 style="margin-top:1rem">Prompt files that changed</h3>
      ${promptDiff.length ? cmpTable(["File", "A", "B"], promptDiff.map(([k, x, y]) => [k.replace("src/v2/", ""), x, y, true])) : `<p class="muted small">${a.provenance?.promptFiles && b.provenance?.promptFiles ? "Same prompt files." : "Unknown: one of the traces predates provenance."}</p>`}
    </section>
    <section><h2>Outcomes</h2>${cmpTable(["", "A", "B", "B − A"], outcomes.map(([k, x, y, nx, ny]) => [k, x, y, delta(nx, ny, k), String(x) !== String(y)]))}</section>
    <section><h2>By stage <span class="muted small">— calls · model time · cost</span></h2>
      ${cmpTable(["Stage", "A", "B"], stageNames.map((s) => [s, stageCell(ta.byStage?.[s]), stageCell(tb.byStage?.[s]), false]))}</section>
    <section><h2>What the tester was shown</h2><div class="cmp-cols">
      ${[a, b].map((t, i) => `<div><p class="eyebrow">${i ? "B" : "A"}</p><div class="props">${(t.presentation?.items || [])
        .map((item) => `<article class="prop ${pick(t) === item.proposalId ? "chosen" : ""}">
          ${item.renderUrl ? `<img src="${esc(item.renderUrl)}" alt="" loading="lazy" />` : `<div class="noimg small">no render</div>`}
          <div class="prop-body"><strong>${esc(item.title)}</strong><span class="small">${esc(item.visual?.name || "")} · ${esc(item.visual?.category || "")}</span>
          ${item.critique ? `<span class="small"><span class="verdict ${esc(item.critique.verdict)}">${esc(item.critique.verdict)}</span></span>` : ""}</div></article>`)
        .join("") || `<p class="muted small">Nothing was shown.</p>`}</div></div>`).join("")}
    </div></section>
  </div>`;
  $("#back").addEventListener("click", (event) => {
    event.preventDefault();
    go({});
  });
}

function cmpTable(head, rowsOut) {
  return `<table class="sessions cmp"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rowsOut
    .map((r) => {
      const differs = r.at(-1) === true;
      return `<tr class="${differs ? "differs" : ""}">${r.slice(0, -1).map((c, i) => `<td class="${i ? "" : "muted"}">${esc(c)}</td>`).join("")}</tr>`;
    })
    .join("")}</tbody></table>`;
}

function flatten(value, prefix = "", out = {}) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = Array.isArray(value) ? JSON.stringify(value) : value;
  }
  return out;
}

function diffFlat(x, y) {
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .sort()
    .filter((k) => String(x[k]) !== String(y[k]))
    .map((k) => [k, x[k] === undefined ? "—" : String(x[k]), y[k] === undefined ? "—" : String(y[k])]);
}

function wallClock(trace, round) {
  const list = (trace.stages || []).filter((s) => (s.round ?? 1) === round);
  if (!list.length) return 0;
  const start = Math.min(...list.map((s) => Date.parse(s.startedAt)));
  return Math.max(...list.map((s) => Date.parse(s.startedAt) + (s.latencyMs || 0))) - start;
}

function countVerdict(trace, verdict) {
  return (trace.critiques || []).filter((c) => c.verdict === verdict).length;
}

function delta(x, y, label) {
  if (typeof x !== "number" || typeof y !== "number") return "";
  const d = y - x;
  if (d === 0) return "same";
  const pct = x ? ` (${d > 0 ? "+" : ""}${Math.round((d / x) * 100)}%)` : "";
  const shown = /Cost/.test(label) ? money(Math.abs(d)) : seconds(Math.abs(d));
  return `${d > 0 ? "+" : "−"}${shown}${pct}`;
}

function buildText(run) {
  return run?.build ? `${(run.build.gitSha || "?").slice(0, 7)}${run.build.dirty ? " (edited)" : ""}` : null;
}

function testerLabel(trace) {
  const t = trace.provenance?.tester;
  return t ? t.label || (t.id ? `anon-${t.id.slice(0, 6)}` : "anonymous") : null;
}

// ------------------------------------------------------------------ helpers

function testerName(r) {
  return r.tester ? r.tester.label || (r.tester.id ? `anon-${r.tester.id.slice(0, 6)}` : null) : null;
}

function metaItem(label, value) {
  return `<div><span>${esc(label)}</span>${esc(value)}</div>`;
}

function device(ua) {
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "other";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /Firefox\//.test(ua) ? "Firefox" : "browser";
  return `${browser} on ${os}${/Mobile/.test(ua) ? " (phone)" : ""}`;
}

function when(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function seconds(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

function money(usd) {
  if (usd == null) return "—";
  if (usd === 0) return "$0";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function json(value) {
  const text = JSON.stringify(value, null, 2) ?? "null";
  return text.length > 20000 ? `${text.slice(0, 20000)}\n… (${text.length - 20000} more chars)` : text;
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `${url} → ${response.status}`);
  return response.json();
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
