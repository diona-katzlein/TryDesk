const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { resolveTurnServers, isAllowedOrigin, handleVersionHttp, handleWebConsoleHttp, createFleetManager } = require("./fleet-manager");

const PORT = Number(process.env.PORT) || 9100;
const TURN_SECRET = process.env.TURN_SECRET || "";
const TURN_HOST = process.env.TURN_HOST || "";
const TURN_PORT = Number(process.env.TURN_PORT) || 3478;
const TURN_TTL = 2 * 3600;   // short-lived TURN credentials limit sniff-and-reuse to ~2h
const OWNERS_FILE = process.env.OWNERS_FILE || "";
const OWNERS_CAP = 100000;   // bound the reserved-ID map so churn can't exhaust disk/memory
// Flood limits. The defaults below; an extension may change them while the server runs (control.setLimits).
//   msgPerSec          messages per second on one connection (ICE can burst, so leave headroom)
//   connReqPer10s      connection requests per 10 s from one connection
//   connReqPerIp10s    the same, per client IP (an office behind one NAT gets four times one connection's share)
//   connPerIp          connections open at once from one IP
//   incomingPerMin     prompts one PC may get per minute, from everyone together
//   incomingPerIpPerMin  prompts one PC may get per minute from one IP
const LIMIT_DEFAULTS = Object.freeze({
  msgPerSec: 120,
  connReqPer10s: 10,
  connReqPerIp10s: Number(process.env.CONN_REQ_PER_IP_10S) || 120,
  connPerIp: Number(process.env.CONN_PER_IP) || 1000, // Supports hundreds of RS PCs behind a single hospital NAT IP
  incomingPerMin: 30,
  incomingPerIpPerMin: 12,
});
const LIMIT_RANGE = { msgPerSec: [20, 1000], connReqPer10s: [1, 50], connReqPerIp10s: [2, 1000], connPerIp: [2, 5000], incomingPerMin: [2, 300], incomingPerIpPerMin: [1, 120] };
const limits = { ...LIMIT_DEFAULTS };
// Oldest app version allowed to connect ("" = no check; self-hosted servers leave it unset). Apps from 1.2.8 also read
// "minimum" from the website's version.json and stop themselves; this reaches the older ones, which never do: they get
// told to update (a server "error" shows as a toast in every version) and their requests are refused.
const MIN_CLIENT_VERSION = /^\d+\.\d+\.\d+$/.test(process.env.MIN_CLIENT_VERSION || "") ? process.env.MIN_CLIENT_VERSION : "";
let minClientVersion = MIN_CLIENT_VERSION;   // the env value, unless an extension changes it (see "Extensions" below)
const UPDATE_URL_TEXT = process.env.UPDATE_URL_TEXT || "server internal IT/SIRS RS Mutiara Sukma";
function parseVerTuple(v) {
  const m = String(v || "").match(/^(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9]+-(\d+))?/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)] : [0, 0, 0, 0];
}
function verLess(a, b) {
  const x = parseVerTuple(a), y = parseVerTuple(b);
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}
// The version a client is running: what it reports at sign-in (1.2.0+), else "TryDesk/x.y.z" in the desktop app's
// User-Agent. "" = can't tell (a very old phone app, a script): never blocked on a guess.
function clientVersion(ws, msg) {
  const said = msg.app && typeof msg.app === "object" && typeof msg.app.v === "string" ? msg.app.v : "";
  if (/^\d+\.\d+\.\d+(-[A-Za-z0-9._-]+)?$/.test(said)) return said;
  const m = String(ws.ua || "").match(/TryDesk\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)/i);
  return m ? m[1] : "";
}
const tooOld = (ws) => !!(minClientVersion && ws && ws.ver && verLess(ws.ver, minClientVersion));
// Text the app shows as a toast. Apps translate only the texts they already know, so a message added on the server
// later stays Indonesian on an English screen. Apps from 1.3.2 say their language at sign-in and get just that one;
// older ones get both, the system language (Accept-Language) first. Every user-visible server text goes through here.
function say(ws, id, en) {
  if (ws && ws.lang === "id") return id;
  if (ws && ws.lang === "en") return en;
  return ws && ws.sysId ? `${id} · ${en}` : `${en} · ${id}`;
}

const online = new Map();      // id -> ws
const owners = new Map();      // id -> sha256(token) (keeps an ID reserved for the device that owns it)
// Only a hash of the owner token is kept: whoever reads the owners file can't register as someone else's device.
// Files written before 1.3.3 hold the raw 32-hex token; those entries are hashed the first time the device shows up.
const tokenHash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
const ownerMatches = (id, token) => { const v = owners.get(id); return !!v && (v === tokenHash(token) || (v.length === 32 && v === token)); };
// Multi-session: a client (the viewer) may control several remotes at once, so these track SETS,
// not single values. A host stays single-session (it has at most one pairing).
const pending = new Map();     // requesterId -> Set<targetId>  (outgoing requests awaiting accept)
const pairs = new Map();       // id -> Set<peerId>            (active pairings, both directions)
const hosting = new Map();     // hostId -> viewerId           (who is controlling whom: only hosting makes "busy")
const away = new Map();        // id -> timer                  (socket dropped; pairings kept briefly for a re-register)
const AWAY_GRACE_MS = 30000;

if (OWNERS_FILE && fs.existsSync(OWNERS_FILE)) {
  try {
    for (const [id, token] of Object.entries(JSON.parse(fs.readFileSync(OWNERS_FILE, "utf8")))) owners.set(id, token);
    console.log(`Loaded ${owners.size} reserved IDs`);
  } catch (e) {
    console.error("Cannot read owners file:", e.message);
  }
}

let saveTimer = null;
function saveOwners() {
  if (!OWNERS_FILE || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = `${OWNERS_FILE}.tmp`;
    fs.writeFile(tmp, JSON.stringify(Object.fromEntries(owners)), (err) => {
      if (err) return console.error("Cannot save owners file:", err.message);
      fs.rename(tmp, OWNERS_FILE, () => {});
    });
  }, 1000);
}

// Cloudflare Realtime TURN (if CF_TURN_KEY_ID + CF_TURN_API_TOKEN are set) with fallback to coturn "use-auth-secret"
async function turnServers(id) {
  void id;
  return resolveTurnServers({ turnSecret: TURN_SECRET, turnHost: TURN_HOST, turnPort: TURN_PORT, turnTtl: TURN_TTL });
}

function newId() {
  let id;
  do {
    const n = String(crypto.randomInt(100000000, 1000000000));
    id = `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
  } while (online.has(id) || owners.has(id));
  return id;
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function sendTo(id, msg) {
  send(online.get(id), msg);
}

function peersOf(id) { return pairs.has(id) ? [...pairs.get(id)] : []; }

function addPair(a, b) {
  if (!pairs.has(a)) pairs.set(a, new Set());
  if (!pairs.has(b)) pairs.set(b, new Set());
  pairs.get(a).add(b); pairs.get(b).add(a);
}
function removePair(a, b) {
  const sa = pairs.get(a); if (sa) { sa.delete(b); if (!sa.size) pairs.delete(a); }
  const sb = pairs.get(b); if (sb) { sb.delete(a); if (!sb.size) pairs.delete(b); }
  if (hosting.get(a) === b) { hosting.delete(a); note("session-end", { host: a, viewer: b }); fleetMgr.onSessionStateChanged(a); }
  if (hosting.get(b) === a) { hosting.delete(b); note("session-end", { host: b, viewer: a }); fleetMgr.onSessionStateChanged(b); }
}
// A target is busy only while it is being CONTROLLED by someone still around. A PC that is itself controlling
// other PCs (a technician's machine) can still be asked — the client accepts hosting next to its viewer tabs.
function isHostingBusy(target) {
  const viewer = hosting.get(target);
  return !!viewer && (online.has(viewer) || away.has(viewer)) && !!pairs.get(target) && pairs.get(target).has(viewer);
}
function addPending(req, target) {
  if (!pending.has(req)) pending.set(req, new Set());
  pending.get(req).add(target);
}
function removePending(req, target) {
  const s = pending.get(req); if (s) { s.delete(target); if (!s.size) pending.delete(req); }
}

// Drop ONE pairing (id <-> peer) and tell the peer. Leaves the client's OTHER sessions intact. bye = the client
// ended it on purpose (with a short reason), so the peer neither auto-reconnects nor waits for its own timeout.
function unpairPeer(id, peer, bye = null) {
  if (pairs.get(id) && pairs.get(id).has(peer)) {
    removePair(id, peer);
    sendTo(peer, bye ? { type: "peer-disconnected", fromId: id, bye: true, reason: bye.reason } : { type: "peer-disconnected", fromId: id });
  }
}
// Drop ALL of id's pairings and outgoing requests (used on socket close, and for a legacy
// single-session client that sends "disconnect" without a targetId).
function unpairAll(id) {
  for (const peer of peersOf(id)) { removePair(id, peer); sendTo(peer, { type: "peer-disconnected", fromId: id }); }
  if (pending.has(id)) { for (const target of pending.get(id)) sendTo(target, { type: "request-cancelled", fromId: id }); pending.delete(id); }
}

// Evict oldest non-online reserved IDs when the map grows past the cap (Map preserves insert order).
function capOwners() {
  if (owners.size <= OWNERS_CAP) return;
  for (const id of owners.keys()) {
    if (owners.size <= OWNERS_CAP) break;
    if (!online.has(id)) owners.delete(id);
  }
}

// Per-socket flood limiter: a rolling 1s budget for all messages, plus a tighter 10s budget for
// connect-request (stops connection-prompt spam and online password brute-forcing).
function rateOk(ws) {
  const now = Date.now();
  if (now - (ws.rlStart || 0) > 1000) { ws.rlStart = now; ws.rlCount = 0; }
  if (++ws.rlCount === limits.msgPerSec + 1) note("msg-flood", { id: ws.clientId || "", ip: ws.ip });   // once per second at most
  return ws.rlCount <= limits.msgPerSec;
}
// The per-socket budget alone was reset by simply reconnecting, so the same budgets are also kept per client IP
// (an office behind one NAT gets four times a single socket's share) and per target: no PC gets more than
// limits.incomingPerMin prompts a minute, however many IPs ask — a flood could otherwise keep it "busy" for everyone.
// The per-target budget is counted per asking IP first, so one hostile sender can't use up a PC's whole budget and
// lock everyone else out; the overall per-target cap only bites when many IPs pile on together.
const ipReqTimes = new Map();      // ip -> [timestamps]
const targetReqTimes = new Map();  // targetId -> [timestamps]
const pairReqTimes = new Map();    // "targetId|ip" -> [timestamps]
function withinBudget(map, key, windowMs, max, now) {
  const times = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (times.length >= max) { map.set(key, times); return false; }
  times.push(now);
  map.set(key, times);
  return true;
}
function connReqOk(ws) {
  const now = Date.now();
  ws.crTimes = (ws.crTimes || []).filter((t) => now - t < 10000);
  if (ws.crTimes.length >= limits.connReqPer10s) return false;
  if (!withinBudget(ipReqTimes, ws.ip || "?", 10000, limits.connReqPerIp10s, now)) return false;
  ws.crTimes.push(now);
  return true;
}
function incomingOk(target, ip) {
  const now = Date.now();
  return withinBudget(pairReqTimes, `${target}|${ip || "?"}`, 60000, limits.incomingPerIpPerMin, now)
    && withinBudget(targetReqTimes, target, 60000, limits.incomingPerMin, now);
}
// Drop expired entries so the two maps stay small (called from the keep-alive sweep).
function sweepReqBudgets() {
  const now = Date.now();
  for (const [map, windowMs] of [[ipReqTimes, 10000], [targetReqTimes, 60000], [pairReqTimes, 60000]]) {
    for (const [k, times] of map) if (!times.some((t) => now - t < windowMs)) map.delete(k);
  }
}

// A device or address the server operator has blocked: told why in its own words, then dropped.
function refuseBlocked(ws) {
  send(ws, { type: "error", code: "blocked", message: say(ws,
    "Perangkat atau jaringan ini diblokir oleh pengelola server TryDesk.",
    "This device or network has been blocked by the TryDesk server operator.") });
  setTimeout(() => { try { ws.close(4003, "blocked"); } catch {} }, 200);
}

async function register(ws, msg) {
  if (ws.clientId || ws._registering) return;
  ws._registering = true;
  let id = typeof msg.id === "string" ? msg.id : null;
  const token = typeof msg.token === "string" && msg.token.length >= 16 ? msg.token : null;
  // known = this device already owns its ID (false = signing in would hand out a new one)
  const known = !!(id && token && /^\d{3} \d{3} \d{3}$/.test(id) && ownerMatches(id, token));
  if (ext && ext.refuse && ext.refuse({ id, ip: ws.ip, known })) {
    note("blocked", { id, ip: ws.ip });
    return refuseBlocked(ws);
  }

  const valid = id && /^\d{3} \d{3} \d{3}$/.test(id) && token;
  const ownedByOther = valid && owners.has(id) && !ownerMatches(id, token);
  if (!valid || ownedByOther) id = newId();
  else if (online.has(id) && online.get(id) !== ws) {
    const old = online.get(id);
    if (ownerMatches(id, token)) { try { old.terminate(); } catch {} }
    else id = newId();
  }

  const finalToken = token || crypto.randomBytes(16).toString("hex");
  if (owners.get(id) !== tokenHash(finalToken)) {
    owners.set(id, tokenHash(finalToken));
    capOwners();
    saveOwners();
  }
  online.set(id, ws);
  ws.clientId = id;
  ws.since = Date.now();
  ws.ver = clientVersion(ws, msg);
  const lang = msg.app && typeof msg.app === "object" ? msg.app.lang : "";
  ws.lang = lang === "id" || lang === "en" ? lang : "";
  if (ext) ext.onRegister(ws, msg);
  if (away.has(id)) { clearTimeout(away.get(id)); away.delete(id); }
  if (Array.isArray(msg.live)) {
    const live = new Set(msg.live.filter((p) => typeof p === "string").slice(0, 32));
    for (const peer of peersOf(id)) {
      if (!live.has(peer)) { removePair(id, peer); sendTo(peer, { type: "peer-disconnected", fromId: id }); }
    }
  }
  fleetMgr.onClientOnline(id, ws, msg);
  const iceServers = await turnServers(id);
  ws._registering = false;
  if (online.get(id) !== ws) return;
  send(ws, { type: "registered", clientId: id, token: finalToken, iceServers });
  if (tooOld(ws)) send(ws, { type: "error", code: "too-old", targetId: "update", message: say(ws,
    `TryDesk ${ws.ver} sudah terlalu lama dan tidak bisa terhubung lagi. Perbarui ke versi terbaru di ${UPDATE_URL_TEXT}`,
    `TryDesk ${ws.ver} is too old and can no longer connect. Update to the latest version at ${UPDATE_URL_TEXT}`) });
  console.log(`[+] ${id} (${online.size} online)`);
}

function handle(ws, msg) {
  if (msg.type === "register") {
    if (!ws.clientId && !ws._registering) register(ws, msg).catch((e) => console.error("register failed:", e && e.message));
    return;
  }
  const me = ws.clientId;
  if (!me) return;

  switch (msg.type) {
    case "lang":   // the user switched the app's language (1.3.2+)
      if (msg.lang === "id" || msg.lang === "en") ws.lang = msg.lang;
      break;
    case "connect-request": {
      // Errors name the request's target so a client with several tabs closes the right one.
      const rawTarget = typeof msg.targetId === "string" ? msg.targetId.slice(0, 24).trim() : "";
      let target = rawTarget;
      const cleanPref = rawTarget.replace(/^(SIRS|RSMS|TD)[-\s]*/i, "");
      const digitsOnly = cleanPref.replace(/\D/g, "");
      if (/^(SIRS|RSMS|TD)[-\s]/i.test(rawTarget) || /^\d{7,9}$/.test(digitsOnly)) {
        if (digitsOnly.length === 9) {
          target = `${digitsOnly.slice(0, 3)} ${digitsOnly.slice(3, 6)} ${digitsOnly.slice(6, 9)}`;
        } else if (digitsOnly.length === 7) {
          const pref7 = `${digitsOnly.slice(0, 3)} ${digitsOnly.slice(3, 6)} ${digitsOnly.slice(6, 7)}`;
          for (const k of online.keys()) {
            if (k.startsWith(pref7)) { target = k; break; }
          }
        }
        if (target !== rawTarget && /^\d{3} \d{3} \d{3}$/.test(target)) {
          send(ws, { type: "id-resolved", queryId: rawTarget, targetId: target });
        }
      }
      // Something that can never be an ID (the Android app's "td-probe" socket check) is answered at once and costs
      // no budget: it reaches nobody, and counting it used to eat the phone's own connect budget.
      if (!/^\d{3} \d{3} \d{3}$/.test(target)) {
        send(ws, { type: "error", code: "offline", targetId: rawTarget, message: "ID tidak ditemukan atau sedang offline" });
        return;
      }
      if (!connReqOk(ws)) {
        note("ratelimit", { id: me, target });
        send(ws, { type: "error", code: "ratelimit", targetId: target, message: "Terlalu banyak permintaan, coba lagi sebentar" });
        return;
      }
      if (target === me || !online.has(target)) {
        send(ws, { type: "error", code: "offline", targetId: target, message: "ID tidak ditemukan atau sedang offline" });
        return;
      }
      if (tooOld(ws)) {
        send(ws, { type: "error", code: "too-old", targetId: target, message: say(ws,
          `TryDesk ${ws.ver} sudah terlalu lama. Perbarui ke versi terbaru di ${UPDATE_URL_TEXT} agar bisa terhubung lagi`,
          `TryDesk ${ws.ver} is too old. Update to the latest version at ${UPDATE_URL_TEXT} to connect again`) });
        return;
      }
      if (tooOld(online.get(target))) {
        send(ws, { type: "error", code: "peer-too-old", targetId: target, message: say(ws,
          `PC tujuan memakai TryDesk versi lama. Minta pemiliknya memperbarui di ${UPDATE_URL_TEXT}`,
          `The remote PC runs an old TryDesk. Ask its owner to update at ${UPDATE_URL_TEXT}`) });
        // The old PC is told too. targetId names the requester, a tab it has no session for, so nothing closes there.
        sendTo(target, { type: "error", code: "peer-too-old-host", targetId: me, message: say(online.get(target),
          `Ada yang mencoba terhubung, tapi TryDesk di PC ini versi lama. Perbarui di ${UPDATE_URL_TEXT}`,
          `Someone tried to connect, but this PC runs an old TryDesk. Update at ${UPDATE_URL_TEXT}`) });
        return;
      }
      // Block controlling your own PC. A second TryDesk instance on the same device shares the
      // owner token (stored per-machine), so same owner token = same machine even though the two
      // instances have different IDs. Remoting it would cause an infinite screen loop / input bounce.
      const myOwner = owners.get(me);
      if (myOwner && myOwner === owners.get(target)) {
        send(ws, { type: "error", code: "self", targetId: target, message: "Tidak bisa me-remote PC Anda sendiri" });
        return;
      }
      // Clear stale state before the "busy" check so an abrupt drop never blocks a fresh request,
      // WITHOUT touching this client's other live sessions. Covers: a stale me<->target half-pair,
      // and target pairings to peers that have already gone offline.
      unpairPeer(me, target);
      for (const peer of peersOf(target)) { if (!online.has(peer) && !away.has(peer)) removePair(target, peer); }
      // A host is single-session: busy while someone (still around) is controlling it.
      if (isHostingBusy(target)) {
        send(ws, { type: "error", code: "busy", targetId: target, message: "Remote desktop sedang dalam sesi lain" });
        return;
      }
      // Counted only for a request that would really pop up on the target (not a self or busy refusal).
      if (!incomingOk(target, ws.ip)) {
        note("ratelimit", { id: me, target });
        send(ws, { type: "error", code: "target-ratelimit", targetId: target, message: say(ws,
          "PC tujuan sedang menerima terlalu banyak permintaan, coba lagi sebentar",
          "The remote PC is getting too many requests, try again in a moment") });
        return;
      }
      addPending(me, target);
      note("request", { from: me, to: target });
      turnServers(me).then((freshIce) => {
        if (freshIce && freshIce.length) {
          send(ws, { type: "fleet-ice-refresh", iceServers: freshIce });
          sendTo(target, { type: "fleet-ice-refresh", iceServers: freshIce });
        }
        sendTo(target, {
          type: "incoming-connection",
          fromId: me,
          fromName: (typeof msg.fromName === "string" && msg.fromName.slice(0, 64)) || "TryDesk User",
        });
      }).catch(() => {
        sendTo(target, {
          type: "incoming-connection",
          fromId: me,
          fromName: (typeof msg.fromName === "string" && msg.fromName.slice(0, 64)) || "TryDesk User",
        });
      });
      break;
    }
    case "cancel-request": {
      // Scoped to a specific target when given (multi-session); legacy clients cancel all.
      if (msg.targetId) {
        if (pending.get(me) && pending.get(me).has(msg.targetId)) {
          removePending(me, msg.targetId);
          sendTo(msg.targetId, { type: "request-cancelled", fromId: me });
        }
      } else if (pending.has(me)) {
        for (const target of pending.get(me)) sendTo(target, { type: "request-cancelled", fromId: me });
        pending.delete(me);
      }
      break;
    }
    case "connection-accepted": {
      const requester = msg.targetId;
      if (!pending.get(requester) || !pending.get(requester).has(me)) return;
      removePending(requester, me);
      unpairPeer(me, requester);          // clear only a stale pairing with this requester
      addPair(me, requester);
      hosting.set(me, requester);         // me (the accepting side) is now being controlled by requester
      note("accepted", { host: me, viewer: requester });
      fleetMgr.onSessionStateChanged(me);
      sendTo(requester, { type: "connection-accepted", fromId: me });
      break;
    }
    case "connection-rejected": {
      const requester = msg.targetId;
      if (!pending.get(requester) || !pending.get(requester).has(me)) return;
      removePending(requester, me);
      const reason = typeof msg.reason === "string" ? msg.reason.slice(0, 160) : "";
      note("rejected", { host: me, viewer: requester, reason });
      sendTo(requester, { type: "connection-rejected", fromId: me, reason });
      break;
    }
    // Server-blind access-password handshake: the server only relays the salt, a one-shot nonce and
    // the viewer's HMAC between a pending pair — it never sees the password. Host → requester.
    case "connection-challenge": {
      const requester = msg.targetId;
      if (!pending.get(requester) || !pending.get(requester).has(me)) return;
      sendTo(requester, {
        type: "connection-challenge", fromId: me,
        salt: typeof msg.salt === "string" ? msg.salt.slice(0, 64) : "",
        nonce: typeof msg.nonce === "string" ? msg.nonce.slice(0, 128) : "",
      });
      break;
    }
    // Requester → host.
    case "connection-response": {
      const targetHost = msg.targetId;
      if (!pending.get(me) || !pending.get(me).has(targetHost)) return;
      sendTo(targetHost, {
        type: "connection-response", fromId: me,
        response: typeof msg.response === "string" ? msg.response.slice(0, 128) : "",
      });
      break;
    }
    case "offer":
    case "answer":
    case "ice-candidate": {
      const peer = msg.targetId;
      if (!peer || !pairs.get(me) || !pairs.get(me).has(peer)) return;
      // mac (1.3.3+): the sender's signature over its offer/answer under the password key; relayed, never checked here.
      sendTo(peer, { type: msg.type, fromId: me, offer: msg.offer, answer: msg.answer, candidate: msg.candidate, ...(typeof msg.mac === "string" ? { mac: msg.mac.slice(0, 128) } : {}) });
      // Same-PC & Multi-VPN LAN mDNS Fallback: browsers mask host candidates as <uuid>.local, which Windows VPN
      // adapters (Tailscale / WireGuard / SIMRS) frequently block on UDP 5353. Synthesize direct IP host candidates
      // when both peers are on the same machine or private LAN so WebRTC connects immediately without mDNS.
      if (msg.type === "ice-candidate" && msg.candidate && typeof msg.candidate.candidate === "string") {
        const candStr = msg.candidate.candidate;
        const m = candStr.match(/^(\S+\s+\d+\s+udp\s+\d+\s+)([0-9a-f-]{8,}\.local)(\s+\d+\s+typ\s+host\b.*)$/i);
        const peerWs = online.get(peer);
        if (m && peerWs) {
          const extraIps = new Set();
          if (ws.ip === peerWs.ip || (PRIVATE_PEER.test(ws.ip || "") && PRIVATE_PEER.test(peerWs.ip || ""))) {
            if (ws.ip === peerWs.ip || ws.ip === "127.0.0.1" || ws.ip === "::1") extraIps.add("127.0.0.1");
            if (/^\d+\.\d+\.\d+\.\d+$/.test(ws.ip || "") && ws.ip !== "127.0.0.1") extraIps.add(ws.ip);
            for (const lip of fleetMgr.getDeviceLanIps(me)) {
              if (/^\d+\.\d+\.\d+\.\d+$/.test(lip)) extraIps.add(lip);
            }
          }
          for (const ipAddr of extraIps) {
            send(peerWs, {
              type: "ice-candidate",
              fromId: me,
              candidate: {
                ...msg.candidate,
                candidate: `${m[1]}${ipAddr}${m[3]}`,
              },
            });
          }
        }
      }
      break;
    }
    case "disconnect":
      // Scoped to one peer when given (multi-session); legacy clients drop everything.
      if (msg.targetId) unpairPeer(me, msg.targetId, msg.bye ? { reason: typeof msg.reason === "string" ? msg.reason.slice(0, 120) : "" } : null);
      else unpairAll(me);
      break;
    default:
      fleetMgr.handleMessage(ws, msg);
      break;
  }
}

// Extensions: an optional module at ./extensions (a file or a folder) for whoever runs a server and wants extra
// moderation or logging. None comes with this repository and the server works the same without one. Only "not there
// at all" is silent: a file missing INSIDE an extension is logged, so a broken install doesn't fail unnoticed.
// What an extension may do through `control`: end a running session, drop a device's connection, change the oldest
// app version allowed, and change the flood limits. Each returns false when there is nothing to act on.
const control = {
  limitDefaults: LIMIT_DEFAULTS,
  limitRange: LIMIT_RANGE,
  limits: () => ({ ...limits }),
  // Whole numbers inside LIMIT_RANGE only; a missing key goes back to its default. All or nothing.
  setLimits(next) {
    const out = {};
    for (const k of Object.keys(LIMIT_DEFAULTS)) {
      const v = next && next[k] !== undefined && next[k] !== null ? Number(next[k]) : LIMIT_DEFAULTS[k];
      if (!Number.isInteger(v) || v < LIMIT_RANGE[k][0] || v > LIMIT_RANGE[k][1]) return false;
      out[k] = v;
    }
    Object.assign(limits, out);
    return true;
  },
  envMinVersion: MIN_CLIENT_VERSION,
  minVersion: () => minClientVersion,
  setMinVersion(v) {
    if (v !== "" && !/^\d+\.\d+\.\d+$/.test(v)) return false;
    minClientVersion = v;
    return true;
  },
  // Both sides get a deliberate "bye": the session closes there and the viewer does not reconnect by itself.
  endSession(host) {
    const viewer = hosting.get(host);
    if (!viewer) return false;
    removePair(host, viewer);
    sendTo(viewer, { type: "peer-disconnected", fromId: host, bye: true, reason: "" });
    sendTo(host, { type: "peer-disconnected", fromId: viewer, bye: true, reason: "" });
    return true;
  },
  // The app reconnects by itself a moment later unless the device is also blocked.
  disconnect(id) {
    const ws = online.get(id);
    if (!ws) return false;
    try { ws.close(4000, "closed by server"); } catch {}
    return true;
  },
};
const EXT_DIR = path.join(__dirname, "extensions");
let ext = null;
try { ext = require(EXT_DIR)({ online, hosting, owners, control }); }
catch (e) {
  const absent = e.code === "MODULE_NOT_FOUND" && !(e.requireStack || []).some((p) => p.startsWith(EXT_DIR));
  if (!absent) console.error("extensions:", e.message);
}
function note(type, info) { if (ext) ext.onEvent(type, info); }

const fleetMgr = createFleetManager({ online, hosting, owners, send, sendTo, addPending, isHostingBusy, unpairPeer, peersOf, removePair });

// Serves /health, /update/version.json, /downloads/*, and the Web Fleet Console (/ and /admin).
const server = http.createServer((req, res) => {
  const noStore = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
  let url;
  try { url = new URL(req.url || "/", "http://x"); } catch { res.writeHead(400, noStore); return res.end(); }
  if (url.pathname === "/health") {
    res.writeHead(200, noStore);
    return res.end("TryDesk RS Mutiara Sukma signaling & fleet server OK\n");
  }
  if (handleVersionHttp(req, res, url)) return;
  if (handleWebConsoleHttp(req, res, url)) return;
  if (ext && ext.handleHttp(req, res, url, noStore)) return;
  res.writeHead(200, noStore);
  res.end("TryDesk RS Mutiara Sukma signaling & fleet server OK\n");
});

const APP_ORIGINS = new Set([
  "https://trydesk.sianas.id",
  "https://app.rsmutiarasukma.ntbprov.go.id",
  "https://desk.rsmutiarasukma.ntbprov.go.id",
  ...(process.env.APP_ORIGIN ? [process.env.APP_ORIGIN] : []),
]);
const wss = new WebSocketServer({
  server,
  maxPayload: 64 * 1024,
  verifyClient: ({ origin, req }) => {
    let sameHost = false;
    if (origin && req && req.headers && req.headers.host) {
      try { sameHost = new URL(origin).host.toLowerCase() === String(req.headers.host).toLowerCase(); } catch {}
    }
    const ok = !origin || origin === "null" || /^(file|app):\/\//i.test(origin) || sameHost || APP_ORIGINS.has(origin) || isAllowedOrigin(origin);
    if (!ok) note("bad-origin", { origin, req });
    return ok;
  },
});

const ipCounts = new Map();

// The client's address. Respects CF-Connecting-IP (Cloudflare Tunnel) and X-Forwarded-For when arriving via local/private proxy.
const PRIVATE_PEER = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:)/i;
function clientIp(req) {
  const peer = String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
  const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (PRIVATE_PEER.test(peer) && (cfIp || fwd)) || peer;
}

wss.on("connection", (ws, req) => {
  // ws emits "error" for a frame over maxPayload or invalid UTF-8; with no listener Node treats it as uncaught and
  // the whole server exits (every session dropped). Registered first, before anything below can return early.
  ws.on("error", () => {});
  const ip = clientIp(req);
  ws.ip = ip;
  ws.ua = String(req.headers["user-agent"] || "").slice(0, 300);
  ws.sysId = /^\s*id\b/i.test(String(req.headers["accept-language"] || ""));   // system language Indonesian
  ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
  if (ipCounts.get(ip) > limits.connPerIp) {
    ipCounts.set(ip, ipCounts.get(ip) - 1);
    note("ip-limit", { req });
    try { ws.close(1013, "too many connections"); } catch {}
    return;
  }
  ws.isAlive = true;
  if (ext) ext.onConnection(ws, req);
  if (ext && ext.refuse && ext.refuse({ ip })) {
    note("blocked", { ip });
    refuseBlocked(ws);
  }
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (data) => {
    if (!rateOk(ws)) return;   // drop floods
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    // One bad message must never take the whole server (and every user's session) down.
    if (msg && typeof msg.type === "string") {
      try { handle(ws, msg); } catch (e) { console.error(`handle(${String(msg.type).slice(0, 32)}) failed: ${e && e.message}`); }
    }
  });

  ws.on("close", () => {
    const n = (ipCounts.get(ip) || 1) - 1;
    if (n <= 0) ipCounts.delete(ip); else ipCounts.set(ip, n);
    const id = ws.clientId;
    if (!id || online.get(id) !== ws) { fleetMgr.onClientClose(ws, false); return; }
    // Its own outgoing requests end now. Live PAIRINGS are kept for a short grace period: a Wi-Fi switch or
    // sleep drops only this socket while the peer-to-peer session goes on, and the client re-registers within
    // seconds — dropping the pairing made later renegotiation (codec change) and "disconnect" relays vanish.
    // A client that is really gone loses its P2P link too, so its peer ends the session on its own.
    if (pending.has(id)) { for (const target of pending.get(id)) sendTo(target, { type: "request-cancelled", fromId: id }); pending.delete(id); }
    if (peersOf(id).length) {
      clearTimeout(away.get(id));
      away.set(id, setTimeout(() => { away.delete(id); if (!online.has(id)) unpairAll(id); }, AWAY_GRACE_MS));
    }
    // Tell anyone who was still requesting id that it went offline.
    for (const [req, targets] of pending) {
      if (targets.has(id)) {
        removePending(req, id);
        sendTo(req, { type: "error", code: "host-offline", targetId: id, message: "Remote desktop offline" });
      }
    }
    online.delete(id);
    fleetMgr.onClientClose(ws);
    note("offline", { id, ws });
    console.log(`[-] ${id} (${online.size} online)`);
  });
});

// Keeps connections alive through proxies (Render/Cloudflare close idle sockets)
setInterval(() => {
  sweepReqBudgets();
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

// Last line of defence: a bug that slips past the guards above is logged instead of taking every session down.
process.on("uncaughtException", (e) => console.error("uncaught:", e && e.stack || e));

const HOST = process.env.HOST || "0.0.0.0";
server.listen(PORT, HOST, () => console.log(`TryDesk signaling server on ${HOST}:${PORT}` +
  (minClientVersion ? `, oldest app allowed ${minClientVersion}` : process.env.MIN_CLIENT_VERSION ? `, MIN_CLIENT_VERSION "${process.env.MIN_CLIENT_VERSION}" ignored (use x.y.z)` : "")));

// Graceful shutdown for PM2 / systemd
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`[server] Menerima sinyal ${sig}, menutup layanan dengan aman...`);
    try { wss.close(); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  });
}
