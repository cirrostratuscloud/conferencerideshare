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

async function login(provider, afterTab) {
  if (afterTab) sessionStorage.setItem("afterLogin", afterTab);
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
      ...(provider ? { identity_provider: provider } : {}),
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
// All times are shown in the event's timezone, whatever the device is set to.
const eventTz = () => (currentEvent() && currentEvent().timezone) || undefined;
const dayKey = (d) => d.toLocaleDateString("en-CA", { timeZone: eventTz() });

function fmtTime(d) {
  const today = dayKey(new Date()) === dayKey(d);
  return d.toLocaleString([], { timeZone: eventTz(), ...(today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) });
}

function tzName() {
  const p = new Intl.DateTimeFormat([], { timeZone: eventTz(), timeZoneName: "short" }).formatToParts(new Date());
  return (p.find((x) => x.type === "timeZoneName") || {}).value || "";
}

function ago(d) {
  const m = Math.round((Date.now() - d) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : fmtTime(d);
}

function when(r) {
  const d = new Date(r.departAt);
  const mins = Math.round((d - Date.now()) / 60000);
  if (r.mode === "now") return h("span", { class: "badge now" }, "Leaving now");
  if (r.mode === "in10") return h("span", { class: "badge now" }, mins > 0 ? `Leaving soon (~${mins} min)` : "Leaving soon");
  if (mins > 0 && mins <= 60) return h("span", { class: "badge now" }, `In ${mins} min (${fmtTime(d)})`);
  if (mins <= 0) return h("span", { class: "badge" }, `Left ${fmtTime(d)}`);
  return h("span", { class: "badge" }, fmtTime(d));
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

const PLACES_API = () => `https://places.geo.${cfg.region}.amazonaws.com/v2`;

async function geo(path, body) {
  const r = await fetch(`${PLACES_API()}/${path}?key=${cfg.mapKey}`, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : {});
  if (!r.ok) throw new Error("location lookup failed");
  return r.json();
}

// Any address, hotel, restaurant... near the event (like Uber's search).
async function suggest(q) {
  const c = mapCenter();
  const d = await geo("suggest", { QueryText: q, MaxResults: 6, BiasPosition: [c.lon, c.lat] });
  return (d.ResultItems || []).filter((x) => x.Place && x.Place.PlaceId).map((x) => ({
    placeRef: x.Place.PlaceId,
    title: x.Title,
    label: (x.Place.Address && x.Place.Address.Label) || x.Title,
  }));
}

async function resolveSuggestion(x) {
  const d = await geo(`place/${encodeURIComponent(x.placeRef)}`);
  return { label: x.title, address: shortAddress(d.Address && d.Address.Label, x.title), lat: d.Position[1], lon: d.Position[0] };
}

async function currentLocation() {
  const pos = await new Promise((ok, fail) => navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 10000 }));
  const lon = pos.coords.longitude, lat = pos.coords.latitude;
  const d = await geo("reverse-geocode", { QueryPosition: [lon, lat], MaxResults: 1 }).catch(() => ({}));
  const it = (d.ResultItems || [])[0];
  const label = it ? shortAddress(it.Address && it.Address.Label, "") || it.Title : "My location";
  return { label: label || "My location", lat, lon };
}

// "Flamingo Las Vegas, 3555 Las Vegas Blvd S, Las Vegas, NV 89109, United States" -> "3555 Las Vegas Blvd S, Las Vegas"
function shortAddress(label, title) {
  if (!label) return undefined;
  let parts = label.split(", ").filter((p) => p !== "United States");
  if (title && parts[0] === title) parts = parts.slice(1);
  return parts.slice(0, 2).join(", ") || undefined;
}

// Search box over common places + any address. get() returns
//   {placeId} for a common place, {label, address, lat, lon} for a search result,
//   or {label} when the user typed text without picking anything.
function placeField({ placeholder = "Hotel, venue or address", common = true, myLocation = false, onPick } = {}) {
  let picked = null;
  let timer, seq = 0;
  const list = h("div", { class: "suggest hidden" });
  const input = h("input", { placeholder, autocomplete: "off" });
  const status = h("div", { class: "muted" });

  const choose = async (fn) => {
    list.classList.add("hidden");
    status.textContent = "";
    try {
      picked = await fn();
      input.value = picked.name || picked.label;
      if (onPick) onPick(picked);
    } catch (e) {
      status.textContent = e.message || "Could not get that location";
    }
  };
  const option = (main, sub, fn, cls = "") => h("button", { type: "button", class: `opt ${cls}`, onmousedown: (e) => e.preventDefault(), onclick: () => choose(fn) },
    h("div", {}, main), sub && h("div", { class: "muted" }, sub));

  const show = async () => {
    const q = input.value.trim().toLowerCase();
    const my = ++seq;
    const items = [];
    if (myLocation && !q && navigator.geolocation)
      items.push(option("📍 Current location", null, async () => { status.textContent = "Locating…"; return currentLocation(); }, "loc"));
    if (common)
      for (const p of state.places.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.address || "").toLowerCase().includes(q)).slice(0, q ? 4 : 30))
        items.push(option(p.name, p.address, async () => ({ placeId: p.id, name: p.name, lat: p.lat, lon: p.lon }), "common"));
    list.replaceChildren(...items);
    list.classList.toggle("hidden", !items.length && q.length < 3);
    if (q.length < 3) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const res = await suggest(input.value.trim()).catch(() => []);
      if (my !== seq) return; // a newer keystroke won
      list.append(...res.map((x) => option(x.title, shortAddress(x.label, x.title), () => resolveSuggestion(x))));
      if (!list.children.length) list.append(h("div", { class: "muted opt" }, "No matches"));
      list.classList.remove("hidden");
    }, 250);
  };
  input.addEventListener("input", () => { picked = null; show(); });
  input.addEventListener("focus", show);
  input.addEventListener("blur", () => setTimeout(() => list.classList.add("hidden"), 150));

  const el = h("div", { class: "placefield" }, input, list, status);
  el.get = () => {
    if (picked && picked.placeId) return { placeId: picked.placeId };
    if (picked) return { label: picked.label, address: picked.address, lat: picked.lat, lon: picked.lon };
    return input.value.trim() ? { label: input.value.trim() } : null;
  };
  el.input = input;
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
          const contact = prompt("How can the driver find you? (phone number, or e.g. \"red cap at the Venetian taxi line\")", localStorage.getItem("contact") || "");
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
    r.createdAt && h("div", { class: "muted" }, `Posted ${ago(new Date(r.createdAt))} · disappears ${fmtTime(new Date(r.expiresAt))}`),
    r.contact && h("div", {}, "How to find them: ", h("strong", {}, r.contact)),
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
    for (const r of rides) if (r.origin.lat != null) items.push({ key: "r" + r.id, lat: r.origin.lat, lon: r.origin.lon, cls: r.type, popup: h("div", {}, h("strong", {}, r.type === "offer" ? "Offering" : "Looking"), h("div", {}, `${r.origin.label} → ${r.destination.label}`), h("div", {}, fmtTime(new Date(r.departAt)))) });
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
    ...[["now", "Now"], ["in10", "Leaving soon"], ["scheduled", "Pick a time"]].map(([v, t], i) => h("label", {}, h("input", { type: "radio", name: "mode", value: v, checked: i === 0 }), t)));
  const origin = placeField({ placeholder: "Pickup: hotel, venue or address", myLocation: true });
  const dest = placeField({ placeholder: "Drop-off: hotel, venue or address" });
  const dt = h("input", { type: "datetime-local" });
  const dtWrap = h("div", { class: "hidden" }, dt, h("div", { class: "muted" }, `${currentEvent().city} time (${tzName()})`));
  mode.onchange = () => dtWrap.classList.toggle("hidden", mode.querySelector("input:checked").value !== "scheduled");
  const seats = h("input", { type: "number", min: 1, max: 6, value: 3 });
  const contact = h("input", { placeholder: "Phone number, or e.g. red cap at the Venetian taxi line", maxlength: 80, value: localStorage.getItem("contact") || "" });
  const notes = h("input", { placeholder: "e.g. Uber XL, split cost, 2 carry-ons", maxlength: 300 });
  
  const submit = h("button", { class: "primary", onclick: async () => {
    msg.className = ""; msg.textContent = "";
    submit.disabled = true;
    try {
      const m = mode.querySelector("input:checked").value;
      await api(`/events/${state.eventId}/rides`, { method: "POST", body: {
        type: type.querySelector("input:checked").value,
        mode: m,
        departLocal: m === "scheduled" ? dt.value : undefined,
        origin: origin.get(), destination: dest.get(),
        seats: Number(seats.value), contact: contact.value, notes: notes.value,
      } });
      localStorage.setItem("contact", contact.value);
      if (type.querySelector("input:checked").value === "offer") askNotificationPermission();
      go("mine");
      await refresh();
    } catch (e) {
      msg.className = "err"; msg.textContent = e.message;
    } finally { submit.disabled = false; }
  } }, "Post");
  return h("div", { class: "card" },
    h("label", {}, "What do you need?"), type,
    h("label", {}, "From"), origin,
    h("label", {}, "To"), dest,
    h("label", {}, "When"), mode, dtWrap,
    h("label", {}, "Seats offered / people in your party"), seats,
    h("label", {}, "How to find me"), contact,
    h("label", {}, "Notes (optional)"), notes,
    h("div", { style: "margin-top:12px" }, submit), msg);
}

function viewMine() {
  const rides = state.rides.filter((r) => r.mine || r.joined);
  return h("div", {}, rides.length ? rides.map(rideCard) : h("p", { class: "muted" }, "You have no active posts or joined rides."));
}

// ---------- admin: users ----------
const usersState = { list: null, q: "", loading: false, error: "" };

async function loadUsers() {
  usersState.loading = true;
  try {
    usersState.list = await api(`/admin/users?event=${encodeURIComponent(state.eventId || "")}`);
    usersState.error = "";
  } catch (e) {
    usersState.error = e.message;
  } finally {
    usersState.loading = false;
  }
}

function usersCard() {
  if (!usersState.list && !usersState.loading && !usersState.error) loadUsers().then(render);
  const me = claims().sub;
  const msg = h("div", { class: "err" }, usersState.error);
  const act = async (path, method, confirmText) => {
    if (confirmText && !confirm(confirmText)) return;
    try {
      await api(path, { method });
      await loadUsers();
      render();
    } catch (e) {
      msg.textContent = e.message;
    }
  };
  const search = h("input", { id: "user-search", placeholder: "Filter by email", value: usersState.q });
  const listBox = h("div");
  search.addEventListener("input", () => { usersState.q = search.value; fill(); });
  const all = usersState.list || [];
  const statusBadge = (u) => !u.enabled ? h("span", { class: "badge now" }, "disabled")
    : u.status === "CONFIRMED" ? h("span", { class: "badge offer" }, "confirmed")
    : h("span", { class: "badge" }, u.status.toLowerCase().replace(/_/g, " "));
  const card = h("div", { class: "card" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, "Users"),
      h("button", { onclick: () => { usersState.list = null; render(); } }, "Reload")),
    usersState.list && h("div", { class: "muted" },
      `${all.length} signed up · ${all.filter((u) => u.status === "CONFIRMED").length} confirmed · ${all.filter((u) => u.admin).length} admins · ${all.filter((u) => u.activePosts > 0).length} with active posts`),
    search,
    usersState.loading && !usersState.list ? h("p", { class: "muted" }, "Loading…") : null,
    listBox,
    msg);
  fill();
  return card;

  function fill() {
    const q = usersState.q.toLowerCase();
    listBox.replaceChildren(...all.filter((u) => !q || (u.email || "").toLowerCase().includes(q)).map(userRow));
  }
  function userRow(u) {
    return h("div", { class: "user-row" },
      h("div", { class: "row" },
        h("strong", { class: "grow" }, u.email || u.id, u.id === me ? " (you)" : ""),
        u.admin && h("span", { class: "badge request" }, "admin"), statusBadge(u)),
      h("div", { class: "muted" },
        `Signed up ${fmtTime(new Date(u.createdAt))} · ${u.activePosts} active post${u.activePosts === 1 ? "" : "s"} · joined ${u.joinedRides} ride${u.joinedRides === 1 ? "" : "s"}`),
      u.id !== me && h("div", { class: "row", style: "margin-top:6px" },
        u.admin
          ? h("button", { onclick: () => act(`/admin/users/${u.id}/admin`, "DELETE", `Remove admin from ${u.email}?`) }, "Remove admin")
          : h("button", { onclick: () => act(`/admin/users/${u.id}/admin`, "POST", `Make ${u.email} an admin?`) }, "Make admin"),
        u.enabled
          ? h("button", { class: "danger", onclick: () => act(`/admin/users/${u.id}/disable`, "POST", `Disable ${u.email}? They are signed out and cannot sign in again.`) }, "Disable")
          : h("button", { onclick: () => act(`/admin/users/${u.id}/enable`, "POST") }, "Enable")));
  }
}

function viewAdmin() {
  const msg = h("div");
  const run = async (fn) => { msg.className = ""; msg.textContent = ""; try { await fn(); await refresh(); } catch (e) { msg.className = "err"; msg.textContent = e.message; } };
  const f = (ph, extra = {}) => h("input", { placeholder: ph, ...extra });
  const en = f("Event name"), ec = f("City"), etz = f("Timezone", { value: "America/Los_Angeles" });
  const es = f("Start", { type: "date" }), ee = f("End", { type: "date" });
  const pn = f("Place name");
  let pos = {};
  let addr = "";
  const pa = placeField({ placeholder: "Search address (fills coordinates)", common: false, onPick: (x) => { pos = { lat: x.lat, lon: x.lon }; addr = x.address || x.label; if (!pn.value) pn.value = x.label; } });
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
      h("div", { style: "margin-top:8px" }, h("button", { class: "primary", onclick: () => run(() => api(`/admin/events/${state.eventId}/places`, { method: "POST", body: { name: pn.value, address: addr || (pa.get() || {}).label, kind: pk.value, ...pos } })) }, "Add place"))),
    usersCard(),
    msg);
}

// ---------- shell ----------
function render() {
  if (!tokens) {
    renderLanding();
    return;
  }
  const ev = currentEvent();
  const tabs = [["find", "Find rides"], ["post", "Post a ride"], ["mine", "My rides"]];
  if (state.isAdmin) tabs.push(["admin", "Admin"]);
  if (state.tab === "admin" && !state.isAdmin) {
    app.replaceChildren(h("div", { class: "card" }, h("p", {}, "You don't have access to the admin panel."), h("a", { href: "#find" }, "Back to rides")));
    return;
  }
  const picker = state.events.length > 1 && h("select", { onchange: async (e) => { state.eventId = e.target.value; await refresh(); } },
    state.events.map((x) => h("option", { value: x.id, selected: x.id === state.eventId }, x.name)));
  const views = { find: viewFind, post: viewPost, mine: viewMine, admin: viewAdmin };
  const focus = document.activeElement && document.activeElement.id;
  app.replaceChildren(...[
    ev ? h("div", {}, h("strong", {}, ev.name), h("span", { class: "muted" }, ` · ${ev.city}`)) : h("p", { class: "muted" }, "No active events yet."),
    picker,
    h("nav", {}, tabs.map(([k, t]) => h("button", { class: state.tab === k ? "on" : "", onclick: () => go(k) }, t))),
    ev || state.tab === "admin" ? views[state.tab]() : null,
  ].filter(Boolean));
  if (focus) { const el = document.getElementById(focus); if (el) el.focus(); }
}

// ---------- "someone joined your ride" popups ----------
// Seen joins are kept in localStorage, so joins that happened while the app was closed
// pop up on the next visit. While the app is open (also in a background tab) we poll.
const SEEN_KEY = "seenJoins";

function toast(text, onclick) {
  let box = document.getElementById("toasts");
  if (!box) document.body.append((box = h("div", { id: "toasts" })));
  const t = h("div", { class: "toast", onclick: () => { t.remove(); if (onclick) onclick(); } }, text, h("div", { class: "muted" }, "Tap to view"));
  box.append(t);
  setTimeout(() => t.remove(), 15000);
}

function checkNewJoins() {
  const seen = new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || "[]"));
  const current = [];
  for (const r of state.rides) {
    if (!r.mine || !r.joins) continue;
    for (const j of r.joins) {
      const key = `${r.id}|${j.name}|${j.contact}`;
      current.push(key);
      if (seen.has(key)) continue;
      const msg = `${j.name} joined your ride ${r.origin.label} → ${r.destination.label}. How to find them: ${j.contact}`;
      toast(msg, () => go("mine"));
      if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
        const n = new Notification("Someone joined your ride", { body: msg, tag: key });
        n.onclick = () => { window.focus(); go("mine"); };
      }
    }
  }
  localStorage.setItem(SEEN_KEY, JSON.stringify(current));
}

// Ask once, after the user posts an offer (browsers want a user gesture).
function askNotificationPermission() {
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
}

// ---------- signed-out landing page ----------
const landing = { data: null, error: "" };

async function loadLanding() {
  try {
    const r = await fetch("/api/public/overview");
    if (!r.ok) throw new Error();
    landing.data = await r.json();
    const first = landing.data[0];
    if (first) {
      state.events = [first.event];
      state.eventId = first.event.id;
      state.places = first.places;
    }
  } catch {
    landing.error = "Could not load rides right now.";
  }
}

function signInButtons(afterTab) {
  const labels = { Google: "Continue with Google", SignInWithApple: "Continue with Apple", LoginWithAmazon: "Continue with Amazon" };
  const providers = cfg.providers || [];
  return h("div", { class: "signin" },
    providers.map((p) => h("button", { class: `social ${p}`, onclick: () => login(p, afterTab) }, labels[p] || p)),
    h("button", { class: "primary", onclick: () => login(undefined, afterTab) }, providers.length ? "Sign in with email" : "Sign in / Sign up"));
}

function publicRideCard(r) {
  return h("div", { class: "card" },
    h("div", { class: "row" }, h("span", { class: `badge ${r.type}` }, r.type === "offer" ? "Offering" : "Looking"), when(r),
      h("span", { class: "grow" }),
      r.type === "offer" ? h("span", { class: "muted" }, `${r.seatsLeft}/${r.seats} seats left`) : h("span", { class: "muted" }, `party of ${r.party}`)),
    h("div", { class: "route" }, `${r.origin.label} → ${r.destination.label}`),
    h("div", { class: "muted" }, `Posted ${ago(new Date(r.createdAt))}`),
    h("div", { class: "row", style: "margin-top:8px" },
      h("button", { class: "primary", onclick: () => login(undefined, "find") }, r.type === "offer" ? "Sign in to join" : "Sign in to offer a seat")));
}

function renderLanding() {
  who.replaceChildren(h("button", { onclick: () => login(undefined, "find") }, "Sign in"));
  if (!landing.data && !landing.error) {
    app.replaceChildren(h("p", {}, "Loading…"));
    loadLanding().then(renderLanding);
    return;
  }
  const first = landing.data && landing.data[0];
  const intro = h("p", {}, "Share the Uber/Lyft between hotels and the venue instead of every car carrying one person. Offer your empty seats or find a ride, leaving now, soon or later.");
  if (!first) {
    app.replaceChildren(h("div", { class: "card" }, intro, landing.error && h("p", { class: "err" }, landing.error), signInButtons()));
    return;
  }
  const ev = first.event;
  const rides = first.rides;
  const offers = rides.filter((r) => r.type === "offer");
  const requests = rides.filter((r) => r.type === "request");
  const seats = offers.reduce((a, r) => a + r.seatsLeft, 0);
  const soon = rides.filter((r) => new Date(r.departAt) - Date.now() < 3600000).length;
  const dates = ev.startDate && ev.endDate
    ? `${new Date(ev.startDate + "T12:00:00Z").toLocaleDateString([], { month: "short", day: "numeric" })} – ${new Date(ev.endDate + "T12:00:00Z").toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}`
    : "";
  const stat = (n, label) => h("div", { class: "stat" }, h("div", { class: "num" }, String(n)), h("div", { class: "muted" }, label));

  const mapNode = mapElement();
  setTimeout(() => {
    if (!map) return;
    map.resize();
    const items = [];
    for (const p of state.places) if (p.lat != null) items.push({ key: "p" + p.id, lat: p.lat, lon: p.lon, cls: "place", popup: h("div", {}, h("strong", {}, p.name), h("div", {}, p.address)) });
    for (const r of rides) if (r.origin.lat != null) items.push({ key: "r" + r.id, lat: r.origin.lat, lon: r.origin.lon, cls: r.type, popup: h("div", {}, h("strong", {}, r.type === "offer" ? `Offering ${r.seatsLeft} seat(s)` : "Looking for a ride"), h("div", {}, `${r.origin.label} → ${r.destination.label}`), h("div", {}, fmtTime(new Date(r.departAt)))) });
    showMarkers(items);
  }, 0);

  app.replaceChildren(...[
    h("div", { class: "card hero" },
      h("h2", {}, ev.name),
      h("div", { class: "muted" }, [ev.city, dates].filter(Boolean).join(" · ")),
      intro,
      h("div", { class: "stats" }, stat(rides.length, "open rides"), stat(seats, "seats offered"), stat(requests.length, "people looking"), stat(soon, "leaving within 1h")),
      h("div", { class: "row cta" },
        h("button", { class: "primary big", onclick: () => login(undefined, "find") }, "Find a ride"),
        h("button", { class: "big", onclick: () => login(undefined, "post") }, "Offer a ride"))),
    mapNode,
    h("h3", {}, rides.length ? "Open rides" : "No open rides yet. Be the first to post one!"),
    ...rides.slice(0, 20).map(publicRideCard),
    rides.length > 20 && h("p", { class: "muted" }, `…and ${rides.length - 20} more. Sign in to see them all.`),
    h("div", { class: "card" }, h("strong", {}, "Sign in to find or offer a ride"), signInButtons("find")),
  ].filter(Boolean));
}

// Tabs live in the URL hash so the admin panel has a link (#admin).
const TABS = ["find", "post", "mine", "admin"];
function go(tab) {
  if (location.hash !== "#" + tab) location.hash = tab; // triggers hashchange -> render
  else render();
}
window.addEventListener("hashchange", () => {
  const t = location.hash.slice(1);
  state.tab = TABS.includes(t) ? t : "find";
  render();
});

// Admin access is decided by the API, not by reading the token in the browser.
// Every /api/admin/* call is also checked server-side, so the UI alone grants nothing.
async function checkAdmin() {
  try {
    await api("/admin/me");
    return true;
  } catch {
    return false;
  }
}

async function refresh() {
  await loadEvents();
  await loadEventData();
  render();
  checkNewJoins();
}

async function main() {
  cfg = await (await fetch("/config.json", { cache: "no-store" })).json();
  const qs = new URLSearchParams(location.search);
  // First social sign-in for an existing email account: the pre sign-up trigger links the
  // accounts, but Cognito still rejects that one attempt ("Already found an entry for
  // username Google_..."). Signing in again with the same provider then works.
  const err = qs.get("error_description") || "";
  const linked = /Already found an entry for username (\w+?)_/.exec(err);
  if (linked && !sessionStorage.getItem("relinked")) {
    sessionStorage.setItem("relinked", "1");
    return login(linked[1]);
  }
  if (err) {
    history.replaceState({}, "", "/");
    sessionStorage.removeItem("relinked");
    app.replaceChildren(h("div", { class: "card" }, h("p", { class: "err" }, "Sign-in failed: " + err), h("button", { class: "primary", onclick: () => login() }, "Try again")));
    return;
  }
  sessionStorage.removeItem("relinked");
  const code = qs.get("code");
  if (code) {
    try {
      saveTokens(await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: location.origin + "/", code_verifier: sessionStorage.getItem("pkce") }));
    } catch (e) { console.error(e); }
    history.replaceState({}, "", "/");
  }
  if (!tokens) return render();
  const after = sessionStorage.getItem("afterLogin");
  if (after) {
    sessionStorage.removeItem("afterLogin");
    history.replaceState({}, "", "/#" + after);
  }
  const c = claims();
  const t = location.hash.slice(1);
  state.tab = TABS.includes(t) ? t : "find";
  state.isAdmin = String(c["cognito:groups"] || "").includes("admin") && (await checkAdmin());
  who.replaceChildren(...[
    h("span", {}, c.email),
    state.isAdmin && h("a", { href: "#admin", class: "hdr-link" }, "Admin panel"),
    h("button", { onclick: logout }, "Sign out"),
  ].filter(Boolean));
  try {
    await refresh();
  } catch (e) {
    app.replaceChildren(h("p", { class: "err" }, e.message));
    return;
  }
  setInterval(() => {
    // Always poll so join popups arrive; only re-render list views so forms being typed in are left alone.
    loadEventData()
      .then(() => {
        if (state.tab === "find" || state.tab === "mine") render();
        checkNewJoins();
      })
      .catch(() => {});
  }, 20000);
}
main();
