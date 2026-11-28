/**
 * Wayfinder AI — Persistent Rate Limiter & Quota Engine
 * Counters live in SQLite (store.js): they survive restarts and are not
 * reset by redeploying a second instance against the same DB file.
 * Keys are hashed before they touch the store.
 */
import { UsageStore, IpWindowStore, hashLicenseKey } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const hash = (k) => (typeof k === "string" && (k.startsWith("wf_") || k.length > 20) ? hashLicenseKey(k.replace(/^Bearer\s+/i, "")) : String(k));

export function checkRateLimit(licenseKey, dailyLimit = 25, ip = "127.0.0.1") {
  const keyHash = licenseKey ? hash(licenseKey) : hash(`ip_${ip}`);
  const peeked = UsageStore.peek(keyHash, DAY_MS);
  if (peeked.count >= dailyLimit) {
    const resetInSeconds = Math.max(1, Math.round((peeked.resetAt - Date.now()) / 1000));
    const hours = Math.ceil(resetInSeconds / 3600);
    return { allowed: false, remaining: 0, limit: dailyLimit, resetInSeconds,
      error: `Daily limit of ${dailyLimit} free queries reached today. Quota resets in ${hours} hour${hours > 1 ? "s" : ""}. Upgrade to Wayfinder Pro for 1,000 queries/day.` };
  }
  const recorded = UsageStore.record(keyHash, DAY_MS);
  return { allowed: true, remaining: Math.max(0, dailyLimit - recorded.count), limit: dailyLimit,
    resetInSeconds: Math.max(1, Math.round((recorded.resetAt - Date.now()) / 1000)) };
}

/** Check without consuming quota (use recordUsage after a successful call). */
export function peekRateLimit(licenseKey, dailyLimit = 25) {
  const keyHash = hash(licenseKey);
  const peeked = UsageStore.peek(keyHash, DAY_MS);
  return { allowed: peeked.count < dailyLimit, remaining: Math.max(0, dailyLimit - peeked.count), limit: dailyLimit,
    resetInSeconds: Math.max(1, Math.round((peeked.resetAt - Date.now()) / 1000)), keyHash };
}
export function recordUsage(licenseKey) { return UsageStore.record(hash(licenseKey), DAY_MS); }
export function refundUsage(licenseKey) { UsageStore.refund(hash(licenseKey)); }

export function getUsageStatus(licenseKey, dailyLimit = 25) {
  const peeked = UsageStore.peek(hash(licenseKey), DAY_MS);
  return { used: peeked.count, remaining: Math.max(0, dailyLimit - peeked.count), limit: dailyLimit,
    resetInSeconds: Math.max(1, Math.round((peeked.resetAt - Date.now()) / 1000)) };
}
export function resetQuota(licenseKey) { UsageStore.reset(hash(licenseKey)); }

/** Sliding-window IP throttle, persistent. scope separates endpoint groups. */
export function checkIpThrottle(ip = "127.0.0.1", limit = 60, windowMs = 60 * 1000, scope = "default") {
  return IpWindowStore.hit(scope, String(ip), limit, windowMs);
}
