import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeSensitiveText, isProhibitedPath } from '../server/security.js';

// Secure defaults for the test gateway: isolated DB, signed webhooks only,
// keys encrypted at rest, functional (not rate-limit) behaviour under test.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_for_wayfinder_tests';
process.env.LICENSE_ENCRYPTION_KEY = 'test-encryption-key-for-wayfinder-tests';
process.env.WAYFINDER_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-test-')), 'test.db');
process.env.GLOBAL_RATE_PER_MIN = '100000';
process.env.AI_RATE_PER_MIN = '100000';

let serverInstance, startServer, stopServer, resetQuota, createLicense, findLicenseBySubscriptionId, decryptLicenseKey;
let proKey;
const TEST_PORT = 3105;
const BASE_URL = `http://localhost:${TEST_PORT}`;

function signStripe(rawBody, secret = process.env.STRIPE_WEBHOOK_SECRET) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

test.beforeAll(async () => {
  ({ startServer, stopServer } = await import('../server/index.js'));
  ({ resetQuota } = await import('../server/rateLimiter.js'));
  ({ createLicense, findLicenseBySubscriptionId } = await import('../server/auth.js'));
  ({ decryptLicenseKey } = await import('../server/store.js'));
  proKey = createLicense({ email: 'pro-tester@example.com', tier: 'pro', durationDays: 30 }).licenseKey;
  serverInstance = await startServer(TEST_PORT);
});

test.afterAll(async () => {
  if (serverInstance) {
    await stopServer();
  }
});

test.describe('Wayfinder AI Subscription Server Gateway Tests', () => {

  test('SRV-1: GET /api/v1/health and GET / return ok status', async () => {
    const res = await fetch(`${BASE_URL}/api/v1/health`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.service).toBe('Wayfinder AI Gateway');

    // Also verify root path /
    const rootRes = await fetch(`${BASE_URL}/`);
    expect(rootRes.status).toBe(200);
    const rootData = await rootRes.json();
    expect(rootData.status).toBe('ok');
    expect(rootData.message).toContain('online');
  });

  test('SRV-2: POST /api/v1/auth/verify validates Pro and Trial keys', async () => {
    // 1. Valid Pro Key (minted fresh for this run — no seeded keys exist)
    const proRes = await fetch(`${BASE_URL}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: proKey })
    });
    expect(proRes.status).toBe(200);
    const proData = await proRes.json();
    expect(proData.success).toBe(true);
    expect(proData.tier).toBe('pro');
    expect(proData.quota.dailyLimit).toBe(1000);

    // 2. Invalid Key
    const badRes = await fetch(`${BASE_URL}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'invalid_key_xyz' })
    });
    expect(badRes.status).toBe(401);
    const badData = await badRes.json();
    expect(badData.success).toBe(false);

    // 3. The formerly public demo key must never authenticate again
    const seedRes = await fetch(`${BASE_URL}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'wf_live_test_pro_key_12345' })
    });
    expect(seedRes.status).toBe(401);
  });

  test('SRV-3: POST /api/v1/auth/trial generates 7-day trial license', async () => {
    const res = await fetch(`${BASE_URL}/api/v1/auth/trial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'newuser@example.com' })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.licenseKey.startsWith('wf_trial_')).toBe(true);
    expect(data.tier).toBe('trial');
    expect(data.dailyLimit).toBe(25);
  });

  test('SRV-4: POST /api/v1/ai/guidance proxies inference and decrements quota', async () => {
    const key = proKey;
    resetQuota(key);

    const res = await fetch(`${BASE_URL}/api/v1/ai/guidance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${key}`
      },
      body: JSON.stringify({
        systemPrompt: 'You are Wayfinder AI.',
        userPrompt: 'Summarize flight booking options.',
        responseFormat: 'json'
      })
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.provider).toBe('wayfinder_cloud');
    expect(data.quotaRemaining).toBeLessThan(1000);
    expect(data.guidance).toBeDefined();
  });

  test('SRV-5: Rate Limiter returns 429 when daily quota is exhausted', async () => {
    // Generate fresh trial license with 25 calls limit
    const trialRes = await fetch(`${BASE_URL}/api/v1/auth/trial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `quota_${Date.now()}@example.com`, deviceId: `quota_device_${Date.now()}` })
    });
    const trial = await trialRes.json();
    const trialKey = trial.licenseKey;

    // Simulate reaching limit (25 calls)
    for (let i = 0; i < 25; i++) {
      const call = await fetch(`${BASE_URL}/api/v1/ai/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${trialKey}`
        },
        body: JSON.stringify({
          systemPrompt: 'You are Wayfinder AI.',
          userPrompt: `Test query #${i}`
        })
      });
      expect(call.status).toBe(200);
    }

    // 26th call should be blocked with 429 Too Many Requests
    const blockedRes = await fetch(`${BASE_URL}/api/v1/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${trialKey}`
      },
      body: JSON.stringify({
        systemPrompt: 'You are Wayfinder AI.',
        userPrompt: 'Blocked query'
      })
    });

    expect(blockedRes.status).toBe(429);
    const blockedData = await blockedRes.json();
    expect(blockedData.success).toBe(false);
    expect(blockedData.error).toContain('Daily limit of 25');
  });

  test('SRV-6: POST /api/v1/webhooks/stripe provisions license on checkout.session.completed', async () => {
    const mockStripeEvent = {
      id: `evt_test_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_test_abc_123',
          subscription: 'sub_test_sub_456',
          customer_details: {
            email: 'payingcustomer@example.com'
          }
        }
      }
    };
    const rawBody = JSON.stringify(mockStripeEvent);

    // Unsigned webhooks are always rejected now
    const unsignedRes = await fetch(`${BASE_URL}/api/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody
    });
    expect(unsignedRes.status).toBe(400);

    const res = await fetch(`${BASE_URL}/api/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripe(rawBody) },
      body: rawBody
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe('created');
    expect(data.licenseKey).toBeUndefined(); // keys are never returned by webhooks

    // Replay of the same event is idempotent — no second license
    const replayRes = await fetch(`${BASE_URL}/api/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripe(rawBody) },
      body: rawBody
    });
    const replayData = await replayRes.json();
    expect(replayData.status).toBe('duplicate_ignored');

    // Verify newly generated license is immediately valid (key recovered from encrypted store)
    const record = findLicenseBySubscriptionId('sub_test_sub_456');
    const createdKey = decryptLicenseKey(record.keyCipher);
    expect(createdKey.startsWith('wf_live_')).toBe(true);
    const verifyRes = await fetch(`${BASE_URL}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: createdKey })
    });
    expect(verifyRes.status).toBe(200);
    const verifyData = await verifyRes.json();
    expect(verifyData.success).toBe(true);
    expect(verifyData.tier).toBe('pro');
  });

  test('SRV-7: POST /api/v1/auth/lookup returns subscription status by email, never a key', async () => {
    // Lookup the paying customer created in SRV-6
    const res = await fetch(`${BASE_URL}/api/v1/auth/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'payingcustomer@example.com' })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.licenseKey).toBeUndefined();
    expect(data.keyHint).toContain('wf_live_');
    expect(data.tier).toBe('pro');

    // Lookup non-existent customer
    const failRes = await fetch(`${BASE_URL}/api/v1/auth/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'notfound@example.com' })
    });
    expect(failRes.status).toBe(404);
  });

  test('SRV-8: GET /checkout/success renders branded HTML page without leaking the full key', async () => {
    const res = await fetch(`${BASE_URL}/checkout/success?email=payingcustomer@example.com`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toContain('no-store');
    const html = await res.text();
    expect(html).toContain('Wayfinder Pro Active');
    expect(html).toContain('wf_live_…'); // masked hint only
    expect(html).not.toMatch(/wf_live_[0-9a-f]{16,}/); // never a usable key
  });

  test('SRV-9: Anti-abuse guardrail prevents duplicate trial tokens on plugin reinstall with same deviceId', async () => {
    const uniqueDeviceId = `test_device_${Date.now()}`;

    // 1. First install: issue trial
    const res1 = await fetch(`${BASE_URL}/api/v1/auth/trial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: uniqueDeviceId })
    });
    expect(res1.status).toBe(200);
    const data1 = await res1.json();
    expect(data1.success).toBe(true);
    expect(data1.reconnected).toBe(false);
    const trialKey = data1.licenseKey;

    // 2. Consume 1 query with this trial key
    const queryRes = await fetch(`${BASE_URL}/api/v1/ai/guidance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${trialKey}`
      },
      body: JSON.stringify({ systemPrompt: 'JSON prompt', userPrompt: 'Test' })
    });
    expect(queryRes.status).toBe(200);
    const queryData = await queryRes.json();
    expect(queryData.quotaRemaining).toBe(24);

    // 3. Simulated Reinstall: calls /api/v1/auth/trial again with the exact same deviceId
    const res2 = await fetch(`${BASE_URL}/api/v1/auth/trial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: uniqueDeviceId })
    });
    expect(res2.status).toBe(200);
    const data2 = await res2.json();
    expect(data2.success).toBe(true);
    expect(data2.reconnected).toBe(true); // Recognized reinstall!
    expect(data2.licenseKey).toBe(trialKey); // Same key restored, not a new free 25 quota!
    expect(data2.quota.remaining).toBe(24); // Kept the consumed quota!
  });

  test('SRV-10: Hardened HTTP Security Headers are returned on all responses', async () => {
    const res = await fetch(`${BASE_URL}/api/v1/health`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-xss-protection')).toBe('1; mode=block');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000');
  });

  test('SRV-11: Directory Traversal and Sensitive File Probes return 403 Forbidden', async () => {
    // Probing .env
    const envRes = await fetch(`${BASE_URL}/.env`);
    expect(envRes.status).toBe(403);
    const envData = await envRes.json();
    expect(envData.error).toContain('Forbidden');

    // Probing git config
    const gitRes = await fetch(`${BASE_URL}/.git/config`);
    expect(gitRes.status).toBe(403);

    // Probing internal licenses store
    const dbRes = await fetch(`${BASE_URL}/server/data/licenses.json`);
    expect(dbRes.status).toBe(403);

    // Path traversal attempt
    const travRes = await fetch(`${BASE_URL}/../../etc/passwd`);
    expect(travRes.status).toBe(403);
  });

  test('SRV-12: Server-side Secret Redaction Mask strips API keys, Stripe secrets & local filepaths', () => {
    const rawError = "Crash in OpenAI: sk-proj-123456789012345678901234 at /Users/developer/project/server.js with whsec_testsecret1234567890 and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz";
    const sanitized = sanitizeSensitiveText(rawError);

    expect(sanitized).not.toContain("sk-proj-123456789012345678901234");
    expect(sanitized).toContain("[REDACTED_API_KEY]");
    expect(sanitized).not.toContain("whsec_testsecret1234567890");
    expect(sanitized).toContain("[REDACTED_WEBHOOK_SECRET]");
    expect(sanitized).not.toContain("Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz");
    expect(sanitized).toContain("Bearer [REDACTED_TOKEN]");
    expect(sanitized).not.toContain("/Users/developer/project/server.js");
    expect(sanitized).toContain("[REDACTED_PATH]");
  });

  test('SRV-13: Reflected XSS sanitization prevents injection on success page', async () => {
    const maliciousEmail = '<script>alert("hacked")</script>';
    const res = await fetch(`${BASE_URL}/checkout/success?email=${encodeURIComponent(maliciousEmail)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<script>alert("hacked")</script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;hacked&quot;)&lt;/script&gt;');
  });

});
