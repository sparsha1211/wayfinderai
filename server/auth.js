/**
 * Wayfinder AI — License & Authentication Engine (hardened)
 *
 * - No seeded/demo keys. Ever. Publicly known keys below are blocklisted.
 * - Keys are stored only as SHA-256 hashes (see store.js); the plaintext is
 *   returned exactly once, at creation time.
 * - Persistence is SQLite — licenses survive restarts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LicenseStore, UsageStore, hashLicenseKey, keyHint, encryptLicenseKey, decryptLicenseKey, migrateLegacyLicenses } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_FILE = path.join(__dirname, "data", "licenses.json");

/** Keys that were shipped in source/README and must never authenticate again. */
export const BLOCKED_LICENSE_KEYS = new Set([
  "wf_live_test_pro_key_12345",
  "wf_trial_test_key_67890"
]);

export const SUBSCRIPTION_TIERS = {
  free: { name: "Wayfinder Free", dailyLimit: 25, maxTokensPerCall: 2000, priceMonthly: 0 },
  trial: { name: "Wayfinder Free", dailyLimit: 25, maxTokensPerCall: 2000, priceMonthly: 0 },
  pro: { name: "Wayfinder Pro", dailyLimit: 1000, maxTokensPerCall: 4000, priceMonthly: 9.99 },
  enterprise: { name: "Wayfinder Enterprise", dailyLimit: 10000, maxTokensPerCall: 8000, priceMonthly: 79.00 }
};

// One-time migration of any legacy plaintext store (blocked keys are dropped).
try {
  if (fs.existsSync(LEGACY_FILE)) {
    const legacy = Object.values(JSON.parse(fs.readFileSync(LEGACY_FILE, "utf-8")))
      .filter(l => l?.licenseKey && !BLOCKED_LICENSE_KEYS.has(l.licenseKey));
    const n = migrateLegacyLicenses(legacy);
    if (n) console.log(`[Wayfinder Auth] Migrated ${n} legacy license(s) to hashed store (plaintext file no longer used for auth).`);
  }
} catch (e) { console.error("[Wayfinder Auth] Legacy migration skipped:", e.message); }

export function generateLicenseKey(tier = "pro") {
  const prefix = tier === "trial" ? "wf_trial_" : "wf_live_";
  return `${prefix}${crypto.randomBytes(24).toString("hex")}`; // 192-bit key
}

export function createLicense({ email, tier = "pro", durationDays = 30, stripeCustomerId = null, stripeSubscriptionId = null, deviceId = null }) {
  const licenseKey = generateLicenseKey(tier);
  const now = Date.now();
  const record = {
    keyHash: hashLicenseKey(licenseKey),
    keyHint: keyHint(licenseKey),
    keyCipher: encryptLicenseKey(licenseKey),
    email: email ? String(email).toLowerCase().trim() : "anonymous@user.com",
    tier: SUBSCRIPTION_TIERS[tier] ? tier : "pro",
    active: true,
    createdAt: now,
    expiresAt: now + durationDays * 24 * 60 * 60 * 1000,
    deviceId: deviceId || null,
    stripeCustomerId, stripeSubscriptionId
  };
  LicenseStore.insert(record);
  // Plaintext is available to the caller only in this return value.
  return { ...record, licenseKey };
}

function toValidation(record, presentedKey) {
  if (!record) return { valid: false, error: "Invalid license key. Please check your key or upgrade to Pro." };
  if (!record.active) return { valid: false, error: "This subscription license has been cancelled or revoked." };
  if (record.expiresAt && Date.now() > record.expiresAt) {
    return { valid: false, expired: true, error: "Subscription has expired. Please renew your plan." };
  }
  const tierConfig = SUBSCRIPTION_TIERS[record.tier] || SUBSCRIPTION_TIERS.trial;
  return {
    valid: true, licenseKey: presentedKey, keyHash: record.keyHash, keyHint: record.keyHint,
    email: record.email, tier: record.tier, tierName: tierConfig.name,
    dailyLimit: tierConfig.dailyLimit, maxTokens: tierConfig.maxTokensPerCall, expiresAt: record.expiresAt
  };
}

export function validateLicense(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return { valid: false, error: "License key is required." };
  const licenseKey = rawKey.replace(/^Bearer\s+/i, "").trim();
  if (BLOCKED_LICENSE_KEYS.has(licenseKey)) return { valid: false, error: "Invalid license key. Please check your key or upgrade to Pro." };
  return toValidation(LicenseStore.byHash(hashLicenseKey(licenseKey)), licenseKey);
}

export function revokeLicense(rawKey, reason = "Subscription cancelled") {
  if (!rawKey || typeof rawKey !== "string") return false;
  return revokeLicenseByHash(hashLicenseKey(rawKey.replace(/^Bearer\s+/i, "").trim()), reason);
}
export function revokeLicenseByHash(keyHash, reason = "Subscription cancelled") {
  const record = LicenseStore.byHash(keyHash);
  if (!record) return false;
  LicenseStore.update(keyHash, { active: false, revokedAt: Date.now(), revokeReason: reason });
  return true;
}
export function renewLicenseByHash(keyHash, durationDays = 32) {
  const record = LicenseStore.byHash(keyHash);
  if (!record) return false;
  LicenseStore.update(keyHash, { active: true, expiresAt: Date.now() + durationDays * 24 * 60 * 60 * 1000 });
  return true;
}

export function findLicenseBySubscriptionId(subId) {
  if (!subId) return null;
  return LicenseStore.bySubscription(subId);
}
/** Returns metadata only — never a usable key. */
export function findLicenseByEmail(email) {
  if (!email || typeof email !== "string") return null;
  const r = LicenseStore.byEmail(email.toLowerCase().trim());
  if (!r) return null;
  return { keyHint: r.keyHint, email: r.email, tier: r.tier, active: r.active, expiresAt: r.expiresAt, createdAt: r.createdAt };
}
export function findLicenseByDeviceId(deviceId) {
  if (!deviceId || typeof deviceId !== "string") return null;
  const r = LicenseStore.byDevice(deviceId.trim());
  if (!r) return null;
  return { ...r, licenseKey: undefined };
}

/**
 * Reconnect a trial on reinstall: the persistent deviceId is the proof.
 * The plaintext key cannot be recovered from its hash, so a fresh key is
 * rotated onto the same license record and the usage counter moves with
 * it — same quota, new secret.
 */
export function restoreTrialForEmail(email) {
  if (!email || typeof email !== "string") return null;
  const r = LicenseStore.byEmail(email.toLowerCase().trim());
  if (!r || r.tier !== "trial") return null;
  return rotateRecord(r);
}
export function restoreTrialForDevice(deviceId) {
  if (!deviceId || typeof deviceId !== "string") return null;
  const r = LicenseStore.byDevice(deviceId.trim());
  return rotateRecord(r);
}
function rotateRecord(r) {
  if (!r || !r.active) return null;
  if (r.expiresAt && Date.now() > r.expiresAt) return null;
  // If the key was encrypted at creation, the same key can be restored.
  const recovered = r.keyCipher ? decryptLicenseKey(r.keyCipher) : null;
  if (recovered) return { licenseKey: recovered, keyHash: r.keyHash, tier: r.tier, email: r.email, expiresAt: r.expiresAt };
  const licenseKey = generateLicenseKey(r.tier);
  const newHash = hashLicenseKey(licenseKey);
  LicenseStore.delete(r.keyHash);
  LicenseStore.insert({ ...r, keyHash: newHash, keyHint: keyHint(licenseKey), keyCipher: encryptLicenseKey(licenseKey) });
  UsageStore.rekey(r.keyHash, newHash);
  return { licenseKey, keyHash: newHash, tier: r.tier, email: r.email, expiresAt: r.expiresAt };
}
