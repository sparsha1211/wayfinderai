/**
 * Wayfinder AI — Persistent Store (SQLite, Node >= 22 built-in)
 *
 * Security properties:
 * - License keys are never stored in plaintext: SHA-256 hash for auth lookup,
 *   plus an optional AES-256-GCM ciphertext (only when LICENSE_ENCRYPTION_KEY
 *   is set) so the Stripe-verified checkout page can reveal a key once.
 * - Quota and IP-throttle counters live in the same DB, so they survive
 *   restarts and are shared by every process using this file.
 * - All writes go through synchronous transactions (WAL mode).
 *
 * Set WAYFINDER_DB_PATH to move the DB (e.g. onto a Railway volume:
 * WAYFINDER_DB_PATH=/data/wayfinder.db). Without a persistent volume the
 * data still survives process restarts of the container filesystem, but
 * not redeploys — mount a volume for production.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = process.env.WAYFINDER_DB_PATH || path.join(__dirname, "data", "wayfinder.db");

let db = null;

// Node ESM has no require(); resolve node:sqlite via createRequire.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
function openDb2() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS licenses (
      key_hash TEXT PRIMARY KEY, key_hint TEXT NOT NULL, key_cipher TEXT,
      email TEXT NOT NULL, tier TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, expires_at INTEGER, device_id TEXT,
      stripe_customer_id TEXT, stripe_subscription_id TEXT,
      revoked_at INTEGER, revoke_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_licenses_email ON licenses(email);
    CREATE INDEX IF NOT EXISTS idx_licenses_device ON licenses(device_id);
    CREATE INDEX IF NOT EXISTS idx_licenses_sub ON licenses(stripe_subscription_id);
    CREATE TABLE IF NOT EXISTS usage (key_hash TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ip_windows (scope TEXT NOT NULL, ip TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (scope, ip));
    CREATE TABLE IF NOT EXISTS stripe_events (event_id TEXT PRIMARY KEY, processed_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  `);
  return db;
}

export function hashLicenseKey(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey).trim(), "utf8").digest("hex");
}

export function keyHint(rawKey) {
  const k = String(rawKey).trim();
  const prefix = k.startsWith("wf_trial_") ? "wf_trial_" : k.startsWith("wf_live_") ? "wf_live_" : "wf_";
  return `${prefix}…${k.slice(-4)}`;
}

/* Optional encryption-at-rest for one-time key reveal (Stripe-verified page). */
function encryptionKey() {
  const secret = process.env.LICENSE_ENCRYPTION_KEY;
  if (!secret) return null;
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}
export function encryptLicenseKey(rawKey) {
  const key = encryptionKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(rawKey), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decryptLicenseKey(cipherText) {
  const key = encryptionKey();
  if (!key || !cipherText) return null;
  try {
    const [ivB64, tagB64, dataB64] = cipherText.split(".");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
  } catch { return null; }
}

function rowToLicense(r) {
  if (!r) return null;
  return {
    keyHash: r.key_hash, keyHint: r.key_hint, keyCipher: r.key_cipher, email: r.email, tier: r.tier,
    active: !!r.active, createdAt: r.created_at, expiresAt: r.expires_at, deviceId: r.device_id,
    stripeCustomerId: r.stripe_customer_id, stripeSubscriptionId: r.stripe_subscription_id,
    revokedAt: r.revoked_at, revokeReason: r.revoke_reason
  };
}

export const LicenseStore = {
  insert(lic) { openDb2().prepare(`INSERT OR REPLACE INTO licenses (key_hash,key_hint,key_cipher,email,tier,active,created_at,expires_at,device_id,stripe_customer_id,stripe_subscription_id,revoked_at,revoke_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(lic.keyHash, lic.keyHint, lic.keyCipher || null, lic.email, lic.tier, lic.active ? 1 : 0, lic.createdAt, lic.expiresAt, lic.deviceId || null, lic.stripeCustomerId || null, lic.stripeSubscriptionId || null, lic.revokedAt || null, lic.revokeReason || null); },
  byHash(keyHash) { return rowToLicense(openDb2().prepare(`SELECT * FROM licenses WHERE key_hash=?`).get(keyHash)); },
  byEmail(email) { return rowToLicense(openDb2().prepare(`SELECT * FROM licenses WHERE email=? AND active=1 ORDER BY created_at DESC LIMIT 1`).get(email)); },
  byDevice(deviceId) { return rowToLicense(openDb2().prepare(`SELECT * FROM licenses WHERE device_id=? ORDER BY created_at DESC LIMIT 1`).get(deviceId)); },
  bySubscription(subId) { return rowToLicense(openDb2().prepare(`SELECT * FROM licenses WHERE stripe_subscription_id=? ORDER BY created_at DESC LIMIT 1`).get(subId)); },
  update(keyHash, fields) {
    const allowed = { active: "active", expiresAt: "expires_at", revokedAt: "revoked_at", revokeReason: "revoke_reason", tier: "tier", email: "email" };
    const sets = [], vals = [];
    for (const [k, v] of Object.entries(fields)) { if (allowed[k]) { sets.push(`${allowed[k]}=?`); vals.push(k === "active" ? (v ? 1 : 0) : v); } }
    if (!sets.length) return;
    vals.push(keyHash);
    openDb2().prepare(`UPDATE licenses SET ${sets.join(",")} WHERE key_hash=?`).run(...vals);
  },
  delete(keyHash) { openDb2().prepare(`DELETE FROM licenses WHERE key_hash=?`).run(keyHash); },
  count() { return openDb2().prepare(`SELECT COUNT(*) AS c FROM licenses`).get().c; }
};

export const UsageStore = {
  /** Returns current count in the 24h window starting at windowStart; resets stale windows. */
  peek(keyHash, windowMs = 24 * 60 * 60 * 1000) {
    const d = openDb2(); const now = Date.now();
    const row = d.prepare(`SELECT * FROM usage WHERE key_hash=?`).get(keyHash);
    if (!row || now - row.window_start >= windowMs) return { count: 0, resetAt: now + windowMs };
    return { count: row.count, resetAt: row.window_start + windowMs };
  },
  record(keyHash, windowMs = 24 * 60 * 60 * 1000) {
    const d = openDb2(); const now = Date.now();
    const row = d.prepare(`SELECT * FROM usage WHERE key_hash=?`).get(keyHash);
    if (!row || now - row.window_start >= windowMs) {
      d.prepare(`INSERT OR REPLACE INTO usage (key_hash, window_start, count) VALUES (?,?,1)`).run(keyHash, now);
      return { count: 1, resetAt: now + windowMs };
    }
    d.prepare(`UPDATE usage SET count=count+1 WHERE key_hash=?`).run(keyHash);
    return { count: row.count + 1, resetAt: row.window_start + windowMs };
  },
  refund(keyHash) { openDb2().prepare(`UPDATE usage SET count=MAX(0,count-1) WHERE key_hash=?`).run(keyHash); },
  rekey(oldHash, newHash) { openDb2().prepare(`UPDATE OR IGNORE usage SET key_hash=? WHERE key_hash=?`).run(newHash, oldHash); },
  reset(keyHash) { openDb2().prepare(`DELETE FROM usage WHERE key_hash=?`).run(keyHash); }
};

export const IpWindowStore = {
  hit(scope, ip, limit, windowMs) {
    const d = openDb2(); const now = Date.now();
    const row = d.prepare(`SELECT * FROM ip_windows WHERE scope=? AND ip=?`).get(scope, ip);
    if (!row || now - row.window_start >= windowMs) {
      d.prepare(`INSERT OR REPLACE INTO ip_windows (scope,ip,window_start,count) VALUES (?,?,?,1)`).run(scope, ip, now);
      return { allowed: true, remaining: limit - 1, resetInSeconds: Math.ceil(windowMs / 1000) };
    }
    if (row.count >= limit) return { allowed: false, remaining: 0, resetInSeconds: Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000)) };
    d.prepare(`UPDATE ip_windows SET count=count+1 WHERE scope=? AND ip=?`).run(scope, ip);
    return { allowed: true, remaining: limit - row.count - 1, resetInSeconds: Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000)) };
  },
  prune() { openDb2().prepare(`DELETE FROM ip_windows WHERE window_start < ?`).run(Date.now() - 24 * 60 * 60 * 1000); }
};

export const StripeEventStore = {
  /** Returns true if this event was already processed (idempotent delivery). */
  seen(eventId) { return !!openDb2().prepare(`SELECT event_id FROM stripe_events WHERE event_id=?`).get(eventId); },
  mark(eventId) { openDb2().prepare(`INSERT OR IGNORE INTO stripe_events (event_id, processed_at) VALUES (?,?)`).run(eventId, Date.now()); }
};

/** One-time migration from the legacy plaintext licenses.json (seed keys excluded by caller). */
export function migrateLegacyLicenses(legacyList) {
  const d = openDb2();
  const done = d.prepare(`SELECT v FROM meta WHERE k='legacy_json_migrated'`).get();
  if (done) return 0;
  let n = 0;
  for (const lic of legacyList) {
    if (!lic?.licenseKey) continue;
    LicenseStore.insert({
      keyHash: hashLicenseKey(lic.licenseKey), keyHint: keyHint(lic.licenseKey),
      keyCipher: encryptLicenseKey(lic.licenseKey), email: (lic.email || "anonymous@user.com").toLowerCase(),
      tier: lic.tier || "trial", active: lic.active !== false, createdAt: lic.createdAt || Date.now(),
      expiresAt: lic.expiresAt || null, deviceId: lic.deviceId || null,
      stripeCustomerId: lic.stripeCustomerId || null, stripeSubscriptionId: lic.stripeSubscriptionId || null
    });
    n++;
  }
  d.prepare(`INSERT OR REPLACE INTO meta (k,v) VALUES ('legacy_json_migrated', ?)`).run(String(Date.now()));
  return n;
}
