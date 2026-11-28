/**
 * Wayfinder AI — Production Middle Server & Subscription Gateway
 * Runs locally or on Railway / Render / Fly.io / AWS.
 */

import http from "node:http";
import crypto from "node:crypto";
import { validateLicense, createLicense, findLicenseByEmail, findLicenseBySubscriptionId, restoreTrialForDevice, restoreTrialForEmail, SUBSCRIPTION_TIERS } from "./auth.js";
import { peekRateLimit, recordUsage, getUsageStatus, checkIpThrottle } from "./rateLimiter.js";
import { executeGuidanceProxy, executeChatProxy, normalizeModel } from "./aiProxy.js";
import { handleStripeEvent, verifyStripeSignature } from "./stripeWebhook.js";
import { SECURITY_HEADERS, isProhibitedPath, sanitizeSensitiveText, escapeHtml } from "./security.js";
import { decryptLicenseKey } from "./store.js";

const PORT = process.env.PORT || 3000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Client IP: only trust forwarding headers when behind a known proxy. */
function getClientIp(req) {
  if (process.env.TRUST_PROXY === "1") {
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || "127.0.0.1";
}

/** Optional Cloudflare Turnstile gate for trial issuance (web flows). */
async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // not configured: IP/device throttles still apply
  if (!token) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(8000)
    });
    return !!(await res.json())?.success;
  } catch { return false; }
}

/**
 * CORS: browser pages get nothing unless explicitly allowlisted; extension
 * origins (chrome-extension://, moz-extension://) and non-browser clients
 * (no Origin header, e.g. extension service workers) are allowed.
 */
function setCorsHeaders(req, res) {
  const origin = req?.headers?.origin || "";
  const allowed = !origin || origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://") ||
    (process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean).includes(origin);
  if (allowed && origin) res.setHeader("Access-Control-Allow-Origin", origin);
  if (allowed && !origin) res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-Device-Id");
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);
}

function sendJson(res, statusCode, data) {
  // CORS + security headers are set once at the top of the request handler.
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function sendHtml(res, statusCode, html) {
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(statusCode, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

/**
 * Parse JSON body from incoming HTTP request
 */
function parseBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Authenticate incoming request via Authorization: Bearer <license_key>
 */
function authenticateClient(req) {
  const authHeader = req.headers["authorization"] || "";
  const authResult = validateLicense(authHeader);
  return authResult;
}

const MAX_PROMPT_CHARS = 100_000;
/** Shared gate for AI proxy routes: per-IP throttle + quota peek (quota is
 *  only consumed by recordUsage after a successful upstream call). */
function aiGate(req, res, auth, clientIp) {
  const ipHit = checkIpThrottle(clientIp, Number(process.env.AI_RATE_PER_MIN || 120), 60 * 1000, "ai");
  if (!ipHit.allowed) {
    res.setHeader("Retry-After", String(ipHit.resetInSeconds));
    sendJson(res, 429, { success: false, error: "Too many AI requests from this network. Please wait a minute.", quotaRemaining: 0, resetInSeconds: ipHit.resetInSeconds });
    return null;
  }
  const peek = peekRateLimit(auth.licenseKey, auth.dailyLimit);
  if (!peek.allowed) {
    sendJson(res, 429, { success: false, error: `Daily limit of ${auth.dailyLimit} free queries reached today. Quota resets in ${Math.ceil(peek.resetInSeconds / 3600)} hour(s). Upgrade to Wayfinder Pro for 1,000 queries/day.`, quotaRemaining: 0, resetInSeconds: peek.resetInSeconds });
    return null;
  }
  return peek;
}
function promptTooLarge(body) {
  return (String(body?.systemPrompt || "").length + String(body?.userPrompt || "").length) > MAX_PROMPT_CHARS;
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(req, res);

  // Handle preflight OPTIONS
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  // 0. Probing & Traversal Guard: Immediately block attempts to read .env, .git, data, shadow, etc.
  if (isProhibitedPath(pathname)) {
    return sendJson(res, 403, { error: "Access Forbidden: Probing sensitive paths is prohibited.", code: "PROBE_FORBIDDEN" });
  }

  // 0b. Global per-IP throttle — every route, before any expensive work.
  const clientIp = getClientIp(req);
  const globalHit = checkIpThrottle(clientIp, Number(process.env.GLOBAL_RATE_PER_MIN || 300), 60 * 1000, "global");
  if (!globalHit.allowed) {
    res.setHeader("Retry-After", String(globalHit.resetInSeconds));
    return sendJson(res, 429, { success: false, error: "Too many requests. Please slow down." });
  }

  try {
    // 1. Health check & Root gateway status
    if (req.method === "GET" && (pathname === "/" || pathname === "/api/v1/health")) {
      return sendJson(res, 200, {
        status: "ok",
        service: "Wayfinder AI Gateway",
        version: "1.0.0",
        message: "Wayfinder AI Cloud Gateway is online and ready.",
        endpoints: {
          health: "/api/v1/health",
          checkoutSuccess: "/checkout/success",
          authVerify: "/api/v1/auth/verify",
          authTrial: "/api/v1/auth/trial",
          authLookup: "/api/v1/auth/lookup",
          stripeWebhook: "/api/v1/webhooks/stripe"
        },
        timestamp: Date.now()
      });
    }

    // 2. Verify License Key
    if (req.method === "POST" && pathname === "/api/v1/auth/verify") {
      const throttle = checkIpThrottle(clientIp, 30, 60 * 1000, "verify");
      if (!throttle.allowed) { res.setHeader("Retry-After", String(throttle.resetInSeconds)); return sendJson(res, 429, { success: false, error: "Too many verification attempts. Please wait a minute." }); }
      const body = await parseBody(req);
      const licenseKey = body.licenseKey || req.headers["authorization"];
      const validation = validateLicense(licenseKey);

      if (!validation.valid) {
        return sendJson(res, 401, { success: false, error: validation.error });
      }

      const usage = getUsageStatus(validation.licenseKey, validation.dailyLimit);
      return sendJson(res, 200, {
        success: true,
        keyHint: validation.keyHint,
        tier: validation.tier,
        tierName: validation.tierName,
        email: validation.email,
        expiresAt: validation.expiresAt,
        quota: {
          dailyLimit: validation.dailyLimit,
          remaining: usage.remaining,
          used: usage.used
        }
      });
    }

    // 3. Issue Free Trial License (gated: per-IP burst + daily caps, one per device/email)
    if (req.method === "POST" && pathname === "/api/v1/auth/trial") {
      const burst = checkIpThrottle(clientIp, Number(process.env.TRIAL_BURST_PER_MIN || 5), 60 * 1000, "trial-burst");
      if (!burst.allowed) { res.setHeader("Retry-After", String(burst.resetInSeconds)); return sendJson(res, 429, { success: false, error: "Too many trial requests. Please wait a minute." }); }
      const daily = checkIpThrottle(clientIp, Number(process.env.TRIAL_DAILY_PER_IP || 10), DAY_MS, "trial-day");
      if (!daily.allowed) { res.setHeader("Retry-After", String(daily.resetInSeconds)); return sendJson(res, 429, { success: false, error: "Daily trial limit for this network reached. Please try again tomorrow." }); }
      const body = await parseBody(req);
      if (!(await verifyTurnstile(body.turnstileToken, clientIp))) {
        return sendJson(res, 403, { success: false, error: "Human verification required." });
      }
      const deviceId = (typeof body.deviceId === "string" && body.deviceId.slice(0, 128)) ||
        `ip_${crypto.createHash("sha256").update(clientIp).digest("hex").slice(0, 16)}`;

      // Reinstall: rotate a fresh key onto the same license + usage counter.
      const restored = restoreTrialForDevice(deviceId) || (body.email ? restoreTrialForEmail(body.email) : null);
      if (restored) {
        const usage = getUsageStatus(restored.licenseKey, SUBSCRIPTION_TIERS.trial.dailyLimit);
        return sendJson(res, 200, {
          success: true, reconnected: true, message: "Welcome back! Existing Free Tier restored (25 queries/day).",
          licenseKey: restored.licenseKey, tier: restored.tier, expiresAt: restored.expiresAt,
          dailyLimit: SUBSCRIPTION_TIERS.trial.dailyLimit,
          quota: { dailyLimit: SUBSCRIPTION_TIERS.trial.dailyLimit, remaining: usage.remaining, used: usage.used }
        });
      }

      const email = body.email || `free_${Date.now()}@wayfinderai.com`;
      const license = createLicense({ email, tier: "trial", durationDays: 3650, deviceId });
      return sendJson(res, 200, {
        success: true, reconnected: false, message: "Wayfinder Free Tier activated! 25 queries per day, every day. Quota resets daily.",
        licenseKey: license.licenseKey, tier: "trial", expiresAt: license.expiresAt,
        dailyLimit: SUBSCRIPTION_TIERS.trial.dailyLimit,
        quota: { dailyLimit: SUBSCRIPTION_TIERS.trial.dailyLimit, remaining: SUBSCRIPTION_TIERS.trial.dailyLimit, used: 0 }
      });
    }

    // 3b. Subscription lookup by email — status only, NEVER returns a key.
    if (req.method === "POST" && pathname === "/api/v1/auth/lookup") {
      const throttle = checkIpThrottle(clientIp, 10, 60 * 1000, "lookup");
      if (!throttle.allowed) { res.setHeader("Retry-After", String(throttle.resetInSeconds)); return sendJson(res, 429, { success: false, error: "Too many lookup attempts. Please wait a minute." }); }
      const body = await parseBody(req);
      if (!body.email) return sendJson(res, 400, { success: false, error: "Email is required." });
      const license = findLicenseByEmail(body.email);
      if (!license) return sendJson(res, 404, { success: false, error: "No active subscription found for this email address." });
      return sendJson(res, 200, {
        success: true, keyHint: license.keyHint, tier: license.tier, expiresAt: license.expiresAt,
        message: "Subscription found. Your license key was shown on the Stripe-verified checkout page; for recovery, contact support with your Stripe receipt."
      });
    }

    // 3c. Customer Checkout Success & License Display Web Page
    if (req.method === "GET" && (pathname === "/checkout/success" || pathname === "/success")) {
      const email = url.searchParams.get("email") || "";
      const safeEmail = escapeHtml(email);
      const license = email ? findLicenseByEmail(email) : null;
      // A key is revealed ONLY after Stripe itself confirms a paid session:
      // ?session_id=cs_... is verified server-to-server with STRIPE_SECRET_KEY,
      // and the key (encrypted at rest) is decrypted for this page only.
      let revealedKey = null;
      const sessionId = url.searchParams.get("session_id") || "";
      if (sessionId && process.env.STRIPE_SECRET_KEY) {
        try {
          const sRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
            headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }, signal: AbortSignal.timeout(8000)
          });
          if (sRes.ok) {
            const session = await sRes.json();
            const sessionEmail = (session.customer_details?.email || session.customer_email || "").toLowerCase();
            if (session.payment_status === "paid" && sessionEmail && license && sessionEmail === email.toLowerCase()) {
              const bySub = session.subscription ? findLicenseBySubscriptionId(session.subscription) : null;
              revealedKey = bySub?.keyCipher ? decryptLicenseKey(bySub.keyCipher) : null;
            }
          }
        } catch { /* reveal stays null: masked view only */ }
      }

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Wayfinder AI — Subscription Activated</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; max-width: 520px; width: 100%; padding: 36px 32px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); text-align: center; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 6px 14px; background: rgba(99,102,241,0.15); border: 1px solid #6366f1; color: #a5b4fc; border-radius: 999px; font-size: 13px; font-weight: 600; margin-bottom: 20px; }
    h1 { font-size: 26px; font-weight: 700; margin-bottom: 8px; color: #ffffff; }
    p.subtitle { color: #94a3b8; font-size: 14px; line-height: 1.5; margin-bottom: 24px; }
    .key-box { background: #090d16; border: 1px dashed #475569; border-radius: 10px; padding: 16px; margin-bottom: 24px; }
    .key-code { font-family: "SF Mono", Monaco, Consolas, monospace; font-size: 15px; color: #38bdf8; word-break: break-all; letter-spacing: 0.5px; }
    .copy-btn { margin-top: 12px; background: #4f46e5; color: white; border: none; padding: 10px 20px; border-radius: 8px; font-weight: 600; font-size: 13px; cursor: pointer; transition: background 0.15s; }
    .copy-btn:hover { background: #4338ca; }
    .steps { text-align: left; background: #0f172a; border-radius: 10px; padding: 18px 20px; margin-top: 24px; font-size: 13px; line-height: 1.6; color: #cbd5e1; }
    .steps ol { padding-left: 20px; }
    .steps li { margin-bottom: 6px; }
    .lookup-form { display: flex; gap: 8px; margin-top: 14px; }
    .lookup-input { flex: 1; padding: 10px 14px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; color: white; font-size: 14px; }
    .lookup-btn { background: #334155; color: white; border: none; padding: 10px 16px; border-radius: 8px; font-weight: 600; cursor: pointer; }
    .lookup-btn:hover { background: #475569; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">✨ Payment Verified • Wayfinder Pro Active</div>
    <h1>Welcome to Wayfinder AI</h1>
    <p class="subtitle">Your subscription is now live. Use your secret license key below to activate unlimited proactive web intelligence in your browser.</p>

    ${revealedKey ? `
    <div class="key-box">
      <div style="font-size: 11px; text-transform: uppercase; color: #64748b; font-weight: 700; margin-bottom: 6px;">Your Pro License Key</div>
      <div class="key-code" id="licenseKey">${escapeHtml(revealedKey)}</div>
      <button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('licenseKey').innerText); this.innerText='✓ Copied to Clipboard!';">Copy License Key</button>
    </div>
    ` : `
    <div class="key-box">
      ${license ? `<div style="font-size: 13px; color: #cbd5e1; margin-bottom: 8px;">Subscription found for "${safeEmail}" — key <strong>${escapeHtml(license.keyHint)}</strong> (${escapeHtml(license.tier)}). For security, the full key is only shown on the Stripe payment confirmation link from your receipt, or via support.</div>` : `<div style="font-size: 12px; color: #cbd5e1; margin-bottom: 8px;">Check your subscription status (this never displays a full key):</div>
      <form class="lookup-form" method="GET" action="/checkout/success">
        <input class="lookup-input" type="email" name="email" placeholder="you@domain.com" required value="${safeEmail}">
        <button class="lookup-btn" type="submit">Check status</button>
      </form>
      ${email ? `<div style="color: #f87171; font-size: 12px; margin-top: 8px;">No active license found for "${safeEmail}". If payment just processed, please wait a few seconds and try again.</div>` : ''}`}
    </div>
    `}

    <div class="steps">
      <strong style="color: #ffffff; display: block; margin-bottom: 6px;">How to activate in your Chrome Extension:</strong>
      <ol>
        <li>Click the <strong>Wayfinder AI</strong> icon in your Chrome toolbar.</li>
        <li>Select <strong>Wayfinder Cloud (Subscription)</strong> from the AI Provider list.</li>
        <li>Paste your license key above and click <strong>Save</strong>.</li>
      </ol>
    </div>
  </div>
</body>
</html>`;
      return sendHtml(res, 200, html);
    }

    // 4. Secure AI Page Guidance Proxy
    if (req.method === "POST" && pathname === "/api/v1/ai/guidance") {
      const auth = authenticateClient(req);
      if (!auth.valid) return sendJson(res, 401, { success: false, error: auth.error });
      const peek = aiGate(req, res, auth, clientIp); if (!peek) return;
      const body = await parseBody(req, 1024 * 1024);
      if (promptTooLarge(body)) return sendJson(res, 413, { success: false, error: "Prompt too large." });
      const proxyResult = await executeGuidanceProxy({
        systemPrompt: body.systemPrompt, userPrompt: body.userPrompt,
        responseFormat: body.responseFormat || "json", model: normalizeModel(body.model), maxTokens: auth.maxTokens
      });
      recordUsage(auth.licenseKey);
      return sendJson(res, 200, {
        success: true, guidance: proxyResult.data, usage: proxyResult.usage,
        quotaRemaining: Math.max(0, peek.remaining - 1), provider: "wayfinder_cloud", model: proxyResult.model
      });
    }

    // 5. Secure Interactive Chat Copilot Proxy
    if (req.method === "POST" && pathname === "/api/v1/ai/chat") {
      const auth = authenticateClient(req);
      if (!auth.valid) return sendJson(res, 401, { success: false, error: auth.error });
      const peek = aiGate(req, res, auth, clientIp); if (!peek) return;
      const body = await parseBody(req, 1024 * 1024);
      if (promptTooLarge(body)) return sendJson(res, 413, { success: false, error: "Prompt too large." });
      const chatResult = await executeChatProxy({
        systemPrompt: body.systemPrompt, userPrompt: body.userPrompt, model: normalizeModel(body.model), maxTokens: auth.maxTokens
      });
      recordUsage(auth.licenseKey);
      return sendJson(res, 200, {
        success: true, answer: chatResult.text, usage: chatResult.usage,
        quotaRemaining: Math.max(0, peek.remaining - 1), provider: "wayfinder_cloud", model: chatResult.model
      });
    }

    // 6. Secure Text Selection Copilot Proxy
    if (req.method === "POST" && pathname === "/api/v1/ai/analyze-text") {
      const auth = authenticateClient(req);
      if (!auth.valid) return sendJson(res, 401, { success: false, error: auth.error });
      const peek = aiGate(req, res, auth, clientIp); if (!peek) return;
      const body = await parseBody(req, 1024 * 1024);
      if (promptTooLarge(body)) return sendJson(res, 413, { success: false, error: "Prompt too large." });
      const chatResult = await executeChatProxy({
        systemPrompt: body.systemPrompt, userPrompt: body.userPrompt, model: normalizeModel(body.model), maxTokens: 1000
      });
      recordUsage(auth.licenseKey);
      return sendJson(res, 200, {
        success: true, analysis: chatResult.text, usage: chatResult.usage,
        quotaRemaining: Math.max(0, peek.remaining - 1), provider: "wayfinder_cloud", model: chatResult.model
      });
    }

    // 7. Stripe Billing Webhook — signature ALWAYS required, no exceptions.
    if (req.method === "POST" && pathname === "/api/v1/webhooks/stripe") {
      if (!process.env.STRIPE_WEBHOOK_SECRET) {
        return sendJson(res, 503, { error: "Webhook endpoint not configured" });
      }
      const sig = req.headers["stripe-signature"];
      let rawBody = "";
      let tooLarge = false;
      req.on("data", chunk => { rawBody += chunk; if (rawBody.length > 1024 * 1024) { tooLarge = true; req.destroy(); } });
      req.on("end", async () => {
        if (tooLarge) return sendJson(res, 413, { error: "Payload too large" });
        if (!verifyStripeSignature(rawBody, sig)) {
          return sendJson(res, 400, { error: "Invalid Stripe signature" });
        }
        let event = null;
        try { event = JSON.parse(rawBody); } catch { return sendJson(res, 400, { error: "Invalid JSON" }); }
        const webhookResult = await handleStripeEvent(event);
        return sendJson(res, 200, { received: true, ...webhookResult });
      });
      return;
    }

    // 404 Catch-All
    return sendJson(res, 404, { error: "Route not found", path: pathname });
  } catch (error) {
    const errorId = crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Date.now().toString(36);
    console.error(`[Wayfinder Server Error ref:${errorId}]`, error);

    // In production, never reveal raw internal exceptions or stack traces to clients
    const isProd = process.env.NODE_ENV === "production";
    const safeError = isProd
      ? "An internal server error occurred. Your request could not be completed."
      : sanitizeSensitiveText(error.message || "Internal server error");

    return sendJson(res, 500, {
      success: false,
      error: safeError,
      errorRef: errorId
    });
  }
});

// Connection hardening against slow-loris / hung clients.
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.timeout = 30_000;
server.maxConnections = Number(process.env.MAX_CONNECTIONS || 1000);

export function startServer(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, () => {
      console.log(`[Wayfinder AI Gateway] Running at http://localhost:${port}`);
      resolve(server);
    });
  });
}

export function stopServer() {
  return new Promise((resolve) => {
    server.close(resolve);
  });
}

// Auto-start if invoked directly via `node server/index.js`
if (process.argv[1] && process.argv[1].endsWith("index.js")) {
  startServer(PORT);
}

export { server };
