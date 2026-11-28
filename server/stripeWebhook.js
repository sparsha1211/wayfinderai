/**
 * Wayfinder AI — Stripe Billing & Subscription Webhook Handler (hardened)
 * - No fallback webhook secret: unset STRIPE_WEBHOOK_SECRET means webhooks
 *   are rejected, never silently trusted.
 * - Signatures include a 5-minute timestamp tolerance (replay protection)
 *   and events are processed idempotently.
 * - License keys are never logged or returned in webhook responses.
 */
import crypto from "node:crypto";
import { createLicense, findLicenseBySubscriptionId, revokeLicenseByHash, renewLicenseByHash } from "./auth.js";
import { StripeEventStore } from "./store.js";

const TOLERANCE_SECONDS = 300;

export function verifyStripeSignature(rawBody, signatureHeader) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !signatureHeader) return false;
  try {
    let timestamp = "", signature = "";
    for (const part of signatureHeader.split(",")) {
      const [k, v] = part.trim().split("=");
      if (k === "t") timestamp = v;
      if (k === "v1" && !signature) signature = v;
    }
    if (!timestamp || !signature) return false;
    const age = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) return false;
    const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
    const a = Buffer.from(signature, "hex"), b = Buffer.from(expected, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

export async function handleStripeEvent(event) {
  const type = event?.type;
  const data = event?.data?.object || {};
  const eventId = event?.id || `evt_${crypto.createHash("sha256").update(JSON.stringify(event || {})).digest("hex").slice(0, 24)}`;
  if (StripeEventStore.seen(eventId)) return { status: "duplicate_ignored" };
  StripeEventStore.mark(eventId);

  switch (type) {
    case "checkout.session.completed": {
      const email = data.customer_details?.email || data.customer_email;
      createLicense({ email, tier: "pro", durationDays: 32, stripeCustomerId: data.customer, stripeSubscriptionId: data.subscription });
      console.log(`[Wayfinder Billing] Pro license created for ${email ? email.replace(/(^.).*(@.*$)/, "$1***$2") : "unknown"} (key not logged)`);
      return { status: "created" };
    }
    case "invoice.payment_succeeded": {
      const license = findLicenseBySubscriptionId(data.subscription);
      if (license && renewLicenseByHash(license.keyHash, 32)) return { status: "renewed" };
      return { status: "ignored_no_license_found" };
    }
    case "customer.subscription.deleted": {
      const license = findLicenseBySubscriptionId(data.id);
      if (license && revokeLicenseByHash(license.keyHash, "Stripe subscription cancelled")) return { status: "revoked" };
      return { status: "ignored_no_license_found" };
    }
    default:
      return { status: "unhandled_event", type };
  }
}
