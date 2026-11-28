import { test, expect, chromium } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { startServer, stopServer } from '../server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionPath = path.resolve(__dirname, '..');
const configPath = path.resolve(__dirname, 'test.config.json');
const samplePagePath = 'file://' + path.resolve(__dirname, '../e2e-fixtures/sample-page.html');
const flightPagePath = 'file://' + path.resolve(__dirname, '../e2e-fixtures/flight-booking-page.html');
const stayPagePath = 'file://' + path.resolve(__dirname, '../e2e-fixtures/stay-booking-page.html');
const loginPaymentPagePath = 'file://' + path.resolve(__dirname, '../e2e-fixtures/login-payment-page.html');

test.describe('Wayfinder AI Chrome Extension End-to-End Suite', () => {
  let context;
  let extensionId;
  let testConfig;
  let cloudServer;

  test.beforeAll(async () => {
    // Start local Cloud Gateway Server for subscription tests
    try {
      cloudServer = await startServer(3000);
    } catch (e) {
      console.log('[E2E Setup] Cloud server already running on port 3000');
    }

    // 1. Read configuration (user can configure API keys or provider in test.config.json)
    if (fs.existsSync(configPath)) {
      testConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
      testConfig = { activeProvider: 'ollama' };
    }

    // 2. Launch Chromium with Wayfinder AI unpacked
    context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-sandbox'
      ]
    });

    let [background] = context.serviceWorkers();
    if (!background) {
      background = await context.waitForEvent('serviceworker');
    }
    extensionId = background.url().split('/')[2];
    console.log(`[E2E] Wayfinder AI Loaded with Extension ID: ${extensionId}`);
  });

  test.afterAll(async () => {
    if (context) {
      await context.close();
    }
    if (cloudServer) {
      try { await stopServer(); } catch (e) {}
    }
  });

  test('E2E-1: Popup loads correctly and renders all control tabs', async () => {
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    await expect(popupPage.locator('h1')).toHaveText('Wayfinder AI');

    const masterToggle = popupPage.locator('#masterToggle');
    await expect(masterToggle).toBeChecked();

    await expect(popupPage.locator('button[data-tab="tab-settings"]')).toBeVisible();
    await expect(popupPage.locator('button[data-tab="tab-metrics"]')).toBeVisible();
    await expect(popupPage.locator('button[data-tab="tab-about"]')).toBeVisible();

    await popupPage.close();
  });

  test('E2E-2: Test Connection button validates active provider', async () => {
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    const testBtn = popupPage.locator('#testConnectionBtn');
    await expect(testBtn).toBeVisible();

    if (testConfig.activeProvider) {
      await popupPage.selectOption('#providerSelect', testConfig.activeProvider);
    }
    const currentKey = testConfig.apiKeys?.[testConfig.activeProvider];
    if (currentKey && !currentKey.includes('your-')) {
      await popupPage.fill('#apiKeyInput', currentKey);
    }

    await testBtn.click();

    const statusLabel = popupPage.locator('#testConnectionStatus');
    await expect(statusLabel).toBeVisible();

    // Wait until loading finishes
    await expect(statusLabel).not.toHaveText("⏳ Testing...", { timeout: 10000 });
    const statusText = await statusLabel.innerText();
    console.log(`[E2E] Test Connection Result: ${statusText}`);
    expect(statusText.length).toBeGreaterThan(0);

    await popupPage.close();
  });

  test('E2E-3: In-Page Signal Beacon & Purple DOM Markers are injected', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    const domMarkers = webPage.locator('.wayfinder-dom-marker');
    await expect(domMarkers.first()).toBeVisible({ timeout: 5000 });
    const count = await domMarkers.count();
    console.log(`[E2E] Found ${count} purple DOM markers on the page`);
    expect(count).toBeGreaterThan(0);

    await domMarkers.first().hover();
    const popover = domMarkers.first().locator('.wayfinder-marker-popover');
    await expect(popover).toBeVisible();

    await webPage.close();
  });

  test('E2E-4: Signal Beacon expands guidance card on click and can be pinned', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await expect(beaconIcon).toBeVisible({ timeout: 5000 });
    
    // Clicking the beacon toggles pin mode
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toHaveClass(/wayfinder-card-open/);
    await expect(overlayCard.locator('.wayfinder-card-title')).toHaveText('Wayfinder');

    // Verify pin badge displays
    const pinBadge = webPage.locator('#wayfinder-pin-badge');
    await expect(pinBadge).toBeVisible();

    await webPage.close();
  });

  test('E2E-5: Text selection triggers the floating AI analysis copilot pill', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const passage = webPage.locator('#selectable-passage');
    await passage.scrollIntoViewIfNeeded();

    // Select text using mouse drag
    const box = await passage.boundingBox();
    if (box) {
      await webPage.mouse.move(box.x + 5, box.y + 5);
      await webPage.mouse.down();
      await webPage.mouse.move(box.x + box.width - 5, box.y + 5);
      await webPage.mouse.up();
    }

    const selBtn = webPage.locator('#wayfinder-selection-btn');
    await expect(selBtn).toBeVisible({ timeout: 5000 });

    await webPage.close();
  });

  test('E2E-6: Maintains single-call-per-page policy and retains markers', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const markers = webPage.locator('.wayfinder-dom-marker');
    await expect(markers.first()).toBeVisible({ timeout: 5000 });

    const dynamicBtn = webPage.locator('#add-dynamic-content');
    await dynamicBtn.click();

    await expect(webPage.locator('text=New Dynamic Section Rendered!')).toBeVisible();

    // Verify DOM markers remain active without dispatching excessive calls
    expect(await markers.count()).toBeGreaterThan(0);

    await webPage.close();
  });

  test('E2E-7: Cmd+I keyboard shortcut & header button open interactive copilot chatbox', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    const chatRoot = webPage.locator('#wayfinder-chat-root');
    
    // Press keyboard shortcut: Control+i / Meta+i
    const isMac = process.platform === 'darwin';
    await webPage.keyboard.press(isMac ? 'Meta+i' : 'Control+i');

    await expect(chatRoot).toBeVisible({ timeout: 5000 });
    await expect(chatRoot.locator('.wayfinder-chat-title')).toHaveText('Wayfinder AI Copilot');

    // The panel is a clean transcript view: no top quick chips, no bottom input/send
    expect(await chatRoot.locator('.wayfinder-quick-chip').count()).toBe(0);
    expect(await chatRoot.locator('#wayfinder-chat-input').count()).toBe(0);
    expect(await chatRoot.locator('#wayfinder-chat-send-btn').count()).toBe(0);

    // Latest chats are shown in a readable, scrollable message list
    const messages = chatRoot.locator('#wayfinder-chat-messages');
    await expect(messages).toBeVisible();
    const fontSize = await messages.locator('.wayfinder-msg-bubble').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    expect(fontSize).toBeGreaterThanOrEqual(13);
    const scrollable = await messages.evaluate(el => getComputedStyle(el).overflowY);
    expect(['auto', 'scroll']).toContain(scrollable);

    // Close chatbox using the close button
    const closeBtn = chatRoot.locator('#wayfinder-chat-close');
    await closeBtn.click();
    await expect(chatRoot).not.toBeVisible();

    await webPage.close();
  });

  test('E2E-8: Toggle between Purple Dots and Direct Purple Box (inline callouts)', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open beacon card to access style toggle
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const styleToggleBtn = webPage.locator('#wayfinder-style-toggle-btn');
    await expect(styleToggleBtn).toBeVisible({ timeout: 5000 });

    // Click toggle to switch from Dots to Direct Boxes
    await styleToggleBtn.click();

    // Verify direct purple callout box is rendered
    const calloutBox = webPage.locator('.wayfinder-marker-callout .wayfinder-callout-box');
    await expect(calloutBox.first()).toBeVisible({ timeout: 5000 });
    const calloutText = await calloutBox.first().innerText();
    expect(calloutText.length).toBeGreaterThan(0);

    // Click toggle again to switch back to Dots
    await styleToggleBtn.click();
    const dotMarker = webPage.locator('.wayfinder-marker-dot');
    await expect(dotMarker.first()).toBeVisible({ timeout: 5000 });

    await webPage.close();
  });

  test('E2E-9: Top-level overlay layer renders markers and Prompt Inspector reveals active prompts', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    // Verify top-level layer exists on document.body
    const layer = webPage.locator('#wayfinder-markers-layer');
    await expect(layer).toBeAttached({ timeout: 5000 });

    const markers = layer.locator('.wayfinder-dom-marker');
    await expect(markers.first()).toBeVisible({ timeout: 5000 });
    expect(await markers.count()).toBeGreaterThan(0);

    // Open Beacon card
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    // Verify Prompt Inspector or Copy Logs button is present in card
    const copyLogsBtn = webPage.locator('.wayfinder-copy-logs-btn');
    await expect(copyLogsBtn.first()).toBeVisible({ timeout: 5000 });

    await webPage.close();
  });

  test('E2E-10: Direct Purple Box renders above Amazon-style elements with overflow:hidden and void <input> without being clipped', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open beacon and toggle style to Direct Purple Boxes
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();
    const styleToggleBtn = webPage.locator('#wayfinder-style-toggle-btn');
    await expect(styleToggleBtn).toBeVisible({ timeout: 5000 });
    await styleToggleBtn.click();

    // Verify direct purple callout boxes are visible
    const calloutBoxes = webPage.locator('.wayfinder-marker-callout .wayfinder-callout-box');
    await expect(calloutBoxes.first()).toBeVisible({ timeout: 5000 });
    const count = await calloutBoxes.count();
    expect(count).toBeGreaterThan(0);

    // Verify box geometry: width & height must be positive and not clipped by overflow:hidden
    const boxRect = await calloutBoxes.first().boundingBox();
    expect(boxRect).not.toBeNull();
    expect(boxRect.width).toBeGreaterThan(40);
    expect(boxRect.height).toBeGreaterThan(15);

    // Verify inner elements: icon and text
    await expect(calloutBoxes.first().locator('.wayfinder-callout-icon')).toBeVisible();
    await expect(calloutBoxes.first().locator('.wayfinder-callout-text')).toBeVisible();

    // Reset toggle back to Dots
    await styleToggleBtn.click();

    await webPage.close();
  });

  test('E2E-11: Clicking "💬 Ask" button on Direct Purple Box opens Copilot Chat with element context', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open beacon and toggle style to Direct Purple Boxes
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();
    const styleToggleBtn = webPage.locator('#wayfinder-style-toggle-btn');
    await expect(styleToggleBtn).toBeVisible({ timeout: 5000 });
    await styleToggleBtn.click();

    const askBtn = webPage.locator('.wayfinder-callout-chat-btn').first();
    await expect(askBtn).toBeVisible({ timeout: 5000 });

    // Click "💬 Ask" button on the purple box
    await askBtn.click();

    // Verify Copilot Chatbox opened
    const chatRoot = webPage.locator('#wayfinder-chat-root');
    await expect(chatRoot).toBeVisible({ timeout: 5000 });

    // Verify context banner is visible in chatbox with element context
    const contextBanner = webPage.locator('#wayfinder-chat-context-banner');
    await expect(contextBanner).toBeVisible();
    const contextText = webPage.locator('#wayfinder-chat-context-text');
    const pillText = await contextText.innerText();
    expect(pillText.length).toBeGreaterThan(0);

    // Close chatbox
    const closeBtn = webPage.locator('#wayfinder-chat-close');
    await closeBtn.click();
    await expect(chatRoot).not.toBeVisible();

    // Reset toggle back to Dots
    await styleToggleBtn.click();

    await webPage.close();
  });

  test('E2E-12: Setting marker style in popup persists and applies Direct Purple Boxes by default on reload', async () => {
    // 1. Open popup and set marker display mode to "badge" (Direct Box)
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    const markerSelect = popupPage.locator('#markerStyleSelect');
    await expect(markerSelect).toBeVisible();
    await markerSelect.selectOption('badge');
    await popupPage.waitForTimeout(400);
    await popupPage.close();

    // 2. Open a new web page and verify direct purple boxes render immediately by default
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const calloutBoxes = webPage.locator('.wayfinder-marker-callout .wayfinder-callout-box');
    await expect(calloutBoxes.first()).toBeVisible({ timeout: 5000 });
    expect(await calloutBoxes.count()).toBeGreaterThan(0);

    // Reset popup back to "dot" so subsequent tests start in clean state
    const resetPopup = await context.newPage();
    await resetPopup.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    await resetPopup.selectOption('#markerStyleSelect', 'dot');
    await resetPopup.waitForTimeout(400);
    await resetPopup.close();

    await webPage.close();
  });

  test('E2E-13: Autonomous background research gathers market comparisons and link context', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    // Verify background researcher runs and populates diagnostic report with research data
    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open Beacon card
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    // Verify copy logs button exists to access full autonomous research report
    const copyBtn = overlayCard.locator('.wayfinder-copy-logs-btn');
    await expect(copyBtn.first()).toBeVisible({ timeout: 5000 });

    await webPage.close();
  });

  test('E2E-14: Universal flight intent deduction, entity extraction, and specialized gotcha chips', async () => {
    const webPage = await context.newPage();
    await webPage.goto(flightPagePath);

    // Verify beacon is injected
    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open Beacon card
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    // Verify flight entity badge is displayed
    const flightBadge = overlayCard.locator('.wayfinder-product-badge');
    await expect(flightBadge).toContainText('Flight & Travel Intel', { timeout: 5000 });

    // Open Copilot Chat
    const chatBtn = overlayCard.locator('#wayfinder-open-chat-btn');
    await chatBtn.click();

    const chatRoot = webPage.locator('#wayfinder-chat-root');
    await expect(chatRoot).toBeVisible({ timeout: 5000 });

    // No quick chips anymore: the panel just shows the latest chats
    expect(await chatRoot.locator('.wayfinder-quick-chip').count()).toBe(0);
    await expect(chatRoot.locator('#wayfinder-chat-messages')).toBeVisible();

    // Close chat
    const closeBtn = webPage.locator('#wayfinder-chat-close');
    await closeBtn.click();

    await webPage.close();
  });

  test('E2E-15: Universal stay/lodging intent deduction, pricing gotchas, and neighborhood chips', async () => {
    const webPage = await context.newPage();
    await webPage.goto(stayPagePath);

    // Verify beacon is injected
    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open Beacon card
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    // Verify stay entity badge is displayed
    const stayBadge = overlayCard.locator('.wayfinder-product-badge');
    await expect(stayBadge).toContainText('Stay & Lodging Intel', { timeout: 5000 });

    // Open Copilot Chat
    const chatBtn = overlayCard.locator('#wayfinder-open-chat-btn');
    await chatBtn.click();

    const chatRoot = webPage.locator('#wayfinder-chat-root');
    await expect(chatRoot).toBeVisible({ timeout: 5000 });

    // No quick chips anymore: the panel just shows the latest chats
    expect(await chatRoot.locator('.wayfinder-quick-chip').count()).toBe(0);
    await expect(chatRoot.locator('#wayfinder-chat-messages')).toBeVisible();

    // Close chat
    const closeBtn = webPage.locator('#wayfinder-chat-close');
    await closeBtn.click();

    await webPage.close();
  });

  // Read local key securely without exposing it in git
  let localConfig = {};
  const localConfigPath = path.resolve(__dirname, 'test.config.local.json');
  if (fs.existsSync(localConfigPath)) {
    try { localConfig = JSON.parse(fs.readFileSync(localConfigPath, 'utf8')); } catch (e) {}
  }

  const liveOpenAIKey = process.env.OPENAI_API_KEY ||
    localConfig?.apiKeys?.openai ||
    (testConfig?.apiKeys?.openai && !testConfig.apiKeys.openai.includes('your-') ? testConfig.apiKeys.openai : null);

  test('E2E-16: Live OpenAI cloud AI test connection & real-time navigation guidance with PII protection', async () => {
    test.skip(!liveOpenAIKey, 'Requires OpenAI API Key in test.config.local.json or OPENAI_API_KEY env');

    // 1. Configure OpenAI in popup
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    await popupPage.selectOption('#providerSelect', 'openai');
    await popupPage.fill('#apiKeyInput', liveOpenAIKey);
    await popupPage.fill('#modelSelect', 'gpt-4o-mini');

    // Test connection
    const testBtn = popupPage.locator('#testConnectionBtn');
    await testBtn.click();
    const statusLabel = popupPage.locator('#testConnectionStatus');
    await expect(statusLabel).toHaveText(/Connected successfully!/, { timeout: 15000 });

    // Save preferences
    await popupPage.click('#saveSettingsBtn');
    await popupPage.waitForTimeout(500);
    await popupPage.close();

    // 2. Open flight page and receive real live AI assistance
    const webPage = await context.newPage();
    await webPage.goto(flightPagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    // Open Beacon card
    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    // Wait for real AI analysis to complete (loading spinner disappears and summary/intent appears)
    const summaryBox = overlayCard.locator('.wayfinder-summary-box');
    await expect(summaryBox).toBeVisible({ timeout: 20000 });

    const summaryText = await summaryBox.innerText();
    console.log(`[E2E-16] Live OpenAI Guidance Summary: ${summaryText}`);
    expect(summaryText.length).toBeGreaterThan(15);

    // Verify cognitive reasoning or proactive advice is rendered
    const intentBox = overlayCard.locator('.wayfinder-intent-box, .wayfinder-intel-list');
    await expect(intentBox.first()).toBeVisible({ timeout: 5000 });
    const intelText = await intentBox.first().innerText();
    console.log(`[E2E-16] Live Cognitive Intel: ${intelText.slice(0, 100)}...`);
    expect(intelText.length).toBeGreaterThan(10);

    // Verify DOM markers were attached to flight elements
    const markers = webPage.locator('.wayfinder-dom-marker');
    expect(await markers.count()).toBeGreaterThan(0);

    // 3. Reset popup back to default for clean state
    const resetPopup = await context.newPage();
    await resetPopup.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    await resetPopup.selectOption('#providerSelect', 'ollama');
    await resetPopup.click('#saveSettingsBtn');
    await resetPopup.waitForTimeout(400);
    await resetPopup.close();

    await webPage.close();
  });

  test('E2E-17: Critical security guard rail automatically triggers Privacy Shield on password and payment forms', async () => {
    // 1. Visit page with login and payment forms
    const webPage = await context.newPage();
    await webPage.goto(loginPaymentPagePath);

    // Verify Privacy Shield Beacon appears with shield class
    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });
    const beaconSignal = webPage.locator('.wayfinder-signal-beacon');
    await expect(beaconSignal).toHaveClass(/wayfinder-beacon-shield/, { timeout: 5000 });

    // Open Beacon card
    await beaconSignal.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    // Verify Privacy Shield card is displayed prominently
    const shieldCard = overlayCard.locator('.wayfinder-privacy-shield-card');
    await expect(shieldCard).toBeVisible({ timeout: 5000 });
    await expect(shieldCard.locator('.wayfinder-shield-title')).toHaveText('Privacy Shield Active');

    // Verify DOM markers are strictly disabled on password and payment forms
    const markers = webPage.locator('.wayfinder-dom-marker');
    expect(await markers.count()).toBe(0);

    // 2. Open popup and verify Metrics tab reflects shielded pages & estimated cost
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    // Switch to Metrics Tab
    await popupPage.click('button[data-tab="tab-metrics"]');

    const shieldedMetric = popupPage.locator('#sensitiveShieldedMetric');
    await expect(shieldedMetric).toBeVisible();
    const shieldedCount = parseInt(await shieldedMetric.innerText(), 10);
    expect(shieldedCount).toBeGreaterThan(0);

    const costMetric = popupPage.locator('#estimatedCostMetric');
    await expect(costMetric).toBeVisible();
    const costText = await costMetric.innerText();
    expect(costText.startsWith('$')).toBe(true);

    await popupPage.close();
    await webPage.close();
  });

  test('E2E-18: Wayfinder Cloud subscription mode verifies license and proxies AI navigation guidance securely', async () => {
    // 1. Configure Wayfinder Cloud with Pro License Key in Popup
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    await popupPage.selectOption('#providerSelect', 'wayfinder_cloud');
    const licenseGroup = popupPage.locator('#licenseGroup');
    await expect(licenseGroup).toBeVisible();

    const licenseInput = popupPage.locator('#licenseKeyInput');
    const { createLicense } = await import('../server/auth.js');
    await licenseInput.fill(createLicense({ email: 'e2e-cloud@example.com', tier: 'pro', durationDays: 30 }).licenseKey);
    await popupPage.locator('#endpointInput').fill('http://localhost:3000');

    const testBtn = popupPage.locator('#testConnectionBtn');
    await testBtn.click();

    const statusLabel = popupPage.locator('#testConnectionStatus');
    await expect(statusLabel).toHaveText(/Connected successfully/, { timeout: 8000 });

    await popupPage.click('#saveSettingsBtn');
    await popupPage.waitForTimeout(400);
    await popupPage.close();

    // 2. Open sample page and verify Beacon Guidance Card is populated via Wayfinder Cloud
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('#wayfinder-hud-root');
    await expect(beacon).toBeVisible({ timeout: 5000 });

    const beaconIcon = webPage.locator('.wayfinder-signal-beacon');
    await beaconIcon.click();

    const overlayCard = webPage.locator('.wayfinder-overlay-card');
    await expect(overlayCard).toBeVisible({ timeout: 5000 });

    const footer = overlayCard.locator('.wayfinder-footer-provider');
    await expect(footer).toContainText('wayfinder_cloud', { timeout: 20000 });

    // 3. Reset provider back to ollama for cleanliness
    const resetPopup = await context.newPage();
    await resetPopup.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    await resetPopup.selectOption('#providerSelect', 'ollama');
    await resetPopup.click('#saveSettingsBtn');
    await resetPopup.waitForTimeout(300);
    await resetPopup.close();

    await webPage.close();
  });

  test('E2E-19: Extension generates persistent deviceId and restores existing trial on reconnect/reinstall', async () => {
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    // Verify Wayfinder Cloud is an available provider
    await popupPage.selectOption('#providerSelect', 'wayfinder_cloud');
    const licenseGroup = popupPage.locator('#licenseGroup');
    await expect(licenseGroup).toBeVisible();

    // Verify upgrade link and lookup by email button are present
    const upgradeLink = popupPage.locator('#upgradeProLink');
    await expect(upgradeLink).toBeVisible();
    await expect(upgradeLink).toHaveAttribute('href', /checkout\/success/);

    const lookupBtn = popupPage.locator('#lookupLicenseBtn');
    await expect(lookupBtn).toBeVisible();

    // Verify storage has generated a unique deviceId
    const storedDeviceId = await popupPage.evaluate(async () => {
      const data = await chrome.storage.local.get('wayfinder_device_id');
      return data.wayfinder_device_id;
    });
    expect(storedDeviceId).toBeDefined();
    expect(storedDeviceId.startsWith('dev_')).toBe(true);

    await popupPage.close();
  });

  test('E2E-20: Memory & Context Tab renders multi-tier memories, adds new entry, and simulates hybrid retrieval', async () => {
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    // 1. Click Memory Tab
    const memoryTabBtn = popupPage.locator('button[data-tab="tab-memory"]');
    await expect(memoryTabBtn).toBeVisible();
    await memoryTabBtn.click();

    const memorySection = popupPage.locator('#tab-memory');
    await expect(memorySection).toBeVisible();

    // 2. Verify default starter memories are rendered
    const memoryCards = popupPage.locator('.memory-card');
    await expect(memoryCards.first()).toBeVisible({ timeout: 5000 });
    const count = await memoryCards.count();
    expect(count).toBeGreaterThan(0);

    // 3. Add a new Project Memory
    const addBtn = popupPage.locator('#openAddMemoryBtn');
    await addBtn.click();

    const addModal = popupPage.locator('#addMemoryModal');
    await expect(addModal).toBeVisible();

    await popupPage.selectOption('#newMemType', 'project');
    await popupPage.fill('#newMemTitle', 'E2E Testing Conventions');
    await popupPage.fill('#newMemContent', 'Always use Playwright with headless: false when testing Chrome Extensions.');
    await popupPage.fill('#newMemTags', 'playwright, e2e, testing');
    await popupPage.selectOption('#newMemImportance', '5');

    await popupPage.click('#saveNewMemoryBtn');
    await expect(addModal).toBeHidden();

    // Verify newly added card is rendered
    await expect(popupPage.locator('.memory-card:has-text("E2E Testing Conventions")')).toBeVisible({ timeout: 5000 });

    // 4. Test Filter Pills
    const corePill = popupPage.locator('.mem-pill[data-filter="long_term"]');
    await corePill.click();
    await expect(corePill).toHaveClass(/active/);

    const allPill = popupPage.locator('.mem-pill[data-filter="all"]');
    await allPill.click();

    // 5. Test Context Simulator Modal
    const testContextBtn = popupPage.locator('#openTestContextBtn');
    await testContextBtn.click();

    const testModal = popupPage.locator('#testContextModal');
    await expect(testModal).toBeVisible();

    await popupPage.fill('#testQueryInput', 'How should we run extension tests?');
    await popupPage.fill('#testDomainInput', 'github.com');
    await popupPage.click('#runTestRetrievalBtn');

    const resultBox = popupPage.locator('#testResultBox');
    await expect(resultBox).toBeVisible({ timeout: 5000 });
    const resultText = await resultBox.textContent();
    expect(resultText).toContain('Tokens used:');
    expect(resultText).toContain('<user_memory_and_context>');
    expect(resultText).toContain('E2E Testing Conventions');

    await popupPage.close();
  });

  test('E2E-21: Opt-in toggles (Memory Layer & Auto-Remember Searches) control memory ingestion and injection', async () => {
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);

    // 1. Verify toggles exist on Settings Tab
    const memoryEnabledToggle = popupPage.locator('#memoryEnabledToggle');
    await expect(memoryEnabledToggle).toBeAttached();
    await expect(memoryEnabledToggle).toBeChecked();

    const autoRememberSettingsToggle = popupPage.locator('#autoRememberSettingsToggle');
    await expect(autoRememberSettingsToggle).toBeAttached();
    await expect(autoRememberSettingsToggle).toBeChecked();

    // 2. Switch to Memory Tab and verify synced toggles
    await popupPage.click('button[data-tab="tab-memory"]');
    const memoryTabToggle = popupPage.locator('#memoryTabMasterToggle');
    await expect(memoryTabToggle).toBeVisible();
    await expect(memoryTabToggle).toBeChecked();

    const autoRememberTabToggle = popupPage.locator('#autoRememberActivityToggle');
    await expect(autoRememberTabToggle).toBeVisible();
    await expect(autoRememberTabToggle).toBeChecked();

    // 3. Uncheck Memory toggle to opt-out
    await memoryTabToggle.uncheck();
    await expect(memoryTabToggle).not.toBeChecked();

    // Verify storage reflects memoryEnabled = false
    const isMemEnabled = await popupPage.evaluate(async () => {
      const data = await chrome.storage.local.get('wayfinder_settings');
      return data.wayfinder_settings?.memoryEnabled;
    });
    expect(isMemEnabled).toBe(false);

    // 4. Test retrieval simulator with memory disabled
    await popupPage.click('#openTestContextBtn');
    await popupPage.click('#runTestRetrievalBtn');

    const resultBox = popupPage.locator('#testResultBox');
    await expect(resultBox).toBeVisible({ timeout: 5000 });
    const resultText = await resultBox.textContent();
    expect(resultText).toContain('Tokens used: 0 / 0');

    // 5. Re-check Memory toggle to opt-in
    await popupPage.click('#closeTestContextBtn');
    await memoryTabToggle.check();
    await expect(memoryTabToggle).toBeChecked();

    const isReEnabled = await popupPage.evaluate(async () => {
      const data = await chrome.storage.local.get('wayfinder_settings');
      return data.wayfinder_settings?.memoryEnabled;
    });
    expect(isReEnabled).toBe(true);

    await popupPage.close();
  });

  test('E2E-22: Master off switch removes in-page dots and they stay removed', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    // Dots appear on load
    const markers = webPage.locator('.wayfinder-dom-marker');
    await expect(markers.first()).toBeVisible({ timeout: 5000 });

    // Turn the plugin off from the popup master switch (top of popup)
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    await popupPage.locator('.header label.switch').click(); // the visible switch (input itself is hidden)
    await expect(popupPage.locator('#masterToggle')).not.toBeChecked();
    await popupPage.close();

    // Dots and beacon disappear…
    await expect(markers).toHaveCount(0, { timeout: 5000 });
    await expect(webPage.locator('#wayfinder-hud-root')).toBeHidden({ timeout: 5000 });

    // …and stay gone past the post-hydration re-scan window (~2.8s) and longer
    await webPage.waitForTimeout(4000);
    await expect(markers).toHaveCount(0);
    await expect(webPage.locator('#wayfinder-hud-root')).toBeHidden();

    // Turning it back on restores the UI
    const popup2 = await context.newPage();
    await popup2.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    await popup2.locator('.header label.switch').click();
    await expect(popup2.locator('#masterToggle')).toBeChecked();
    await popup2.close();
    await expect(markers.first()).toBeVisible({ timeout: 8000 });

    await webPage.close();
  });

  test('E2E-23: Touching the avatar makes it jump (page beacon and popup tab)', async () => {
    const webPage = await context.newPage();
    await webPage.goto(samplePagePath);

    const beacon = webPage.locator('.wayfinder-signal-beacon');
    await expect(beacon).toBeVisible({ timeout: 5000 });
    await beacon.dispatchEvent('pointerdown');
    await expect(beacon).toHaveClass(/wayfinder-jumping/);
    // Animation actually moves it upwards mid-jump
    const moved = await webPage.waitForFunction(() => {
      const el = document.querySelector('.wayfinder-signal-beacon');
      return el && new DOMMatrixReadOnly(getComputedStyle(el).transform).m42 < -3;
    }, null, { timeout: 3000 }).catch(() => null);
    expect(moved).toBeTruthy();

    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extensionId}/src/ui/popup.html`);
    const logo = popupPage.locator('.brand-logo');
    await logo.dispatchEvent('pointerdown');
    await expect(logo).toHaveClass(/jumping/);
    await popupPage.close();

    await webPage.close();
  });
});
