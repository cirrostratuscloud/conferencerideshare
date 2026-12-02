"use strict";

// ---------- tiny helpers ----------
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "value") e.value = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) {
    if (k == null || k === false) continue;
    e.append(k.nodeType ? k : document.createTextNode(k));
  }
  return e;
}
const app = document.getElementById("app");
const who = document.getElementById("who");

// ---------- auth (Cognito hosted UI, code + PKCE) ----------
let cfg;
let tokens = JSON.parse(localStorage.getItem("tokens") || "null");

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem("pkce", verifier);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  location.href =
    `https://${cfg.authDomain}/oauth2/authorize?` +
    new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: location.origin + "/",
      scope: "openid email profile",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
}

function logout() {
  localStorage.removeItem("tokens");
  location.href =
    `https://${cfg.authDomain}/logout?` +
    new URLSearchParams({ client_id: cfg.clientId, logout_uri: location.origin + "/" });
}

async function tokenRequest(params) {
  const r = await fetch(`https://${cfg.authDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, ...params }),
  });
  if (!r.ok) throw new Error("auth failed");
  return r.json();
}

function saveTokens(t) {
  tokens = { ...tokens, ...t };
  localStorage.setItem("tokens", JSON.stringify(tokens));
}

function claims() {
  return JSON.parse(atob(tokens.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
}

async function idToken() {
  if (claims().exp - Date.now() / 1000 < 60) {
    try {
      saveTokens(await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }));
    } catch {
      localStorage.removeItem("tokens");
      tokens = null;
      await login();
      throw new Error("signing in");
    }
  }
  return tokens.id_token;
}

async function api(path, { method = "GET", body } = {}) {
  const r = await fetch("/api" + path, {
    method,
    headers: { authorization: await idToken(), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) {
    await login();
    throw new Error("signing in");
  }
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}

// ---------- state ----------
const state = { events: [], eventId: null, places: [], rides: [], tab: "find", isAdmin: false, filter: { origin: "", destination: "", type: "" } };
const currentEvent = () => state.events.find((e) => e.id === state.eventId);

async function loadEvents() {
  state.events = await api("/events" + (state.isAdmin ? "?all=1" : ""));
  const active = state.events.filter((e) => e.active);
  if (!state.events.find((e) => e.id === state.eventId)) state.eventId = (active[0] || state.events[0] || {}).id || null;
}

async function loadEventData() {
  if (!state.eventId) return;
  [state.places, state.rides] = await Promise.all([
    api(`/events/${state.eventId}/places`),
    api(`/events/${state.eventId}/rides`),
  ]);
}

// ---------- formatting ----------
function when(r) {
  const d = new Date(r.departAt);
  const mins = Math.round((d - Date.now()) / 60000);
  const abs = d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  if (mins <= 1 && mins > -15) return h("span", { class: "badge now" }, "Leaving now");
  if (mins > 1 && mins <= 60) return h("span", { class: "badge now" }, `In ${mins} min (${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})`);
  if (mins <= -15) return h("span", { class: "badge" }, `Left ${abs}`);
  return h("span", { class: "badge" }, abs);
}
const placeLabel = (p) => p.label + (p.address && p.address !== p.label ? ` (${p.address})` : "");

// ---------- map + place search (Amazon Location Service) ----------
let map, mapEl, markers = [], lastFit = "";
const VEGAS = { lat: 36.11, lon: -115.17 };

function mapCenter() {
  const pts = state.places.filter((p) => p.lat != null);
  if (!pts.length) return VEGAS;
  return { lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lon: pts.reduce((a, p) => a + p.lon, 0) / pts.length };
}

function mapElement() {
  if (!mapEl) mapEl = h("div", { id: "map" });
  if (!map && window.maplibregl) {
    const c = mapCenter();
    map = new maplibregl.Map({
      container: mapEl,
      style: `https://maps.geo.${cfg.region}.amazonaws.com/v2/styles/Standard/descriptor?key=${cfg.mapKey}`,
      center: [c.lon, c.lat],
      zoom: 11,
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  }
  return mapEl;
}

function showMarkers(items) {
  if (!map) return;
  markers.forEach((m) => m.remove());
  markers = [];
  const bounds = new maplibregl.LngLatBounds();
  for (const it of items) {
    const m = new maplibregl.Marker({ element: h("div", { class: `pin ${it.cls}` }) })
      .setLngLat([it.lon, it.lat])
      .setPopup(new maplibregl.Popup({ offset: 12 }).setDOMContent(it.popup))
      .addTo(map);
    markers.push(m);
    bounds.extend([it.lon, it.lat]);
  }
  const sig = items.map((i) => i.key).join("|");
  if (items.length && sig !== lastFit) {
    lastFit = sig;
    map.fitBounds(bounds, { padding: 50, maxZoom: 14, duration: 0 });
  }
}

async function searchPlaces(q) {
  const c = mapCenter();
  const r = await fetch(`https://places.geo.${cfg.region}.amazonaws.com/v2/search-text?key=${cfg.mapKey}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ QueryText: q, MaxResults: 5, BiasPosition: [c.lon, c.lat] }),
  });
  if (!r.ok) return [];
  const d = await r.json();
  return (d.ResultItems || []).filter((x) => x.Position).map((x) => ({
    title: x.Title,
    label: (x.Address && x.Address.Label) || x.Title,
    lon: x.Position[0],
    lat: x.Position[1],
  }));
}

// Text box with address search. get() returns {label, lat, lon}; coordinates only when a result was picked.
function locationPicker({ placeholder = "Search address or place", onPick, hidden = false } = {}) {
  let picked = null;
  let timer;
  const list = h("div");
  const input = h("input", { placeholder, class: hidden ? "hidden" : "" });
  input.addEventListener("input", () => {
    picked = null;
    clearTimeout(timer);
    list.replaceChildren();
    const q = input.value.trim();
    if (q.length < 3) return;
    timer = setTimeout(async () => {
      const res = await searchPlaces(q).catch(() => []);
      list.replaceChildren(...res.map((x) => h("button", { class: "result", onclick: () => {
        picked = x;
        input.value = x.label;
        list.replaceChildren();
        if (onPick) onPick(x);
      } }, x.label)));
    }, 500);
  });
  const el = h("div", {}, input, list);
  el.input = input;
  el.get = () => ({ label: input.value, lat: picked && picked.lat, lon: picked && picked.lon });
  el.setHidden = (v) => input.classList.toggle("hidden", v);
  return el;
}

const mapsLink = (p) => p.lat != null && h("a", { href: `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}`, target: "_blank", rel: "noopener" }, "map");

// ---------- views ----------
function placeSelect(id, { all = false, other = false } = {}) {
  const s = h("select", { id });
  if (all) s.append(h("option", { value: "" }, "Anywhere"));
  for (const p of state.places) s.append(h("option", { value: p.id }, p.name));
  if (other) s.append(h("option", { value: "__other" }, "Somewhere else…"));
  return s;
}

function rideCard(r) {
  const err = h("div", { class: "err" });
  const act = async (fn) => {
    err.textContent = "";
    try {
      await fn();
      await refresh();
    } catch (e) {
      err.textContent = e.message;
    }
  };
  const base = `/events/${state.eventId}/rides/${r.id}`;
  const buttons = [];
  if (r.mine || state.isAdmin)
    buttons.push(h("button", { class: "danger", onclick: () => confirm("Cancel this post?") && act(() => api(base, { method: "DELETE" })) }, "Cancel"));
  if (r.type === "offer" && !r.mine) {
    if (r.joined) buttons.push(h("button", { onclick: () => act(() => api(base + "/join", { method: "DELETE" })) }, "Leave ride"));
    else if (r.seatsLeft > 0) {
      buttons.push(
        h("button", { class: "primary", onclick: () => {
          const contact = prompt("How can the driver reach you? (phone, WhatsApp, Telegram, ...)");
          if (contact) act(() => api(base + "/join", { method: "POST", body: { contact } }));
        } }, "Join"),
      );
    }
  }
  return h("div", { class: "card" },
    h("div", { class: "row" }, h("span", { class: `badge ${r.type}` }, r.type === "offer" ? "Offering" : "Looking"), when(r),
      h("span", { class: "grow" }),
      r.type === "offer" ? h("span", { class: "muted" }, `${r.seatsLeft}/${r.seats} seats left`) : h("span", { class: "muted" }, `party of ${r.party}`)),
    h("div", { class: "route" }, `${placeLabel(r.origin)} → ${placeLabel(r.destination)}`),
    (r.origin.lat != null || r.destination.lat != null) && h("div", { class: "muted" }, "Open in maps: pickup ", mapsLink(r.origin) || "n/a", " · dropoff ", mapsLink(r.destination) || "n/a"),
    h("div", { class: "muted" }, `${r.userName}${r.mine ? " (you)" : ""}${r.notes ? " · " + r.notes : ""}`),
    r.contact && h("div", {}, "Contact: ", h("strong", {}, r.contact)),
    r.joins && r.joins.length > 0 && h("div", { class: "muted" }, "Joined: " + r.joins.map((j) => `${j.name} (${j.contact})`).join(", ")),
    h("div", { class: "row", style: "margin-top:8px" }, buttons),
    err);
}

function viewFind() {
  const f = state.filter;
  const origin = placeSelect("f-origin", { all: true });
  const dest = placeSelect("f-dest", { all: true });
  const type = h("select", { id: "f-type" }, h("option", { value: "" }, "Offers & requests"), h("option", { value: "offer" }, "Offers only"), h("option", { value: "request" }, "Requests only"));
  origin.value = f.origin; dest.value = f.destination; type.value = f.type;
  const onchange = () => { f.origin = origin.value; f.destination = dest.value; f.type = type.value; render(); };
  origin.onchange = dest.onchange = type.onchange = onchange;
  const rides = state.rides.filter((r) => (!f.origin || r.origin.placeId === f.origin) && (!f.destination || r.destination.placeId === f.destination) && (!f.type || r.type === f.type));
  const mapNode = mapElement();
  setTimeout(() => {
    if (!map) return;
    map.resize();
    const items = [];
    for (const p of state.places) if (p.lat != null) items.push({ key: "p" + p.id, lat: p.lat, lon: p.lon, cls: "place", popup: h("div", {}, h("strong", {}, p.name), h("div", {}, p.address)) });
    for (const r of rides) if (r.origin.lat != null) items.push({ key: "r" + r.id, lat: r.origin.lat, lon: r.origin.lon, cls: r.type, popup: h("div", {}, h("strong", {}, r.type === "offer" ? "Offering" : "Looking"), h("div", {}, `${r.origin.label} → ${r.destination.label}`), h("div", {}, new Date(r.departAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))) });
    showMarkers(items);
  }, 0);
  return h("div", {},
    mapNode,
    h("div", { class: "card" }, h("label", {}, "From"), origin, h("label", {}, "To"), dest, h("label", {}, "Show"), type),
    rides.length ? rides.map(rideCard) : h("p", { class: "muted" }, "No rides match yet. Post one!"));
}

function viewPost() {
  const msg = h("div");
  const type = h("div", { class: "seg" },
    ...[["offer", "I have a ride (offer seats)"], ["request", "I need a ride"]].map(([v, t], i) => h("label", {}, h("input", { type: "radio", name: "type", value: v, checked: i === 0 }), t)));
  const mode = h("div", { class: "seg" },
    ...[["now", "Now"], ["in10", "Within 10 min"], ["scheduled", "Pick a time"]].map(([v, t], i) => h("label", {}, h("input", { type: "radio", name: "mode", value: v, checked: i === 0 }), t)));
  const origin = placeSelect("p-origin", { other: true });
  const dest = placeSelect("p-dest", { other: true });
  if (state.places.length > 1) dest.selectedIndex = 1;
  const originText = locationPicker({ hidden: true });
  const destText = locationPicker({ hidden: true });
  origin.onchange = () => originText.setHidden(origin.value !== "__other");
  dest.onchange = () => destText.setHidden(dest.value !== "__other");
  const dt = h("input", { type: "datetime-local", class: "hidden" });
  mode.onchange = () => dt.classList.toggle("hidden", mode.querySelector("input:checked").value !== "scheduled");
  const seats = h("input", { type: "number", min: 1, max: 6, value: 3 });
  const contact = h("input", { placeholder: "Phone / WhatsApp / Telegram", maxlength: 80, value: localStorage.getItem("contact") || "" });
  const notes = h("input", { placeholder: "e.g. Uber XL, split cost, 2 carry-ons", maxlength: 300 });
  const place = (sel, txt) => (sel.value === "__other" ? txt.get() : { placeId: sel.value });
  const submit = h("button", { class: "primary", onclick: async () => {
    msg.className = ""; msg.textContent = "";
    submit.disabled = true;
    try {
      const m = mode.querySelector("input:checked").value;
      await api(`/events/${state.eventId}/rides`, { method: "POST", body: {
        type: type.querySelector("input:checked").value,
        mode: m,
        departAt: m === "scheduled" && dt.value ? new Date(dt.value).toISOString() : undefined,
        origin: place(origin, originText), destination: place(dest, destText),
        seats: Number(seats.value), contact: contact.value, notes: notes.value,
      } });
      localStorage.setItem("contact", contact.value);
      state.tab = "mine";
      await refresh();
    } catch (e) {
      msg.className = "err"; msg.textContent = e.message;
    } finally { submit.disabled = false; }
  } }, "Post");
  return h("div", { class: "card" },
    h("label", {}, "What do you need?"), type,
    h("label", {}, "From"), origin, originText,
    h("label", {}, "To"), dest, destText,
    h("label", {}, "When"), mode, dt,
    h("label", {}, "Seats offered / people in your party"), seats,
    h("label", {}, "How can people reach you?"), contact,
    h("label", {}, "Notes (optional)"), notes,
    h("div", { style: "margin-top:12px" }, submit), msg);
}

function viewMine() {
  const rides = state.rides.filter((r) => r.mine || r.joined);
  return h("div", {}, rides.length ? rides.map(rideCard) : h("p", { class: "muted" }, "You have no active posts or joined rides."));
}

function viewAdmin() {
  const msg = h("div");
  const run = async (fn) => { msg.className = ""; msg.textContent = ""; try { await fn(); await refresh(); } catch (e) { msg.className = "err"; msg.textContent = e.message; } };
  const f = (ph, extra = {}) => h("input", { placeholder: ph, ...extra });
  const en = f("Event name"), ec = f("City"), etz = f("Timezone", { value: "America/Los_Angeles" });
  const es = f("Start", { type: "date" }), ee = f("End", { type: "date" });
  const pn = f("Place name");
  let pos = {};
  const pa = locationPicker({ placeholder: "Search address (fills coordinates)", onPick: (x) => { pos = { lat: x.lat, lon: x.lon }; if (!pn.value) pn.value = x.title; } });
  const pk = h("select", {}, ...["hotel", "venue", "airport", "other"].map((k) => h("option", { value: k }, k)));
  return h("div", {},
    h("div", { class: "card" }, h("strong", {}, "Events"),
      state.events.map((e) => h("div", { class: "row" }, h("span", { class: "grow" }, `${e.name} (${e.city}) ${e.active ? "" : "– inactive"}`),
        h("button", { onclick: () => run(() => api(`/admin/events/${e.id}`, { method: "PUT", body: { active: !e.active } })) }, e.active ? "Deactivate" : "Activate"))),
      h("label", {}, "New event"), en, ec, etz, h("label", {}, "Start / end date"), es, ee,
      h("div", { style: "margin-top:8px" }, h("button", { class: "primary", onclick: () => run(async () => {
        await api("/admin/events", { method: "POST", body: { name: en.value, city: ec.value, timezone: etz.value, startDate: es.value, endDate: ee.value } });
      }) }, "Create event"))),
    state.eventId && h("div", { class: "card" }, h("strong", {}, `Places for ${currentEvent().name}`),
      state.places.map((p) => h("div", { class: "row" }, h("span", { class: "grow" }, `${p.name} · ${p.address} [${p.kind}]`),
        h("button", { class: "danger", onclick: () => run(() => api(`/admin/events/${state.eventId}/places/${p.id}`, { method: "DELETE" })) }, "Remove"))),
      h("label", {}, "Add place"), pn, pa, pk,
      h("div", { style: "margin-top:8px" }, h("button", { class: "primary", onclick: () => run(() => api(`/admin/events/${state.eventId}/places`, { method: "POST", body: { name: pn.value, address: pa.get().label, kind: pk.value, ...pos } })) }, "Add place"))),
    msg);
}

// ---------- shell ----------
function render() {
  if (!tokens) {
    app.replaceChildren(h("div", { class: "card" }, h("p", {}, "Share rides between hotels and the venue instead of every Uber carrying one person."), h("button", { class: "primary", onclick: login }, "Sign in / Sign up")));
    return;
  }
  const ev = currentEvent();
  const tabs = [["find", "Find rides"], ["post", "Post a ride"], ["mine", "My rides"]];
  if (state.isAdmin) tabs.push(["admin", "Admin"]);
  const picker = state.events.length > 1 && h("select", { onchange: async (e) => { state.eventId = e.target.value; await refresh(); } },
    state.events.map((x) => h("option", { value: x.id, selected: x.id === state.eventId }, x.name)));
  const views = { find: viewFind, post: viewPost, mine: viewMine, admin: viewAdmin };
  const focus = document.activeElement && document.activeElement.id;
  app.replaceChildren(
    ev ? h("div", {}, h("strong", {}, ev.name), h("span", { class: "muted" }, ` · ${ev.city}`)) : h("p", { class: "muted" }, "No active events yet."),
    picker,
    h("nav", {}, tabs.map(([k, t]) => h("button", { class: state.tab === k ? "on" : "", onclick: () => { state.tab = k; render(); } }, t))),
    ev || state.tab === "admin" ? views[state.tab]() : null);
  if (focus) { const el = document.getElementById(focus); if (el) el.focus(); }
}

async function refresh() {
  await loadEvents();
  await loadEventData();
  render();
}

async function main() {
  cfg = await (await fetch("/config.json", { cache: "no-store" })).json();
  const code = new URLSearchParams(location.search).get("code");
  if (code) {
    try {
      saveTokens(await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: location.origin + "/", code_verifier: sessionStorage.getItem("pkce") }));
    } catch (e) { console.error(e); }
    history.replaceState({}, "", "/");
  }
  if (!tokens) return render();
  const c = claims();
  state.isAdmin = String(c["cognito:groups"] || "").includes("admin");
  who.replaceChildren(h("span", {}, c.email), h("button", { onclick: logout }, "Sign out"));
  try {
    await refresh();
  } catch (e) {
    app.replaceChildren(h("p", { class: "err" }, e.message));
    return;
  }
  setInterval(() => {
    // refresh rides in the background, but not while someone is typing in a form
    if (state.tab === "find" || state.tab === "mine") loadEventData().then(render).catch(() => {});
  }, 30000);
}
main();
