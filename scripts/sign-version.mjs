// Mandiri penuh di bawah kendali IT/SIRS RS Mutiara Sukma:
// Menandatangani dan memverifikasi deploy/version.json menggunakan kunci Ed25519 milik internal RS
// (%USERPROFILE%\.trydesk-rsms\version-signing.pem — tidak pernah disimpan di repositori maupun di server publik).
//
// Perintah:
//   node scripts/sign-version.mjs --keygen   Membuat pasangan kunci Ed25519 baru + mengisi versionPublicKey di src/config.json + deploy/version.json awal
//   node scripts/sign-version.mjs            Menandatangani ulang deploy/version.json setelah mengubah versi / catatan / url
//   node scripts/sign-version.mjs --check    Memverifikasi tanda tangan deploy/version.json terhadap src/config.json
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_DIR = path.join(os.homedir(), ".trydesk-rsms");
const KEY = path.join(KEY_DIR, "version-signing.pem");
const CFG_FILE = path.join(ROOT, "src", "config.json");
const PKG_FILE = path.join(ROOT, "package.json");
const DEFAULT_VERSION_FILE = path.join(ROOT, "deploy", "version.json");

const canonical = (j) => JSON.stringify({
  latest: j.latest,
  minimum: j.minimum || "",
  url: j.url,
  notes: { id: (j.notes && j.notes.id) || "", en: (j.notes && j.notes.en) || "" },
});

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const cfg = readJson(CFG_FILE);
const pkg = readJson(PKG_FILE);

if (process.argv.includes("--keygen")) {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  let privPem;
  if (fs.existsSync(KEY) && !process.argv.includes("--force")) {
    privPem = fs.readFileSync(KEY, "utf8");
    console.log("Menggunakan kunci privat yang sudah ada di: " + KEY);
  } else {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    privPem = privateKey.export({ format: "pem", type: "pkcs8" });
    fs.writeFileSync(KEY, privPem, { encoding: "utf8", mode: 0o600 });
    console.log("Kunci privat Ed25519 baru berhasil dibuat di: " + KEY);
  }
  const priv = crypto.createPrivateKey(privPem);
  const pubSpkiB64 = crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).toString("base64");
  cfg.versionPublicKey = pubSpkiB64;
  fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  console.log("versionPublicKey diperbarui di src/config.json: " + pubSpkiB64);

  if (!fs.existsSync(DEFAULT_VERSION_FILE)) {
    const baseOrigin = (() => { try { return new URL(cfg.updateUrl).origin; } catch { return "https://desk.rsmutiarasukma.ntbprov.go.id"; } })();
    const sample = {
      latest: pkg.version,
      minimum: "",
      url: `${baseOrigin}/dist-client/`,
      notes: {
        id: `Rilis internal IT/SIRS RS Mutiara Sukma (${pkg.version}).`,
        en: `Internal IT/SIRS RS Mutiara Sukma release (${pkg.version}).`,
      },
      sig: "",
    };
    fs.writeFileSync(DEFAULT_VERSION_FILE, JSON.stringify(sample, null, 2) + "\n", "utf8");
  }
}

const PUB = cfg.versionPublicKey || "";
if (!PUB) {
  console.error("versionPublicKey di src/config.json masih kosong. Jalankan dulu: npm run update:keygen");
  process.exit(1);
}

const files = ["deploy/version.json", "server/version.json"]
  .map((f) => path.join(ROOT, f))
  .filter((f) => fs.existsSync(f));

if (!files.length) {
  console.error("Berkas deploy/version.json belum ada. Jalankan: npm run update:keygen");
  process.exit(1);
}

const check = process.argv.includes("--check");
const pub = crypto.createPublicKey({ key: Buffer.from(PUB, "base64"), format: "der", type: "spki" });
let bad = 0;

for (const f of files) {
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  if (!check) {
    if (!fs.existsSync(KEY)) { console.error("Kunci privat tidak ditemukan: " + KEY); process.exit(1); }
    const priv = crypto.createPrivateKey(fs.readFileSync(KEY, "utf8"));
    j.sig = crypto.sign(null, Buffer.from(canonical(j), "utf8"), priv).toString("base64");
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n", "utf8");
  }
  const ok = typeof j.sig === "string" && crypto.verify(null, Buffer.from(canonical(j), "utf8"), pub, Buffer.from(j.sig, "base64"));
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "BAD "} ${path.relative(ROOT, f)}  latest=${j.latest} minimum=${j.minimum || "-"}`);
}
if (bad) process.exit(1);
