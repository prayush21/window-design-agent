// v2 UI: start a session, stream its events, render the Brief with provenance,
// the directions and shortlists, proposals with renders and critique, and the
// final presentation with editable assumption chips and reactions.

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
// Participant mode (?mode=participant, or any study link with ?p=<code>) hides the
// research controls: orchestrator, fresh-run, brief internals, decisions, trace.
const PARTICIPANT = params.get("mode") === "participant" || params.has("p");
const state = { config: null, roomId: null, imageDataUrl: null, session: null, busy: false, live: null, lastRequest: null };

// Who is testing, for grouping traces. A random ID this browser keeps, plus the
// participant code from the study link. Self-reported; nothing else is collected.
const tester = (() => {
  const store = (key, value) => {
    try {
      if (value !== undefined) localStorage.setItem(key, value);
      return localStorage.getItem(key);
    } catch {
      return value ?? null;
    }
  };
  const id = store("da_tester_id") || store("da_tester_id", crypto.randomUUID?.() || Math.random().toString(36).slice(2));
  const fromLink = (params.get("p") || "").trim();
  const label = /^[A-Za-z0-9_-]{1,64}$/.test(fromLink) ? store("da_tester_label", fromLink) : store("da_tester_label");
  return { id, label: label || null };
})();

// What each stage means to someone who is not reading the trace.
const STAGE_TEXT = {
  perceive: "Looking at your room",
  plan: "Sketching a few directions",
  brief: "Noting what you asked for",
  retrieve: "Finding matching products",
  compose: "Choosing a combination",
  render: "Picturing it in your room",
  faithfulness: "Checking the colours",
  critique: "Reviewing the result",
  present: "Putting it together",
  react: "Reading your feedback",
  agent: "Deciding what to do next"
};

const ENUMS = {
  lightLevel: ["bright", "medium", "dim"],
  "needs.privacy": ["low", "medium", "high"],
  "needs.blackout": ["low", "medium", "high"],
  "needs.glare": ["low", "medium", "high"],
  "needs.moisture": ["low", "medium", "high"],
  "needs.safety": ["low", "medium", "high"],
  "preferences.warmth": ["warm", "cool", "neutral"],
  "preferences.lightness": ["lighter", "darker"]
};

init();

async function init() {
  document.body.classList.toggle("participant", PARTICIPANT);
  if (PARTICIPANT) {
    $("#title").textContent = "Window coverings for your room";
    document.title = "Window design";
  }
  const [config, rooms] = await Promise.all([getJson("/api/v2/config"), getJson("/api/v2/rooms")]);
  state.config = config;
  ENUMS.roomType = config.roomTypes.map((r) => r.id);

  const badge = $("#mode-badge");
  badge.textContent = config.mode === "live" ? "LIVE · paid calls" : `${config.mode.toUpperCase()} · no paid calls`;
  badge.className = `badge ${config.mode}`;

  $("#orchestrator").innerHTML = config.orchestrators.map((name) => `<option>${esc(name)}</option>`).join("");
  const fromQuery = new URLSearchParams(location.search).get("orchestrator");
  if (fromQuery && config.orchestrators.includes(fromQuery)) $("#orchestrator").value = fromQuery;

  $("#room-type").insertAdjacentHTML("beforeend", config.roomTypes.map((r) => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join(""));

  $("#rooms").innerHTML = rooms.rooms
    .map((room) => `<button type="button" class="room" data-room="${esc(room.id)}" title="${esc(room.id)}"><img src="${room.url}" alt="${esc(room.id)}" loading="lazy" /><span>${esc(room.id)}</span></button>`)
    .join("");
  $("#rooms").addEventListener("click", (event) => {
    const button = event.target.closest("[data-room]");
    if (!button) return;
    selectRoom({ roomId: button.dataset.room, url: button.querySelector("img").src });
  });

  $("#upload").addEventListener("change", async () => {
    const file = $("#upload").files?.[0];
    if (!file) return;
    // The server refuses bodies over 24 MB; base64 adds a third. Say so before uploading.
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return showProblem("Please choose a JPEG, PNG or WebP photo.");
    if (file.size > 15 * 1024 * 1024) return showProblem("That photo is over 15 MB. Please choose a smaller one.");
    clearProblem();
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(file);
    });
    selectRoom({ imageDataUrl: dataUrl, url: dataUrl });
    $("#upload-note").hidden = config.mode === "live";
  });

  $("#run").addEventListener("click", start);
  $("#feedback-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = $("#feedback").value.trim();
    if (text) react({ kind: "feedback", proposalId: null, text });
  });

  const sessionId = new URLSearchParams(location.search).get("session");
  if (sessionId) await loadSession(sessionId);
}

// ?session=<id> reopens a saved session: same render as a finished run, and
// reactions still work if it stopped at await-reaction.
async function loadSession(sessionId) {
  resetResults();
  setStatus(`Loading session ${sessionId}…`);
  try {
    const session = await getJson(`/api/v2/sessions/${encodeURIComponent(sessionId)}`);
    onEvent({ type: "session", sessionId: session.sessionId });
    if (session.roomPhotoUrl) {
      $("#room-preview").src = session.roomPhotoUrl;
      $("#room-preview").hidden = false;
    }
    onEvent({ type: "final", session });
  } catch (error) {
    setStatus("");
    showWarnings([{ code: "session-load-failed", message: error.message, stage: null }]);
  }
}

function selectRoom({ roomId = null, imageDataUrl = null, url }) {
  state.roomId = roomId;
  state.imageDataUrl = imageDataUrl;
  document.querySelectorAll(".room").forEach((el) => el.classList.toggle("selected", el.dataset.room === roomId));
  $("#room-preview").src = url;
  $("#room-preview").hidden = false;
  $("#run").disabled = false;
}

async function start() {
  resetResults();
  const body = {
    roomId: state.roomId || undefined,
    imageDataUrl: state.imageDataUrl || undefined,
    text: $("#prefs").value.trim() || null,
    roomType: $("#room-type").value || null,
    fresh: $("#fresh").checked,
    tester
  };
  await stream(`/api/v2/sessions?orchestrator=${encodeURIComponent($("#orchestrator").value)}`, body);
}

async function react(reaction) {
  if (!state.session || state.busy) return;
  $("#react-note").textContent = "";
  await stream(`/api/v2/sessions/${state.session.sessionId}/react?orchestrator=${encodeURIComponent($("#orchestrator").value)}`, { reaction, fresh: $("#fresh").checked, tester });
}

async function stream(url, body) {
  state.lastRequest = { url, body };
  clearProblem();
  startLive();
  setBusy(true, "Starting…");
  let failed = null;
  try {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok || !response.body) {
      const error = await response.json().catch(() => ({}));
      throw Object.assign(new Error(error.error || `Request failed (${response.status})`), { status: response.status });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
  } catch (error) {
    failed = error;
    if (!PARTICIPANT) showWarnings([{ code: "request-failed", message: error.message, stage: null }]);
  } finally {
    setBusy(false);
    $("#progress-section").hidden = true;
  }
  if (failed) showProblem(friendlyError(failed), { retry: failed.status !== 429 && failed.status !== 401 });
  else if (state.runError && !state.session?.presentation?.items?.length) showProblem("Something went wrong while designing. You can try again.", { retry: true });
}

function friendlyError(error) {
  if (error.status === 429) return "The daily limit for this study has been reached. Please try again tomorrow.";
  if (error.status === 401) return "Your access has expired. Reload the page and enter the passcode again.";
  if (error.status === 413) return "That photo is too large. Please choose a smaller one.";
  if (error instanceof TypeError) return "Lost connection to the server. Check your internet and try again.";
  return PARTICIPANT ? "Something went wrong. You can try again." : error.message;
}

function showProblem(message, { retry = false } = {}) {
  const box = $("#problem");
  box.hidden = false;
  box.innerHTML = `<p>${esc(message)}</p>${retry && state.lastRequest ? `<button type="button" id="retry">Try again</button>` : ""}`;
  box.querySelector("#retry")?.addEventListener("click", () => stream(state.lastRequest.url, state.lastRequest.body));
}

function clearProblem() {
  $("#problem").hidden = true;
  $("#problem").innerHTML = "";
}

// ------------------------------------------------------------------ Live progress
//
// The server streams each stage as it finishes. The live view keeps its own copy of
// what has arrived and redraws one card per direction, so a render shows the moment
// it exists instead of after the whole round.

function startLive() {
  const previous = state.session;
  state.runError = false;
  state.live = {
    directions: previous?.directions ? [...previous.directions] : [],
    shortlists: { ...(previous?.shortlists || {}) },
    proposals: [...(previous?.proposals || [])],
    renders: [...(previous?.renders || [])],
    faithfulness: [...(previous?.faithfulness || [])],
    critiques: [...(previous?.critiques || [])],
    round: previous?.round || 1,
    stageByDirection: {},
    started: Date.now()
  };
  $("#progress-section").hidden = false;
  drawLive();
}

function drawLive() {
  const live = state.live;
  if (!live) return;
  const elapsed = Math.round((Date.now() - live.started) / 1000);
  $("#progress-elapsed").textContent = elapsed > 3 ? `${elapsed}s` : "";
  if (live.directions.length === 0) {
    $("#progress").innerHTML = `<div class="live-card skeleton"><div class="live-img"></div><div class="live-body"><span class="bar"></span><span class="bar short"></span></div></div>`.repeat(3);
    return;
  }
  $("#progress").innerHTML = live.directions
    .map((d) => {
      const proposal = live.proposals.filter((p) => p.directionId === d.id).at(-1);
      const render = proposal && live.renders.filter((r) => r.proposalId === proposal.proposalId).at(-1);
      const critique = proposal && live.critiques.filter((c) => c.proposalId === proposal.proposalId).at(-1);
      const stage = live.stageByDirection[d.id];
      const status = critique?.verdict === "ACCEPT" ? "Ready" : critique?.verdict === "DROP" ? "Set aside" : critique?.verdict === "REVISE" ? "Trying a better match" : stage ? STAGE_TEXT[stage] || stage : "Waiting";
      const done = critique && critique.verdict !== "REVISE";
      return `<article class="live-card ${done ? "done" : ""} ${critique?.verdict === "DROP" ? "dropped" : ""}">
        ${render ? `<img class="live-img" src="/v2-renders/${encodeURIComponent(render.imagePath)}" alt="Draft render: ${esc(d.title)}" />` : `<div class="live-img pending"></div>`}
        <div class="live-body"><h3>${esc(d.title)}</h3><p class="muted small">${esc(d.intent)}</p>
        <p class="live-status ${done ? "" : "working"}">${esc(status)}</p></div>
      </article>`;
    })
    .join("");
}

function onLiveEvent(event) {
  const live = state.live;
  if (!live) return;
  const upsert = (list, item, key) => {
    const i = list.findIndex((x) => x[key] === item[key]);
    if (i >= 0) list[i] = item;
    else list.push(item);
  };
  switch (event.type) {
    case "directions":
      live.directions = event.directions;
      break;
    case "shortlist":
      live.shortlists[event.shortlist.directionId] = event.shortlist;
      break;
    case "proposal":
      upsert(live.proposals, event.proposal, "proposalId");
      break;
    case "render":
      upsert(live.renders, event.render, "renderId");
      break;
    case "faithfulness":
      live.faithfulness.push(event.faithfulness);
      break;
    case "critique":
      live.critiques.push(event.critique);
      break;
    case "stage-start":
      if (event.directionId) live.stageByDirection[event.directionId] = event.stage;
      break;
    default:
      return;
  }
  drawLive();
  // The research view streams too: directions, shortlists and renders fill in as they come.
  if (!PARTICIPANT && live.directions.length) renderDirections(live);
}

function onEvent(event) {
  onLiveEvent(event);
  switch (event.type) {
    case "session":
      $("#session-id").textContent = `${event.sessionId}${event.mode === "live" ? (event.cache ? " · cache on" : " · fresh run") : ""}`;
      $("#trace-link").href = `/api/v2/traces/${event.sessionId}`;
      $("#trace-section").hidden = false;
      setSessionParam(event.sessionId);
      break;
    case "stage-start":
      setStatus(PARTICIPANT ? `${STAGE_TEXT[event.stage] || "Working"}…` : `Running ${event.stage}${event.directionId ? ` · ${event.directionId}` : ""}…`);
      break;
    case "brief":
      renderBrief(event.brief);
      break;
    case "warning":
      appendWarning(event.warning);
      break;
    case "error":
      state.runError = true;
      appendWarning({ code: "run-error", message: event.message, stage: null });
      break;
    case "final":
      state.session = event.session;
      renderSession(event.session);
      break;
    default:
      break;
  }
}

function renderSession(session) {
  if (session.brief) renderBrief(session.brief);
  if (session.directions.length > 0) renderDirections(session);
  renderDecisions(session.decisions);
  showWarnings(session.warnings);
  renderPresentation(session);
  const cursor = session.cursor.next;
  setStatus(
    cursor === "await-reaction"
      ? PARTICIPANT ? "Pick the one you like, or tell me what to change." : "Waiting for your reaction."
      : cursor === "done" ? "Done — you picked a design. Thank you!" : PARTICIPANT ? "" : `Stopped at ${cursor}.`
  );
}

// ------------------------------------------------------------------ Brief

function renderBrief(brief) {
  $("#brief-section").hidden = false;
  const rows = flattenBrief(brief).map(({ path, field }) => `
    <div class="brief-row" data-field="${esc(path)}">
      <span class="field">${esc(label(path))}</span>
      <span class="value">${formatValue(path, field.value)}</span>
      <span class="src ${field.source}" title="${esc(field.note || "")}">${field.source}</span>
      <span class="conf" title="confidence ${field.confidence}"><i style="width:${Math.round(field.confidence * 100)}%"></i></span>
    </div>`);
  $("#brief").innerHTML = rows.join("");
}

function flattenBrief(brief, prefix = "") {
  const out = [];
  for (const [key, node] of Object.entries(brief)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (node && typeof node === "object" && "source" in node) out.push({ path, field: node });
    else if (node && typeof node === "object") out.push(...flattenBrief(node, path));
  }
  return out;
}

function formatValue(path, value) {
  if (path === "palette" && Array.isArray(value)) {
    return value.map((c) => `<span class="swatch-dot" style="background:${esc(c.hex)}" title="${esc(`${c.name} · ${c.role} · ${Math.round(c.weight * 100)}%`)}"></span>`).join("") +
      `<span class="muted small"> ${value.map((c) => esc(c.name)).join(", ")}</span>`;
  }
  if (path === "windowRegion" && value) return `<span class="muted small">x ${value.x} y ${value.y} w ${value.w} h ${value.h}</span>`;
  if (Array.isArray(value)) return value.length ? esc(value.join(", ")) : `<span class="muted">none</span>`;
  if (value === null || value === undefined) return `<span class="muted">none</span>`;
  return esc(String(value));
}

// ------------------------------------------------------------------ Directions

function renderDirections(session) {
  $("#directions-section").hidden = false;
  $("#directions").innerHTML = session.directions
    .map((d) => {
      const shortlist = session.shortlists?.[d.id];
      const proposals = (session.proposals || []).filter((p) => p.directionId === d.id && p.round === (session.round || 1));
      return `
      <article class="direction">
        <header>
          <h3>${esc(d.title)}</h3>
          <p>${esc(d.intent)}</p>
          <div class="tags">
            <span class="tag">${esc(d.colourStrategy)}</span><span class="tag">${esc(d.lightLevel)}</span>
            <span class="tag">visual: ${esc(d.layers.visual.join(" / "))}</span>
            <span class="tag">functional: ${esc(d.layers.functional ? d.layers.functional.join(" / ") : "none")}</span>
          </div>
          <p class="muted small">${esc(d.textureNote)}</p>
        </header>
        ${shortlist ? renderShortlist(shortlist) : ""}
        ${proposals.map((p) => renderProposal(p, session)).join("")}
      </article>`;
    })
    .join("");
}

function renderShortlist(shortlist) {
  return ["visual", "functional"]
    .filter((layer) => shortlist.layers[layer])
    .map((layer) => {
      const l = shortlist.layers[layer];
      return `<div class="shortlist"><h4>${layer} shortlist <span class="muted small">${l.candidates.length} of ${l.considered} considered${l.excludedNoSwatch ? `, ${l.excludedNoSwatch} without swatch excluded` : ""}</span></h4>
        <div class="chips">${l.candidates
          .map((c) => `<figure class="chip" title="${esc(`${c.category} · ${c.productId}/${c.variantId}\ncolour ${c.scoreParts.colour} · style ${c.scoreParts.style} · light ${c.scoreParts.light} · pref ${c.scoreParts.preference}`)}">
            ${c.swatchImageUrl ? `<img src="${c.swatchImageUrl}" alt="" loading="lazy" />` : `<span class="swatch-dot big" style="background:${c.hex}"></span>`}
            <figcaption>${esc(c.name)}<br /><span class="muted">${esc(c.category)} · ${c.score.toFixed(2)}</span></figcaption></figure>`)
          .join("")}</div></div>`;
    })
    .join("");
}

function renderProposal(proposal, session) {
  const renders = (session.renders || []).filter((r) => r.proposalId === proposal.proposalId);
  const critique = (session.critiques || []).find((c) => c.proposalId === proposal.proposalId);
  const faith = (session.faithfulness || []).filter((f) => f.proposalId === proposal.proposalId);
  return `<div class="proposal ${proposal.status || ""}">
    <h4>Attempt ${proposal.attempt} · <span class="status">${esc(proposal.status || "proposed")}</span>${proposal.source !== "model" ? ` <span class="warn-inline">${esc(proposal.source)}</span>` : ""}</h4>
    <p class="small">visual <code>${esc(proposal.visual.variantId)}</code>${proposal.functional ? ` · functional <code>${esc(proposal.functional.variantId)}</code>` : ""}</p>
    <div class="renders">${renders.map((r) => `<figure><img src="/v2-renders/${encodeURIComponent(r.imagePath)}" alt="render" loading="lazy" /><figcaption>render ${r.attempt}${faithLabel(faith.find((f) => f.renderId === r.renderId))}</figcaption></figure>`).join("")}</div>
    ${critique ? `<p class="small"><span class="verdict ${critique.verdict}">${critique.verdict}</span> ${esc(critique.reason)}</p>` : ""}
  </div>`;
}

function faithLabel(f) {
  if (!f) return "";
  return ` · ΔE ${f.deltaE === null ? "n/a" : f.deltaE.toFixed(1)} <span class="${f.pass ? "ok" : "bad"}">${f.pass ? "faithful" : "off-colour"}</span>`;
}

// ------------------------------------------------------------------ Presentation

function renderPresentation(session) {
  const p = session.presentation;
  $("#presentation-section").hidden = !p;
  if (!p) return;

  $("#presentation").innerHTML = p.items.length === 0
    ? `<p class="muted">No proposal survived critique this round. See the warnings and decisions below.</p>`
    : p.items
        .map((item) => `
      <article class="card ${item.status}">
        ${item.renderUrl ? `<img class="render" src="${item.renderUrl}" alt="Render of ${esc(item.title)}" />` : `<div class="render none">${esc(item.renderNote || "no render")}</div>`}
        <div class="card-body">
          <h3>${esc(item.title)} ${item.status !== "accepted" ? `<span class="warn-inline">${esc(item.status)}</span>` : ""}${item.source && item.source !== "model" ? ` <span class="warn-inline" title="The model's pick was invalid, so this is RETRIEVE's top-ranked variant">${esc(item.source)} pick</span>` : ""}</h3>
          <p class="muted small">${esc(item.intent || "")}</p>
          ${productLine("Visual", item.visual)}
          ${item.functional ? productLine("Functional (described, not rendered)", item.functional) : ""}
          <ul class="rationale">${item.rationale
            .map((r) => `<li data-fields="${esc(r.briefFields.join(" "))}">${esc(r.claim)} ${r.briefFields.map((f) => `<span class="field-ref">${esc(label(f))}</span>`).join("")}</li>`)
            .join("")}</ul>
          ${item.critique ? `<p class="small research"><span class="verdict ${item.critique.verdict}">${item.critique.verdict}</span> ${esc(item.critique.reason)}</p>` : ""}
          ${session.cursor.next === "await-reaction" ? `<div class="card-actions">
            <button type="button" data-pick="${esc(item.proposalId)}">I like this one</button>
            <input type="text" placeholder="Refine this one…" data-refine-input="${esc(item.proposalId)}" />
            <button type="button" class="secondary" data-refine="${esc(item.proposalId)}">Refine</button>
          </div>` : ""}
        </div>
      </article>`)
        .join("");

  $("#presentation").onclick = (event) => {
    const pick = event.target.closest("[data-pick]");
    if (pick) return react({ kind: "pick", proposalId: pick.dataset.pick });
    const refine = event.target.closest("[data-refine]");
    if (refine) {
      const text = document.querySelector(`[data-refine-input="${CSS.escape(refine.dataset.refine)}"]`).value.trim();
      if (text) react({ kind: "feedback", proposalId: refine.dataset.refine, text });
    }
  };
  $("#presentation").onmouseover = (event) => {
    const li = event.target.closest("[data-fields]");
    document.querySelectorAll(".brief-row").forEach((row) => row.classList.toggle("hl", Boolean(li && li.dataset.fields.split(" ").includes(row.dataset.field))));
  };

  $("#assumptions").innerHTML = p.assumptions.length
    ? `<h3>What I assumed <span class="muted small">— click to correct</span></h3><div class="assumption-chips">${p.assumptions
        .map((a) => `<button type="button" class="assumption ${a.source}" data-field="${esc(a.field)}" title="${esc(`${a.source}, confidence ${a.confidence}`)}">${esc(a.label || label(a.field))}: <strong>${esc(chipValue(a.value))}</strong></button>`)
        .join("")}</div><div id="assumption-editor"></div>`
    : "";
  $("#assumptions").onclick = (event) => {
    const chip = event.target.closest(".assumption");
    if (chip) openEditor(chip.dataset.field, p.assumptions.find((a) => a.field === chip.dataset.field));
  };

  $("#feedback-form").hidden = session.cursor.next !== "await-reaction";
  showRating(session);
  if (session.reactions.length > 0) {
    const last = session.decisions.filter((d) => d.policy === "reaction-reentry").at(-1);
    if (last) $("#react-note").textContent = `Last reaction → ${last.decision}: ${last.reason}`;
  }
}

// After a pick: the study's two person-level questions (satisfaction, confidence),
// 1-5. Stored in the trace; never starts another round.
function showRating(session) {
  const form = $("#rating-form");
  const pick = session.reactions.filter((r) => r.kind === "pick").at(-1);
  const answered = (() => {
    try {
      return localStorage.getItem(`da_rated_${session.sessionId}`) === "1";
    } catch {
      return false;
    }
  })();
  form.hidden = session.cursor.next !== "done" || !pick || answered;
  $("#rating-thanks").hidden = !(session.cursor.next === "done" && answered);
  if (form.hidden) return;

  form.querySelectorAll(".scale").forEach((scale) => {
    const name = scale.dataset.name;
    scale.innerHTML = [1, 2, 3, 4, 5]
      .map((n) => `<label><input type="radio" name="${name}" value="${n}" required /><span>${n}</span></label>`)
      .join("");
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const response = await fetch(`/api/v2/sessions/${encodeURIComponent(session.sessionId)}/rating`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposalId: pick.proposalId, satisfaction: data.satisfaction, confidence: data.confidence, comment: data.comment || null, tester })
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
      try {
        localStorage.setItem(`da_rated_${session.sessionId}`, "1");
      } catch {}
      form.hidden = true;
      $("#rating-thanks").hidden = false;
    } catch (error) {
      showProblem(PARTICIPANT ? "Your answers could not be sent. Please try again." : error.message);
      button.disabled = false;
    }
  };
}

function productLine(title, product) {
  if (!product) return "";
  return `<div class="product"><span class="swatch-dot big" style="background:${esc(product.hex || "#ccc")}"></span>
    <div><strong>${esc(PARTICIPANT ? title.replace(" (described, not rendered)", "") : title)}</strong><br />${esc(product.name)} · ${esc(product.category)}<span class="research"><br /><span class="muted small">${esc(product.productId)} / ${esc(product.variantId)}</span></span></div></div>`;
}

function openEditor(field, assumption) {
  const editor = $("#assumption-editor");
  const options = ENUMS[field];
  const current = chipValue(assumption.value);
  editor.innerHTML = `<form class="editor"><label>${esc(label(field))}
      ${options ? `<select name="value">${options.map((o) => `<option ${o === assumption.value ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>` : `<input name="value" value="${esc(current)}" />`}
    </label><button type="submit">Update and redesign</button></form>`;
  editor.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    let value = new FormData(event.target).get("value");
    if (Array.isArray(assumption.value)) value = String(value).split(",").map((v) => v.trim()).filter(Boolean);
    react({ kind: "edit-assumption", proposalId: null, edits: [{ field, value }] });
  };
}

function chipValue(value) {
  if (Array.isArray(value)) return value.map((v) => (typeof v === "object" ? v.name : v)).join(", ");
  if (value && typeof value === "object") return JSON.stringify(value);
  return value === null ? "none" : String(value);
}

// ------------------------------------------------------------------ Decisions and warnings

function renderDecisions(decisions) {
  $("#decisions-section").hidden = decisions.length === 0;
  $("#decisions").innerHTML = decisions
    .map((d) => `<li><code>${esc(d.policy)}</code> → <strong>${esc(d.decision)}</strong>${d.directionId ? ` <span class="muted">(${esc(d.directionId)})</span>` : ""}: ${esc(d.reason)}</li>`)
    .join("");
}

function showWarnings(warnings) {
  const box = $("#warnings");
  box.hidden = warnings.length === 0;
  box.innerHTML = warnings.length ? `<h3>${warnings.length} warning${warnings.length === 1 ? "" : "s"}</h3><ul>${warnings.map(warningItem).join("")}</ul>` : "";
}

function appendWarning(warning) {
  const box = $("#warnings");
  if (box.hidden) {
    box.hidden = false;
    box.innerHTML = "<h3>Warnings</h3><ul></ul>";
  }
  box.querySelector("ul").insertAdjacentHTML("beforeend", warningItem(warning));
}

function warningItem(w) {
  return `<li><code>${esc(w.stage || "run")}</code> <strong>${esc(w.code)}</strong> ${esc(w.message)}</li>`;
}

// ------------------------------------------------------------------ helpers

function resetResults() {
  for (const id of ["#presentation-section", "#brief-section", "#directions-section", "#decisions-section", "#warnings"]) $(id).hidden = true;
  state.session = null;
  clearProblem();
}

function setBusy(busy, message) {
  state.busy = busy;
  $("#run").disabled = busy || (!state.roomId && !state.imageDataUrl);
  document.body.classList.toggle("busy", busy);
  document.querySelectorAll(".card-actions button, #feedback-form button").forEach((b) => (b.disabled = busy));
  clearInterval(state.ticker);
  // Keeps the elapsed-time counter moving between events (renders take a while).
  if (busy) state.ticker = setInterval(() => state.live && ($("#progress-elapsed").textContent = `${Math.round((Date.now() - state.live.started) / 1000)}s`), 1000);
  if (message) setStatus(message);
}

function setSessionParam(sessionId) {
  const url = new URL(location.href);
  url.searchParams.set("session", sessionId);
  history.replaceState(null, "", url);
}

function setStatus(message) {
  $("#status").textContent = message;
}

function label(path) {
  return path.replace("preferences.", "pref: ").replace("needs.", "need: ").replace(/([A-Z])/g, " $1").toLowerCase();
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} → ${response.status}`);
  return response.json();
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
