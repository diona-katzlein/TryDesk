// server/fleet-manager.js
// Modul Mandiri IT/SIRS RS Mutiara Sukma:
//   1. Pengaturan Terpusat: Cloudflare Realtime TURN, Custom TURN, & Cloudflare Tunnel Domain
//   2. Endpoint Mandiri /update/version.json & Portal Unduh Klien (.exe + trydesk-server.json)
//   3. Multi-Role RBAC Fleet Broker: SuperAdmin vs Teknisi (PIC Unit RS) + Audit Log Terpusat

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ENV_CF_KEY_ID = (process.env.CF_TURN_KEY_ID || "").trim();
const ENV_CF_API_TOKEN = (process.env.CF_TURN_API_TOKEN || "").trim();
const ENV_ADMIN_KEY = process.env.FLEET_ADMIN_KEY || "RSMS-IT-2026";
const FLEET_CAP = 5000;

function safeStr(v, max = 80) {
  return typeof v === "string" ? v.replace(/[\x00-\x1f]/g, "").trim().slice(0, max) : "";
}
function safeNum(v, min = 0, max = 100, decimals = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.min(max, Math.max(min, n));
  const f = 10 ** decimals;
  return Math.round(clamped * f) / f;
}
function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

// ─── Persistent Server Settings (TURN, Tunnel, SuperAdmin, Technicians) ───
const DATA_DIR = process.env.OWNERS_FILE ? path.dirname(process.env.OWNERS_FILE) : __dirname;
const SETTINGS_FILE = process.env.SERVER_SETTINGS_FILE || path.join(DATA_DIR, "server-settings.json");

function defaultSettings() {
  return {
    superAdmin: {
      username: "superadmin",
      name: "SuperAdmin IT/SIRS",
      passHash: sha256Hex(ENV_ADMIN_KEY),
    },
    technicians: [], // { id, username, name, passHash, units: ["IGD"] | ["*"], viewOnlyOnly: false, active: true, createdAt }
    turn: {
      mode: ENV_CF_KEY_ID && ENV_CF_API_TOKEN ? "cloudflare" : "none", // "none" | "cloudflare" | "custom"
      cfKeyId: ENV_CF_KEY_ID,
      cfApiToken: ENV_CF_API_TOKEN,
      customUrls: "",
      customUsername: "",
      customCredential: "",
    },
    tunnel: {
      publicDomain: "https://trydesk.sianas.id",
      allowTryCloudflare: true,
    },
    turnUsage: {
      monthKey: new Date().toISOString().slice(0, 7),
      usedBytes: 0,
      quotaGb: 1000,
      warnPct: 80,
      critPct: 95,
      lastAlertLevel: "ok",
    },
  };
}

let serverSettings = defaultSettings();
function loadSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return;
    const def = defaultSettings();
    serverSettings = {
      superAdmin: {
        username: safeStr(raw.superAdmin?.username, 32).toLowerCase() || def.superAdmin.username,
        name: safeStr(raw.superAdmin?.name, 48) || def.superAdmin.name,
        passHash: /^[0-9a-f]{64}$/i.test(raw.superAdmin?.passHash || "") ? raw.superAdmin.passHash.toLowerCase() : def.superAdmin.passHash,
      },
      technicians: Array.isArray(raw.technicians) ? raw.technicians.filter((t) => t && t.username && /^[0-9a-f]{64}$/i.test(t.passHash || "")) : [],
      turn: {
        mode: ["none", "cloudflare", "custom"].includes(raw.turn?.mode) ? raw.turn.mode : def.turn.mode,
        cfKeyId: safeStr(raw.turn?.cfKeyId, 120) || def.turn.cfKeyId,
        cfApiToken: safeStr(raw.turn?.cfApiToken, 200) || def.turn.cfApiToken,
        customUrls: safeStr(raw.turn?.customUrls, 400),
        customUsername: safeStr(raw.turn?.customUsername, 120),
        customCredential: safeStr(raw.turn?.customCredential, 200),
      },
      tunnel: {
        publicDomain: safeStr(raw.tunnel?.publicDomain, 160),
        allowTryCloudflare: raw.tunnel?.allowTryCloudflare !== false,
      },
      turnUsage: {
        monthKey: safeStr(raw.turnUsage?.monthKey, 16) || def.turnUsage.monthKey,
        usedBytes: Math.max(0, Number(raw.turnUsage?.usedBytes) || 0),
        quotaGb: Math.max(1, Number(raw.turnUsage?.quotaGb) || def.turnUsage.quotaGb),
        warnPct: Math.min(99, Math.max(10, Number(raw.turnUsage?.warnPct) || def.turnUsage.warnPct)),
        critPct: Math.min(100, Math.max(20, Number(raw.turnUsage?.critPct) || def.turnUsage.critPct)),
        lastAlertLevel: ["ok", "warn", "crit"].includes(raw.turnUsage?.lastAlertLevel) ? raw.turnUsage.lastAlertLevel : "ok",
      },
    };
  } catch (e) {
    console.error("[settings] Gagal memuat server-settings.json:", e.message);
  }
}
loadSettings();

function saveSettingsSync() {
  try {
    const tmp = `${SETTINGS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serverSettings, null, 2), "utf8");
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) {
    console.error("[settings] Gagal menyimpan server-settings.json:", e.message);
  }
}

function maskToken(tok) {
  if (!tok) return "";
  if (tok.length <= 8) return "••••••••";
  return `${tok.slice(0, 4)}••••••••${tok.slice(-4)}`;
}

const activeRelayPeers = new Map(); // clientId -> lastReportTs
function getTurnUsageSummary() {
  const curMonth = new Date().toISOString().slice(0, 7);
  if (!serverSettings.turnUsage) {
    serverSettings.turnUsage = { monthKey: curMonth, usedBytes: 0, quotaGb: 1000, warnPct: 80, critPct: 95, lastAlertLevel: "ok" };
  }
  if (serverSettings.turnUsage.monthKey !== curMonth) {
    serverSettings.turnUsage.monthKey = curMonth;
    serverSettings.turnUsage.usedBytes = 0;
    serverSettings.turnUsage.lastAlertLevel = "ok";
    saveSettingsSync();
  }
  const now = Date.now();
  for (const [k, ts] of activeRelayPeers.entries()) {
    if (now - ts > 15000) activeRelayPeers.delete(k);
  }
  const usedBytes = Math.max(0, Number(serverSettings.turnUsage.usedBytes) || 0);
  const usedGb = Math.round((usedBytes / (1024 ** 3)) * 100) / 100;
  const usedMb = Math.round((usedBytes / (1024 ** 2)) * 10) / 10;
  const quotaGb = Math.max(1, Number(serverSettings.turnUsage.quotaGb) || 1000);
  const warnPct = Number(serverSettings.turnUsage.warnPct) || 80;
  const critPct = Number(serverSettings.turnUsage.critPct) || 95;
  const pct = Math.min(100, Math.round(((usedBytes / (quotaGb * (1024 ** 3))) * 100) * 10) / 10);
  const level = pct >= critPct ? "crit" : pct >= warnPct ? "warn" : "ok";
  return {
    mode: serverSettings.turn.mode,
    monthKey: serverSettings.turnUsage.monthKey,
    usedBytes,
    usedMb,
    usedGb,
    quotaGb,
    pct,
    warnPct,
    critPct,
    level,
    activeRelayCount: activeRelayPeers.size,
  };
}

function getMaskedSettings() {
  return {
    superAdmin: {
      username: serverSettings.superAdmin.username,
      name: serverSettings.superAdmin.name,
    },
    technicians: serverSettings.technicians.map((t) => ({
      id: t.id,
      username: t.username,
      name: t.name,
      units: Array.isArray(t.units) ? t.units : [],
      viewOnlyOnly: !!t.viewOnlyOnly,
      active: t.active !== false,
      createdAt: t.createdAt || "",
    })),
    turn: {
      mode: serverSettings.turn.mode,
      cfKeyId: serverSettings.turn.cfKeyId,
      cfApiTokenSet: !!serverSettings.turn.cfApiToken,
      cfApiTokenMasked: maskToken(serverSettings.turn.cfApiToken),
      customUrls: serverSettings.turn.customUrls,
      customUsername: serverSettings.turn.customUsername,
      customCredentialSet: !!serverSettings.turn.customCredential,
    },
    tunnel: {
      publicDomain: serverSettings.tunnel.publicDomain,
      allowTryCloudflare: serverSettings.tunnel.allowTryCloudflare !== false,
    },
    turnUsage: getTurnUsageSummary(),
  };
}

// ─── 1. Cloudflare Realtime TURN + Custom TURN + Coturn Fallback ───
async function fetchCloudflareTurn(keyId, apiToken, ttl = 7200) {
  const t0 = Date.now();
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl }),
      signal: AbortSignal.timeout(3000),
    }
  );
  const latencyMs = Date.now() - t0;
  if (!res.ok) {
    const txt = (await res.text().catch(() => "")).slice(0, 160);
    throw new Error(`Cloudflare HTTP ${res.status}${txt ? ": " + txt : ""}`);
  }
  const data = await res.json();
  const list = Array.isArray(data.iceServers) ? data.iceServers : data && data.iceServers ? [data.iceServers] : [];
  return { list, latencyMs };
}

async function resolveTurnServers({ turnSecret, turnHost, turnPort, turnTtl }) {
  const t = serverSettings.turn;
  if (t.mode === "cloudflare" && t.cfKeyId && t.cfApiToken && typeof fetch === "function") {
    try {
      const { list } = await fetchCloudflareTurn(t.cfKeyId, t.cfApiToken, turnTtl || 7200);
      if (list.length) return list;
    } catch (e) {
      console.warn(`[cloudflare-turn] fallback ke P2P/lokal (${e && e.message})`);
    }
  } else if (t.mode === "custom" && t.customUrls) {
    const urls = t.customUrls.split(/[\s,;]+/).map((x) => x.trim()).filter((x) => /^turns?:/i.test(x));
    if (urls.length) {
      const entry = { urls };
      if (t.customUsername) entry.username = t.customUsername;
      if (t.customCredential) entry.credential = t.customCredential;
      return [entry];
    }
  }
  if (!turnSecret || !turnHost) return [];
  const username = `${Math.floor(Date.now() / 1000) + (turnTtl || 7200)}:${crypto.randomBytes(6).toString("hex")}`;
  const credential = crypto.createHmac("sha1", turnSecret).update(username).digest("base64");
  return [{
    urls: [`turn:${turnHost}:${turnPort}?transport=udp`, `turn:${turnHost}:${turnPort}?transport=tcp`],
    username,
    credential,
  }];
}

function isAllowedOrigin(origin) {
  if (!origin || origin === "null" || origin.startsWith("file://") || origin.startsWith("capacitor://")) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/.test(host)) return true;
  if (serverSettings.tunnel.allowTryCloudflare !== false && /\.trycloudflare\.com$/i.test(host)) return true;
  if (serverSettings.tunnel.publicDomain) {
    try {
      const pub = new URL(/^https?:\/\//i.test(serverSettings.tunnel.publicDomain) ? serverSettings.tunnel.publicDomain : `https://${serverSettings.tunnel.publicDomain}`);
      if (pub.host.toLowerCase() === u.host.toLowerCase()) return true;
    } catch {}
  }
  return false;
}

// ─── 2. Endpoint Mandiri /update/version.json ─────────────
function resolveVersionFile() {
  const candidates = [
    process.env.VERSION_FILE || "",
    "/data/version.json",
    path.join(__dirname, "version.json"),
    path.join(__dirname, "..", "deploy", "version.json"),
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch {}
  }
  return "";
}

function handleVersionHttp(req, res, url) {
  if (url.pathname !== "/update/version.json" && url.pathname !== "/version.json") return false;
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
  };
  if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders); res.end(); return true; }
  if (req.method !== "GET") { res.writeHead(405, { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" }); res.end("Method Not Allowed\n"); return true; }
  const vf = resolveVersionFile();
  if (!vf) { res.writeHead(404, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }); res.end('{"error":"version.json not configured"}\n'); return true; }
  try {
    const body = fs.readFileSync(vf, "utf8");
    res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
  } catch {
    res.writeHead(500, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
    res.end('{"error":"read error"}\n');
  }
  return true;
}

// ─── 2b. Web Fleet Console & Self-Hosted .exe / .apk Download Portal (dist-client) ───
const WEB_DIR = path.join(__dirname, "web-console");
const DIST_CLIENT_CANDIDATES = [
  process.env.DOWNLOADS_DIR || "",
  path.resolve(__dirname, "..", "dist-client"),
  path.resolve(__dirname, "dist-client"),
  path.resolve(__dirname, "..", "dist"),
].filter(Boolean);
function resolveDistClientDir() {
  for (const d of DIST_CLIENT_CANDIDATES) {
    try { if (fs.existsSync(d) && fs.statSync(d).isDirectory()) return d; } catch {}
  }
  return path.resolve(__dirname, "..", "dist-client");
}
const LOGO_SVG = (() => {
  const p1 = path.resolve(__dirname, "..", "assets", "logo-rsms.svg");
  const p2 = path.resolve(__dirname, "assets", "logo-rsms.svg");
  return fs.existsSync(p1) ? p1 : p2;
})();

function listExeDownloads() {
  try {
    const dir = resolveDistClientDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /\.(exe|apk)$/i.test(f) && !/uninstaller/i.test(f))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) return null;
        return {
          name,
          sizeBytes: st.size,
          sizeMB: (st.size / 1048576).toFixed(1),
          mtime: st.mtime.toISOString(),
          url: `/dist-client/${encodeURIComponent(name)}`,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; }
}

function buildServerOverrideJson(req) {
  let baseOrigin = "";
  if (serverSettings.tunnel.publicDomain) {
    const raw = serverSettings.tunnel.publicDomain.trim().replace(/\/+$/, "");
    baseOrigin = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  } else {
    const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
    const host = String(req.headers.host || "127.0.0.1:9100");
    baseOrigin = `${proto}://${host}`;
  }
  const wsOrigin = baseOrigin.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  const localVm = process.env.LOCAL_SIGNALING_URL || "ws://10.3.3.31:9100";
  return JSON.stringify({
    localSignalingServer: localVm,
    signalingServer: wsOrigin,
    localUpdateUrl: localVm.replace(/^ws/i, "http") + "/update/version.json",
    updateUrl: `${baseOrigin}/update/version.json`,
    localSubnets: ["10.0.0.0/8", "172.16.10.0/24", "172.16.0.0/12", "192.168.0.0/16"],
    smartReach: true,
  }, null, 2) + "\n";
}

function handleWebConsoleHttp(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const p = url.pathname;
  const sec = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  };

  const sendFile = (filePath, contentType) => {
    if (!fs.existsSync(filePath)) return false;
    try {
      const buf = fs.readFileSync(filePath);
      res.writeHead(200, { ...sec, "Content-Type": contentType, "Content-Length": buf.length });
      if (req.method === "HEAD") res.end(); else res.end(buf);
      return true;
    } catch { return false; }
  };

  if (p === "/" || p === "/admin" || p === "/admin/") return sendFile(path.join(WEB_DIR, "index.html"), "text/html; charset=utf-8");
  if (p === "/console.css") return sendFile(path.join(WEB_DIR, "console.css"), "text/css; charset=utf-8");
  if (p === "/console.js") return sendFile(path.join(WEB_DIR, "console.js"), "application/javascript; charset=utf-8");
  if (p === "/logo-rsms.svg") return sendFile(LOGO_SVG, "image/svg+xml");

  if (p === "/api/downloads") {
    const body = JSON.stringify({
      files: listExeDownloads(),
      serverConfigUrl: "/dist-client/trydesk-server.json",
      publicDomain: serverSettings.tunnel.publicDomain || "",
    });
    res.writeHead(200, { ...sec, "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
    return true;
  }

  if (p === "/dist-client/trydesk-server.json" || p === "/downloads/trydesk-server.json") {
    const body = Buffer.from(buildServerOverrideJson(req), "utf8");
    res.writeHead(200, {
      ...sec,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      "Content-Disposition": 'attachment; filename="trydesk-server.json"',
    });
    res.end(body);
    return true;
  }

  if (p === "/dist-client" || p === "/dist-client/" || p === "/downloads" || p === "/downloads/") {
    const files = listExeDownloads();
    const descOf = (n) => /\.apk$/i.test(n)
      ? "Aplikasi pengawas jarak jauh untuk ponsel Android"
      : n.includes("Setup")
        ? "Paket instalasi penuh untuk perangkat operasional Windows"
        : "Paket portabel langsung pakai untuk Windows";
    const rows = files.length
      ? files.map((f) => `<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;background:#181A1E;border:1px solid rgba(255,255,255,0.07);border-radius:10px;margin-bottom:10px"><div><b style="font-size:14px;color:#F4F3EE">${f.name}</b><div style="font-size:12.5px;color:#9A9CA2;margin-top:2px">${descOf(f.name)} · ${f.sizeMB} MB</div></div><a href="${f.url}" style="padding:9px 16px;background:#F4F3EE;color:#090A0B;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px">Unduh</a></div>`).join("")
      : `<p style="color:#9A9CA2;font-size:13px">Paket aplikasi klien belum tersedia.</p>`;
    const html = `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unduh Aplikasi Klien — RS Mutiara Sukma</title></head><body style="font-family:'Inter','Segoe UI',sans-serif;background:#090A0B;color:#F4F3EE;padding:48px 20px;max-width:680px;margin:0 auto"><div style="background:#111214;border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:28px;box-shadow:inset 0 1px 0 rgba(255,255,255,0.05),0 20px 40px -24px rgba(0,0,0,0.7)"><div style="display:flex;align-items:center;gap:12px;margin-bottom:20px"><img src="/logo-rsms.svg" style="width:40px;height:40px;background:#fff;border-radius:9px;padding:3px" alt="RS Mutiara Sukma"><div><h2 style="margin:0;font-size:18px;letter-spacing:-0.02em">TryDesk · RS Mutiara Sukma</h2><div style="color:#9A9CA2;font-size:13px">Unduhan Aplikasi Klien Windows &amp; Android (dist-client)</div></div></div>${rows}<p style="font-size:12.5px;margin-top:20px"><a href="/" style="color:#9A9CA2;text-decoration:none;font-weight:500">Kembali ke Konsol Manajemen</a></p></div></body></html>`;
    res.writeHead(200, { ...sec, "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return true;
  }

  if (p.startsWith("/dist-client/") || p.startsWith("/downloads/")) {
    const prefix = p.startsWith("/dist-client/") ? "/dist-client/" : "/downloads/";
    let reqName = "";
    try { reqName = path.basename(decodeURIComponent(p.slice(prefix.length))); } catch { return false; }
    if (!reqName || !/\.(exe|apk)$/i.test(reqName) || /uninstaller/i.test(reqName)) return false;
    const full = path.join(resolveDistClientDir(), reqName);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404, { ...sec, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Berkas tidak ditemukan\n");
      return true;
    }
    const st = fs.statSync(full);
    const mime = /\.apk$/i.test(reqName) ? "application/vnd.android.package-archive" : "application/octet-stream";
    res.writeHead(200, {
      ...sec,
      "Content-Type": mime,
      "Content-Length": st.size,
      "Content-Disposition": `attachment; filename="${reqName.replace(/"/g, "")}"`,
    });
    if (req.method === "HEAD") { res.end(); return true; }
    fs.createReadStream(full).pipe(res);
    return true;
  }

  return false;
}

// ─── 3. Multi-Role Fleet Management Broker (SuperAdmin vs Teknisi PIC) ───
function createFleetManager(ctx) {
  const { online, hosting, send, sendTo, addPending, isHostingBusy, unpairPeer, peersOf, removePair } = ctx;
  const fleetFile = process.env.FLEET_FILE || path.join(DATA_DIR, "fleet-data.json");
  const auditFile = process.env.AUDIT_FILE || process.env.FLEET_AUDIT_FILE || path.join(DATA_DIR, "fleet-audit.log");

  const fleet = new Map();
  const admins = new Set();
  const authFails = new Map();
  let saveTimer = null;

  if (fs.existsSync(fleetFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(fleetFile, "utf8"));
      for (const [id, rec] of Object.entries(raw || {})) {
        if (/^\d{3} \d{3} \d{3}$/.test(id) && rec && typeof rec === "object") fleet.set(id, rec);
      }
      // Deduplicate stale offline entries sharing identical hostname + osUser + lanIp (keep newest lastSeen)
      const byHostKey = new Map();
      for (const [id, rec] of fleet.entries()) {
        if (!rec.hostname || !rec.osUser) continue;
        const k = `${rec.hostname.toLowerCase()}|${rec.osUser.toLowerCase()}|${(rec.lanIps && rec.lanIps[0]) || ""}`;
        const prev = byHostKey.get(k);
        if (!prev) { byHostKey.set(k, { id, ts: rec.lastSeen || 0 }); continue; }
        if ((rec.lastSeen || 0) >= prev.ts) {
          fleet.delete(prev.id);
          byHostKey.set(k, { id, ts: rec.lastSeen || 0 });
        } else {
          fleet.delete(id);
        }
      }
      console.log(`[fleet] Memuat ${fleet.size} perangkat terdaftar RS Mutiara Sukma`);
    } catch (e) {
      console.error("[fleet] Gagal membaca berkas fleet:", e.message);
    }
  }

  function saveFleet() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const tmp = `${fleetFile}.tmp`;
      fs.writeFile(tmp, JSON.stringify(Object.fromEntries(fleet), null, 2), (err) => {
        if (err) return console.error("[fleet] Gagal menyimpan fleet:", err.message);
        fs.rename(tmp, fleetFile, () => {});
      });
    }, 800);
  }

  function canManageRecord(adminWs, rec) {
    if (!adminWs || !adminWs.isFleetAdmin || !rec) return false;
    if (adminWs.fleetRole === "superadmin") return true;
    const units = Array.isArray(adminWs.fleetUnits) ? adminWs.fleetUnits : [];
    if (units.includes("*")) return true;
    const devUnit = String(rec.adminUnit || rec.unit || "").trim().toLowerCase();
    if (!devUnit) return false;
    return units.some((u) => String(u).trim().toLowerCase() === devUnit);
  }

  function canSeeAudit(adminWs, entry) {
    if (!adminWs || !adminWs.isFleetAdmin) return false;
    if (adminWs.fleetRole === "superadmin") return true;
    return entry && (entry.actorUser === adminWs.fleetUsername || entry.adminId === adminWs.clientId);
  }

  function appendAudit(wsActor, action, targetId, detail = "") {
    const entry = {
      at: new Date().toISOString(),
      adminId: (wsActor && wsActor.clientId) || "-",
      actorUser: (wsActor && wsActor.fleetUsername) || "-",
      role: (wsActor && wsActor.fleetRole) || "-",
      adminName: safeStr((wsActor && wsActor.adminName) || "Petugas IT", 48),
      ip: (wsActor && wsActor.ip) || "-",
      action,
      targetId: targetId || "-",
      detail: safeStr(detail, 180),
    };
    try {
      if (fs.existsSync(auditFile) && fs.statSync(auditFile).size > 2 * 1024 * 1024) {
        const tail = fs.readFileSync(auditFile, "utf8").split("\n").slice(-600).join("\n");
        fs.writeFileSync(auditFile, tail + "\n", "utf8");
      }
      fs.appendFileSync(auditFile, JSON.stringify(entry) + "\n", "utf8");
    } catch {}
    for (const a of admins) {
      if (canSeeAudit(a, entry)) send(a, { type: "fleet-audit-entry", entry });
    }
  }

  function recentAuditFor(adminWs, limit = 80) {
    try {
      if (!fs.existsSync(auditFile)) return [];
      const all = fs.readFileSync(auditFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e && canSeeAudit(adminWs, e));
      return all.slice(-limit).reverse();
    } catch { return []; }
  }

  function serializeItem(id) {
    const rec = fleet.get(id);
    if (!rec) return null;
    const isOnline = online.has(id);
    const controlledBy = isOnline ? (hosting.get(id) || "") : "";
    return {
      id,
      online: isOnline,
      busy: !!controlledBy,
      controlledBy,
      unit: rec.adminUnit || rec.unit || "",
      label: rec.adminLabel || rec.alias || rec.hostname || id,
      hostname: rec.hostname || "",
      alias: rec.alias || "",
      osUser: rec.osUser || "",
      os: rec.os || "",
      platform: rec.platform || "windows",
      ver: rec.ver || "",
      serviceHost: !!rec.serviceHost,
      elevated: !!rec.elevated,
      allowFleet: rec.allowFleet !== false,
      lanIps: Array.isArray(rec.lanIps) ? rec.lanIps : [],
      ip: rec.ip || "",
      lockMode: isOnline ? (rec.lockMode || "active") : "offline",
      idleSec: isOnline ? (rec.idleSec || 0) : 0,
      cpuPct: isOnline ? rec.cpuPct : null,
      ramPct: isOnline ? rec.ramPct : null,
      ramUsedGb: rec.ramUsedGb ?? null,
      ramTotalGb: rec.ramTotalGb ?? null,
      diskFreeGb: rec.diskFreeGb ?? null,
      diskTotalGb: rec.diskTotalGb ?? null,
      diskPct: rec.diskPct ?? null,
      uptimeSec: isOnline ? (rec.uptimeSec || 0) : 0,
      spooler: isOnline ? (rec.spooler || "") : "",
      lastSeen: rec.lastSeen || 0,
    };
  }

  function getSnapshotFor(adminWs) {
    const items = [];
    for (const [id, rec] of fleet.entries()) {
      if (!canManageRecord(adminWs, rec)) continue;
      const it = serializeItem(id);
      if (it) items.push(it);
    }
    items.sort((a, b) => (Number(b.online) - Number(a.online)) || (a.unit || "zzz").localeCompare(b.unit || "zzz") || (a.label || "").localeCompare(b.label || ""));
    return items;
  }

  function broadcastItem(id) {
    if (!admins.size) return;
    const rec = fleet.get(id);
    const item = rec ? serializeItem(id) : null;
    for (const a of admins) {
      if (rec && item && canManageRecord(a, rec)) send(a, { type: "fleet-update", item });
      else send(a, { type: "fleet-removed", id });
    }
  }

  function pushSettingsToSuperAdmins() {
    const masked = getMaskedSettings();
    for (const a of admins) {
      if (a.fleetRole === "superadmin") send(a, { type: "fleet-settings", settings: masked });
    }
  }

  function authThrottleOk(ip) {
    const now = Date.now();
    const list = (authFails.get(ip) || []).filter((t) => now - t < 5 * 60 * 1000);
    authFails.set(ip, list);
    return list.length < 8;
  }
  function recordAuthFail(ip) {
    const now = Date.now();
    const list = (authFails.get(ip) || []).filter((t) => now - t < 5 * 60 * 1000);
    list.push(now);
    authFails.set(ip, list);
  }

  function capFleet() {
    if (fleet.size <= FLEET_CAP) return;
    for (const id of fleet.keys()) {
      if (fleet.size <= FLEET_CAP) break;
      if (!online.has(id)) fleet.delete(id);
    }
  }

  function onHeartbeat(ws, raw) {
    const id = ws.clientId;
    if (!id || !raw || typeof raw !== "object") return;
    if (raw.viewerCompanion === true) {
      if (fleet.has(id)) {
        fleet.delete(id);
        saveFleet();
        for (const a of admins) send(a, { type: "fleet-removed", id });
      }
      const hid = typeof raw.hostId === "string" ? raw.hostId.trim() : "";
      const hws = hid && online.get(hid);
      if (hid && hws && hws.ip === ws.ip && fleet.has(hid)) {
        const rec = fleet.get(hid);
        let changed = false;
        const u = safeStr(raw.unit, 48);
        const l = safeStr(raw.label || raw.alias, 48);
        if (u && u !== rec.unit) { rec.unit = u; changed = true; }
        if (l && l !== rec.alias) { rec.alias = l; changed = true; }
        if (changed) { fleet.set(hid, rec); saveFleet(); broadcastItem(hid); }
      }
      return;
    }

    const prev = fleet.get(id) || {};
    const hostname = safeStr(raw.hostname, 64) || prev.hostname || "";
    const osUser = safeStr(raw.osUser, 48) || prev.osUser || "";
    const lanIps = Array.isArray(raw.lanIps)
      ? raw.lanIps.filter((x) => typeof x === "string" && x.length <= 45).slice(0, 6)
      : prev.lanIps || [];

    // Remove stale offline duplicate if the exact same physical machine re-registered with a new ID
    if (hostname && osUser) {
      for (const [otherId, oRec] of fleet.entries()) {
        if (otherId === id || online.has(otherId)) continue;
        if ((oRec.hostname || "").toLowerCase() === hostname.toLowerCase()
            && (oRec.osUser || "").toLowerCase() === osUser.toLowerCase()
            && ((oRec.lanIps && oRec.lanIps[0]) || "") === (lanIps[0] || "")) {
          fleet.delete(otherId);
          for (const a of admins) send(a, { type: "fleet-removed", id: otherId });
        }
      }
    }

    const lockMode = ["locked", "idle", "active"].includes(raw.lockMode) ? raw.lockMode : "active";
    const spooler = ["RUNNING", "STOPPED", "N/A"].includes(raw.spooler) ? raw.spooler : "";

    const next = {
      ...prev,
      hostname,
      unit: safeStr(raw.unit, 48) || prev.unit || "",
      alias: safeStr(raw.alias || raw.label, 48) || prev.alias || "",
      osUser,
      os: safeStr(raw.os, 64) || prev.os || "",
      platform: safeStr(raw.platform, 32) || prev.platform || "windows",
      ver: safeStr(raw.ver, 16) || ws.ver || prev.ver || "",
      serviceHost: !!raw.serviceHost,
      elevated: !!raw.elevated,
      allowFleet: raw.allowFleet !== false,
      lanIps,
      ip: ws.ip || prev.ip || "",
      lockMode,
      idleSec: Math.max(0, Math.min(86400 * 30, Math.round(Number(raw.idleSec) || 0))),
      cpuPct: safeNum(raw.cpuPct, 0, 100, 0),
      ramPct: safeNum(raw.ramPct, 0, 100, 0),
      ramUsedGb: safeNum(raw.ramUsedGb, 0, 2048, 1),
      ramTotalGb: safeNum(raw.ramTotalGb, 0, 2048, 1),
      diskFreeGb: safeNum(raw.diskFreeGb, 0, 65536, 1),
      diskTotalGb: safeNum(raw.diskTotalGb, 0, 65536, 1),
      diskPct: safeNum(raw.diskPct, 0, 100, 0),
      uptimeSec: Math.max(0, Math.min(86400 * 3650, Math.round(Number(raw.uptimeSec) || 0))),
      spooler,
      lastSeen: Date.now(),
    };
    fleet.set(id, next);
    capFleet();
    saveFleet();
    broadcastItem(id);
  }

  function verifyHmacWithPassHash(passHashHex, nonce, gotBuf) {
    const keyBuf = Buffer.from(passHashHex, "hex");
    const expected = crypto.createHmac("sha256", keyBuf).update(`rsms-fleet|${nonce}`).digest();
    return gotBuf.length === expected.length && crypto.timingSafeEqual(gotBuf, expected);
  }

  async function handleMessage(ws, msg) {
    const me = ws.clientId;
    if (!me) return false;

    switch (msg.type) {
      case "fleet-heartbeat":
        onHeartbeat(ws, msg.info && typeof msg.info === "object" ? msg.info : msg);
        return true;

      case "fleet-auth-init": {
        if (!authThrottleOk(ws.ip || "?")) {
          send(ws, { type: "fleet-auth-result", ok: false, reason: "ratelimit", error: "Terlalu banyak percobaan login. Tunggu 5 menit." });
          return true;
        }
        const nonce = crypto.randomBytes(32).toString("hex");
        ws._fleetNonce = nonce;
        ws._fleetNonceExp = Date.now() + 30000;
        ws._fleetReqUser = safeStr(msg.username, 32).toLowerCase();
        send(ws, { type: "fleet-auth-challenge", nonce });
        return true;
      }

      case "fleet-auth-verify": {
        if (!authThrottleOk(ws.ip || "?")) {
          send(ws, { type: "fleet-auth-result", ok: false, reason: "ratelimit", error: "Terlalu banyak percobaan login. Tunggu 5 menit." });
          return true;
        }
        const nonce = ws._fleetNonce;
        const exp = ws._fleetNonceExp || 0;
        const reqUser = ws._fleetReqUser || safeStr(msg.username, 32).toLowerCase();
        ws._fleetNonce = null;
        ws._fleetNonceExp = 0;
        const macHex = typeof msg.mac === "string" ? msg.mac : (typeof msg.hmac === "string" ? msg.hmac : "");
        if (!nonce || Date.now() > exp || !/^[0-9a-f]{64}$/i.test(macHex)) {
          recordAuthFail(ws.ip || "?");
          send(ws, { type: "fleet-auth-result", ok: false, error: "Sesi verifikasi kedaluwarsa, silakan coba lagi." });
          return true;
        }
        const got = Buffer.from(macHex, "hex");
        let matched = null;

        // 1. Check SuperAdmin (if username is empty, "superadmin", or matches superAdmin.username)
        const sa = serverSettings.superAdmin;
        if (!reqUser || reqUser === "superadmin" || reqUser === sa.username.toLowerCase()) {
          if (verifyHmacWithPassHash(sa.passHash, nonce, got)) {
            matched = {
              role: "superadmin",
              username: sa.username,
              name: safeStr(msg.adminName, 48) || sa.name,
              units: ["*"],
              viewOnlyOnly: false,
            };
          }
        }

        // 2. Check Technicians (PIC)
        if (!matched) {
          for (const tech of serverSettings.technicians) {
            if (tech.active === false) continue;
            if (reqUser && tech.username.toLowerCase() !== reqUser) continue;
            if (verifyHmacWithPassHash(tech.passHash, nonce, got)) {
              matched = {
                role: "teknisi",
                username: tech.username,
                name: tech.name || tech.username,
                units: Array.isArray(tech.units) && tech.units.length ? tech.units : [],
                viewOnlyOnly: !!tech.viewOnlyOnly,
              };
              break;
            }
          }
        }

        if (!matched) {
          recordAuthFail(ws.ip || "?");
          appendAudit({ clientId: me, fleetUsername: reqUser || "?", fleetRole: "guest", adminName: reqUser || "Guest", ip: ws.ip }, "auth-failed", "-", "Username atau kunci salah");
          send(ws, { type: "fleet-auth-result", ok: false, error: "Username atau Kunci/PIN tidak sesuai." });
          return true;
        }

        ws.isFleetAdmin = true;
        ws.fleetRole = matched.role;
        ws.fleetUsername = matched.username;
        ws.fleetUnits = matched.units;
        ws.fleetViewOnlyOnly = matched.viewOnlyOnly;
        ws.adminName = matched.name;
        admins.add(ws);

        appendAudit(ws, "login", "-", `Masuk sebagai ${matched.role === "superadmin" ? "SuperAdmin" : "Teknisi (PIC)"}`);
        const snapItems = getSnapshotFor(ws);
        const snapAudit = recentAuditFor(ws, 80);
        const profile = {
          username: matched.username,
          name: matched.name,
          role: matched.role,
          units: matched.units,
          viewOnlyOnly: matched.viewOnlyOnly,
        };
        send(ws, {
          type: "fleet-auth-result",
          ok: true,
          role: matched.role,
          profile,
          items: snapItems,
          audit: snapAudit,
          turnUsage: getTurnUsageSummary(),
          ...(matched.role === "superadmin" ? { settings: getMaskedSettings() } : {}),
        });
        send(ws, { type: "fleet-snapshot", items: snapItems, audit: snapAudit, turnUsage: getTurnUsageSummary() });
        return true;
      }

      case "turn-usage": {
        const delta = Math.max(0, Math.min(200 * 1024 * 1024, Number(msg.bytes) || 0));
        if (delta > 0) {
          activeRelayPeers.set(me, Date.now());
          const summaryBefore = getTurnUsageSummary();
          serverSettings.turnUsage.usedBytes = (Number(serverSettings.turnUsage.usedBytes) || 0) + delta;
          const summaryAfter = getTurnUsageSummary();
          if (summaryAfter.level !== "ok" && summaryAfter.level !== serverSettings.turnUsage.lastAlertLevel) {
            serverSettings.turnUsage.lastAlertLevel = summaryAfter.level;
            saveSettingsSync();
            const alertMsg = `Peringatan Bandwidth Cloudflare TURN (${summaryAfter.level.toUpperCase()}): Pemakaian mencapai ${summaryAfter.usedGb} GB dari kuota ${summaryAfter.quotaGb} GB (${summaryAfter.pct}%)`;
            appendAudit({ clientId: me, fleetUsername: "system", fleetRole: "system", adminName: "TurnMonitor", ip: ws.ip }, "turn-bandwidth-alert", "-", alertMsg);
            for (const a of admins) send(a, { type: "turn-bandwidth-alert", usage: summaryAfter, message: alertMsg });
          } else if (Math.floor(summaryAfter.usedMb) !== Math.floor(summaryBefore.usedMb)) {
            saveSettingsSync();
          }
          for (const a of admins) send(a, { type: "turn-bandwidth-status", usage: summaryAfter });
        }
        return true;
      }

      case "fleet-logout":
        ws.isFleetAdmin = false;
        ws.fleetRole = "";
        admins.delete(ws);
        send(ws, { type: "fleet-auth-result", ok: false, loggedOut: true });
        return true;

      case "fleet-refresh":
        if (!ws.isFleetAdmin) return true;
        send(ws, {
          type: "fleet-snapshot",
          items: getSnapshotFor(ws),
          audit: recentAuditFor(ws, 80),
          ...(ws.fleetRole === "superadmin" ? { settings: getMaskedSettings() } : {}),
        });
        return true;

      case "fleet-cmd-ack": {
        const rec = fleet.get(me);
        const label = (rec && (rec.adminLabel || rec.alias || rec.hostname)) || me;
        const detail = safeStr(msg.detail || msg.message, 160);
        for (const a of admins) {
          if (rec && canManageRecord(a, rec)) {
            send(a, { type: "fleet-cmd-result", fromId: me, label, cmd: safeStr(msg.cmd, 32), ok: !!msg.ok, detail });
          }
        }
        return true;
      }

      case "fleet-action": {
        if (!ws.isFleetAdmin) {
          send(ws, { type: "fleet-action-ack", ok: false, reason: "not-admin", error: "Sesi belum terautentikasi." });
          return true;
        }
        const act = safeStr(msg.action, 32);
        const target = safeStr(msg.targetId, 16);
        const isSuper = ws.fleetRole === "superadmin";
        const actorLabel = `${ws.adminName} (${isSuper ? "SuperAdmin" : "Teknisi PIC"})`;

        // ── SuperAdmin Exclusive Management Actions ──
        if (act === "tech-save") {
          if (!isSuper) { send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Hanya SuperAdmin yang dapat mengelola akun Teknisi (PIC)." }); return true; }
          const username = safeStr(msg.username, 32).toLowerCase().replace(/[^a-z0-9._-]/g, "");
          const name = safeStr(msg.name, 48);
          const rawPass = typeof msg.password === "string" ? msg.password.trim() : "";
          const units = Array.isArray(msg.units) ? msg.units.map((u) => safeStr(u, 48)).filter(Boolean) : [];
          if (!username || username === "superadmin" || username === serverSettings.superAdmin.username) {
            send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Username Teknisi tidak valid atau bentrok dengan SuperAdmin." });
            return true;
          }
          const idx = serverSettings.technicians.findIndex((t) => t.id === msg.id || t.username === username);
          if (idx < 0 && rawPass.length < 6) {
            send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Password/PIN Teknisi baru minimal 6 karakter." });
            return true;
          }
          if (idx >= 0) {
            const cur = serverSettings.technicians[idx];
            cur.username = username;
            cur.name = name || username;
            cur.units = units.length ? units : ["*"];
            cur.viewOnlyOnly = !!msg.viewOnlyOnly;
            cur.active = msg.active !== false;
            if (rawPass.length >= 6) cur.passHash = sha256Hex(rawPass);
          } else {
            serverSettings.technicians.push({
              id: crypto.randomBytes(6).toString("hex"),
              username,
              name: name || username,
              passHash: sha256Hex(rawPass),
              units: units.length ? units : ["*"],
              viewOnlyOnly: !!msg.viewOnlyOnly,
              active: msg.active !== false,
              createdAt: new Date().toISOString(),
            });
          }
          saveSettingsSync();
          appendAudit(ws, "tech-save", username, `Simpan akun Teknisi PIC (${(units.length ? units : ["*"]).join(", ")})`);
          pushSettingsToSuperAdmins();
          send(ws, { type: "fleet-action-ack", action: act, ok: true });
          return true;
        }

        if (act === "tech-delete") {
          if (!isSuper) { send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Khusus SuperAdmin." }); return true; }
          const tid = safeStr(msg.id, 32);
          const found = serverSettings.technicians.find((t) => t.id === tid);
          serverSettings.technicians = serverSettings.technicians.filter((t) => t.id !== tid);
          saveSettingsSync();
          // Drop active sessions of deleted technician
          for (const a of [...admins]) {
            if (found && a.fleetRole === "teknisi" && a.fleetUsername === found.username) {
              a.isFleetAdmin = false;
              admins.delete(a);
              send(a, { type: "fleet-auth-result", ok: false, loggedOut: true });
            }
          }
          appendAudit(ws, "tech-delete", (found && found.username) || tid, "Hapus akun Teknisi PIC");
          pushSettingsToSuperAdmins();
          send(ws, { type: "fleet-action-ack", action: act, ok: true });
          return true;
        }

        if (act === "settings-save") {
          if (!isSuper) { send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Khusus SuperAdmin." }); return true; }
          if (msg.turn && typeof msg.turn === "object") {
            if (["none", "cloudflare", "custom"].includes(msg.turn.mode)) serverSettings.turn.mode = msg.turn.mode;
            if (typeof msg.turn.cfKeyId === "string") serverSettings.turn.cfKeyId = safeStr(msg.turn.cfKeyId, 120);
            if (typeof msg.turn.cfApiToken === "string" && msg.turn.cfApiToken.trim()) serverSettings.turn.cfApiToken = safeStr(msg.turn.cfApiToken, 200);
            if (typeof msg.turn.customUrls === "string") serverSettings.turn.customUrls = safeStr(msg.turn.customUrls, 400);
            if (typeof msg.turn.customUsername === "string") serverSettings.turn.customUsername = safeStr(msg.turn.customUsername, 120);
            if (typeof msg.turn.customCredential === "string" && msg.turn.customCredential.trim()) serverSettings.turn.customCredential = safeStr(msg.turn.customCredential, 200);
          }
          if (msg.tunnel && typeof msg.tunnel === "object") {
            if (typeof msg.tunnel.publicDomain === "string") serverSettings.tunnel.publicDomain = safeStr(msg.tunnel.publicDomain, 160);
            if (typeof msg.tunnel.allowTryCloudflare === "boolean") serverSettings.tunnel.allowTryCloudflare = msg.tunnel.allowTryCloudflare;
          }
          if (msg.superAdmin && typeof msg.superAdmin === "object") {
            if (msg.superAdmin.username) serverSettings.superAdmin.username = safeStr(msg.superAdmin.username, 32).toLowerCase();
            if (msg.superAdmin.name) serverSettings.superAdmin.name = safeStr(msg.superAdmin.name, 48);
            if (typeof msg.superAdmin.newPassword === "string" && msg.superAdmin.newPassword.trim().length >= 8) {
              serverSettings.superAdmin.passHash = sha256Hex(msg.superAdmin.newPassword.trim());
            }
          }
          saveSettingsSync();
          appendAudit(ws, "settings-save", "-", `TURN=${serverSettings.turn.mode}, Tunnel=${serverSettings.tunnel.publicDomain || "lokal"}`);
          pushSettingsToSuperAdmins();
          send(ws, { type: "fleet-action-ack", action: act, ok: true });
          return true;
        }

        if (act === "turn-test") {
          if (!isSuper) return true;
          const mode = (msg.turn && msg.turn.mode) || serverSettings.turn.mode;
          const keyId = safeStr((msg.turn && msg.turn.cfKeyId) ?? serverSettings.turn.cfKeyId, 120);
          const apiTok = safeStr((msg.turn && msg.turn.cfApiToken) || serverSettings.turn.cfApiToken, 200);
          if (mode === "cloudflare") {
            if (!keyId || !apiTok) {
              send(ws, { type: "fleet-turn-test-result", ok: false, error: "Isi Cloudflare TURN Key ID dan API Token terlebih dahulu." });
              return true;
            }
            try {
              const { list, latencyMs } = await fetchCloudflareTurn(keyId, apiTok, 600);
              send(ws, { type: "fleet-turn-test-result", ok: true, latencyMs, iceServers: list, detail: `Cloudflare TURN merespons dalam ${latencyMs} ms (${list.length} server ICE diterima).` });
            } catch (e) {
              send(ws, { type: "fleet-turn-test-result", ok: false, error: `Gagal menghubungi Cloudflare TURN: ${e.message}` });
            }
            return true;
          }
          if (mode === "custom") {
            const customUrls = safeStr((msg.turn && msg.turn.customUrls) ?? serverSettings.turn.customUrls, 400);
            const urls = customUrls.split(/[\s,;]+/).filter((x) => /^turns?:/i.test(x));
            send(ws, urls.length
              ? { type: "fleet-turn-test-result", ok: true, latencyMs: 0, iceServers: [{ urls }], detail: `Konfigurasi Custom TURN valid (${urls.length} URL).` }
              : { type: "fleet-turn-test-result", ok: false, error: "Masukkan minimal satu URL turn: atau turns: yang valid." });
            return true;
          }
          send(ws, { type: "fleet-turn-test-result", ok: true, latencyMs: 0, iceServers: [], detail: "Mode Tanpa TURN (Hanya STUN + P2P LAN lokal)." });
          return true;
        }

        if (act === "clean-offline") {
          if (!isSuper) { send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Hanya SuperAdmin yang dapat membersihkan data PC offline." }); return true; }
          let removed = 0;
          for (const id of [...fleet.keys()]) {
            if (!online.has(id)) {
              fleet.delete(id);
              removed++;
              for (const a of admins) send(a, { type: "fleet-removed", id });
            }
          }
          if (removed) saveFleet();
          appendAudit(ws, "clean-offline", "*", `Membersihkan ${removed} entri PC offline`);
          send(ws, { type: "fleet-action-ack", action: act, ok: true, count: removed });
          return true;
        }

        // ── Device-Scoped Actions (Checked against Role & Assigned Units) ──
        if (act === "connect") {
          const rec = fleet.get(target);
          if (!rec || !canManageRecord(ws, rec)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Anda tidak memiliki hak akses pada unit/perangkat ini." });
            return true;
          }
          if (!/^\d{3} \d{3} \d{3}$/.test(target) || target === me || !online.has(target)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PC tujuan sedang offline atau tidak valid." });
            return true;
          }
          unpairPeer(me, target);
          for (const peer of peersOf(target)) { if (!online.has(peer)) removePair(target, peer); }
          if (isHostingBusy(target)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PC tujuan sedang dalam sesi remote lain." });
            return true;
          }
          addPending(me, target);
          const viewOnly = !!msg.viewOnly || !!ws.fleetViewOnlyOnly;
          appendAudit(ws, viewOnly ? "one-click-view" : "one-click-connect", target, rec.adminLabel || rec.alias || rec.hostname || "");
          // Push fresh TURN credentials to BOTH viewer and target host BEFORE WebRTC negotiation (prevents 2h TTL expiry on 24/7 PCs)
          try {
            const freshIce = await resolveTurnServers({ turnSecret: "", turnHost: "", turnPort: 3478, turnTtl: 7200 });
            if (freshIce && freshIce.length) {
              send(ws, { type: "fleet-ice-refresh", iceServers: freshIce });
              sendTo(target, { type: "fleet-ice-refresh", iceServers: freshIce });
            }
          } catch {}
          sendTo(target, {
            type: "incoming-connection",
            fromId: me,
            fromName: actorLabel,
            fleetAuthorized: true,
            viewOnly,
          });
          send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true, viewOnly });
          return true;
        }

        if (act === "lock" || act === "restart-spooler") {
          const rec = fleet.get(target);
          if (!rec || !canManageRecord(ws, rec)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Di luar cakupan Unit PIC Anda." });
            return true;
          }
          if (ws.fleetViewOnlyOnly) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Akun Teknisi Anda dibatasi mode Lihat Saja." });
            return true;
          }
          if (!online.has(target)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PC tujuan sedang offline." });
            return true;
          }
          appendAudit(ws, act, target, rec.adminLabel || rec.alias || rec.hostname || "");
          sendTo(target, { type: "fleet-cmd", cmd: act, fromId: me, fromName: actorLabel });
          send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true });
          return true;
        }

        if (act === "unlock-device") {
          const rec = fleet.get(target);
          if (!rec || !canManageRecord(ws, rec)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Di luar cakupan Unit PIC Anda." });
            return true;
          }
          if (ws.fleetViewOnlyOnly) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Akun Teknisi Anda dibatasi mode Lihat Saja." });
            return true;
          }
          if (!online.has(target)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PC tujuan sedang offline." });
            return true;
          }
          const secret = safeStr(msg.secret, 128);
          if (!secret) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PIN atau Password Windows wajib diisi." });
            return true;
          }
          appendAudit(ws, "unlock-device", target, `Buka kunci layar Windows (${rec.adminLabel || rec.alias || rec.hostname || target})`);
          sendTo(target, { type: "fleet-cmd", cmd: "unlock-pc", secret, fromId: me, fromName: actorLabel });
          send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true });
          return true;
        }

        if (act === "turn-usage-config") {
          if (!isSuper) {
            send(ws, { type: "fleet-action-ack", action: act, ok: false, error: "Hanya SuperAdmin yang dapat mengatur kuota alert TURN." });
            return true;
          }
          if (!serverSettings.turnUsage) getTurnUsageSummary();
          if (msg.quotaGb != null) serverSettings.turnUsage.quotaGb = Math.max(1, Math.min(100000, Number(msg.quotaGb) || 1000));
          if (msg.warnPct != null) serverSettings.turnUsage.warnPct = Math.max(10, Math.min(99, Number(msg.warnPct) || 80));
          if (msg.critPct != null) serverSettings.turnUsage.critPct = Math.max(20, Math.min(100, Number(msg.critPct) || 95));
          if (msg.resetUsage === true) {
            serverSettings.turnUsage.usedBytes = 0;
            serverSettings.turnUsage.lastAlertLevel = "ok";
          }
          saveSettingsSync();
          const usage = getTurnUsageSummary();
          appendAudit(ws, "turn-usage-config", "-", `Kuota TURN: ${usage.quotaGb} GB (Warn ${usage.warnPct}%, Crit ${usage.critPct}%)`);
          for (const a of admins) send(a, { type: "turn-bandwidth-status", usage });
          send(ws, { type: "fleet-action-ack", action: act, ok: true, usage });
          return true;
        }

        if (act === "notify") {
          const text = safeStr(msg.text, 300);
          if (!text) {
            send(ws, { type: "fleet-action-ack", action: act, ok: false, reason: "invalid-text", error: "Pesan tidak boleh kosong." });
            return true;
          }
          if (target === "*") {
            if (!isSuper) {
              send(ws, { type: "fleet-action-ack", action: act, targetId: "*", ok: false, error: "Broadcast pengumuman se-RS hanya diizinkan untuk SuperAdmin." });
              return true;
            }
            let sentCount = 0;
            for (const [id, sock] of online.entries()) {
              if (id === me || !fleet.has(id)) continue;
              send(sock, { type: "fleet-cmd", cmd: "notify", fromId: me, fromName: actorLabel, text });
              sentCount++;
            }
            appendAudit(ws, "broadcast", "*", `${sentCount} PC: ${text}`);
            send(ws, { type: "fleet-action-ack", action: act, targetId: "*", ok: true, count: sentCount, delivered: sentCount });
          } else {
            const rec = fleet.get(target);
            if (!rec || !canManageRecord(ws, rec)) {
              send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Di luar cakupan Unit PIC Anda." });
              return true;
            }
            if (!online.has(target)) {
              send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "PC tujuan sedang offline." });
              return true;
            }
            appendAudit(ws, "notify", target, text);
            sendTo(target, { type: "fleet-cmd", cmd: "notify", fromId: me, fromName: actorLabel, text });
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true });
          }
          return true;
        }

        if (act === "set-meta") {
          const rec = fleet.get(target);
          if (!rec || !canManageRecord(ws, rec)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Di luar cakupan Unit PIC Anda." });
            return true;
          }
          const nextUnit = safeStr(msg.unit, 48);
          if (!isSuper && !ws.fleetUnits.includes("*") && nextUnit) {
            const allowedUnit = ws.fleetUnits.some((u) => u.toLowerCase() === nextUnit.toLowerCase());
            if (!allowedUnit) {
              send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Teknisi hanya dapat menempatkan PC ke Unit PIC miliknya." });
              return true;
            }
          }
          rec.adminUnit = nextUnit;
          rec.adminLabel = safeStr(msg.label, 48);
          fleet.set(target, rec);
          saveFleet();
          if (online.has(target)) {
            sendTo(target, { type: "fleet-cmd", cmd: "set-meta", unit: rec.adminUnit, label: rec.adminLabel });
          }
          appendAudit(ws, "set-meta", target, `${rec.adminUnit || "-"} / ${rec.adminLabel || "-"}`);
          broadcastItem(target);
          send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true });
          return true;
        }

        if (act === "delete-device") {
          if (!isSuper) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Hanya SuperAdmin yang dapat menghapus perangkat dari sistem." });
            return true;
          }
          if (online.has(target)) {
            send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: false, error: "Hanya perangkat offline yang dapat dihapus." });
            return true;
          }
          fleet.delete(target);
          saveFleet();
          appendAudit(ws, "delete-device", target, "Hapus perangkat offline");
          for (const a of admins) send(a, { type: "fleet-removed", id: target });
          send(ws, { type: "fleet-action-ack", action: act, targetId: target, ok: true });
          return true;
        }

        return true;
      }
    }
    return false;
  }

  function onClientOnline(id, ws) {
    const rec = fleet.get(id);
    if (rec) {
      rec.lastSeen = Date.now();
      rec.ip = ws.ip || rec.ip || "";
      if (ws.ver) rec.ver = ws.ver;
      fleet.set(id, rec);
      broadcastItem(id);
    }
  }

  function onClientClose(ws, isCurrentOwner = true) {
    admins.delete(ws);
    if (!isCurrentOwner) return;
    const id = ws.clientId;
    if (id && fleet.has(id)) {
      const rec = fleet.get(id);
      rec.lastSeen = Date.now();
      fleet.set(id, rec);
      saveFleet();
      broadcastItem(id);
    }
  }

  function onSessionStateChanged(hostId) {
    if (hostId && fleet.has(hostId)) broadcastItem(hostId);
  }

  function getDeviceLanIps(id) {
    const rec = fleet.get(id);
    return rec && Array.isArray(rec.lanIps) ? rec.lanIps : [];
  }

  return {
    handleMessage,
    onClientOnline,
    onClientClose,
    onSessionStateChanged,
    getDeviceLanIps,
  };
}

module.exports = {
  resolveTurnServers,
  isAllowedOrigin,
  handleVersionHttp,
  handleWebConsoleHttp,
  createFleetManager,
};
