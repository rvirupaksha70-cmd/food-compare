/**
 * FoodCompare PC Server
 * Opens Swiggy in a real browser, logs in with your account,
 * searches dishes, adds to cart, applies best coupon, returns real cart total.
 *
 * Run: node src/server.js
 * Then open the URL shown on your iPhone.
 */

const express    = require('express');
const cors       = require('cors');
const { chromium } = require('playwright');
const { spawn }  = require('child_process');
const path       = require('path');
const fs         = require('fs');

const app  = express();
const PORT = 3333;

app.use(cors({ origin: '*' }));
app.use(express.json());

// ── Session storage (saves logins so you don't re-login every time) ──
const SESSION_FILE        = path.join(__dirname, '..', 'swiggy-session.json');
const ZOMATO_SESSION_FILE = path.join(__dirname, '..', 'zomato-session.json');
let zomatoContext = null;
let zomatoReady   = false;

let browser   = null;
let context   = null;
let isReady   = false;
let loginMode = false; // true while waiting for user to log in

// ── Launch browser ──────────────────────────────────────────────────────────
async function launchBrowser() {
  console.log('\n[FoodCompare] Starting browser...');

  // Load saved session if available
  const sessionExists = fs.existsSync(SESSION_FILE);
  const contextOptions = {
    viewport: { width: 390, height: 844 },  // iPhone 14 size
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    geolocation: { latitude: 17.3850, longitude: 78.4867 },  // default (updated per request)
    permissions: ['geolocation'],
  };

  browser = await chromium.launch({
    headless: false,  // visible so user can log in
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });

  if (sessionExists) {
    console.log('[FoodCompare] Loading saved Swiggy session...');
    context = await browser.newContext({
      ...contextOptions,
      storageState: SESSION_FILE,
    });
  } else {
    context = await browser.newContext(contextOptions);
  }

  // Open Swiggy once and leave the window open for the user to log in
  const page = await context.newPage();
  await page.goto('https://www.swiggy.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  // Check if logged in via cookies (don't touch the page itself)
  const hasSession = async () => {
    const cookies = await context.cookies('https://www.swiggy.com');
    return cookies.some(c => c.name === '_session_tid' || c.name === 'sessionid' || c.name === 'sid');
  };

  if (await hasSession()) {
    console.log('[FoodCompare] ✅ Swiggy session already active!');
  } else {
    console.log('\n[FoodCompare] ⚡ Swiggy window is open — please LOG IN with your phone number.');
    console.log('[FoodCompare] Type your number, enter OTP. This window stays open — take your time.');
    console.log('[FoodCompare] Waiting up to 10 minutes for login...\n');
    loginMode = true;
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 3000));
      try {
        if (await hasSession()) {
          await context.storageState({ path: SESSION_FILE });
          console.log('[FoodCompare] ✅ Login detected! Session saved to swiggy-session.json');
          loginMode = false;
          break;
        }
      } catch (e) { /* page may be navigating — keep waiting */ }
    }
    if (loginMode) console.log('[FoodCompare] ⚠️ No login detected yet — server continues anyway.');
  }

  // Keep the Swiggy window open so user can still log in later if needed
  isReady = true;
  loginMode = false;
  console.log('[FoodCompare] ✅ Swiggy ready!');

  // ── Zomato context + login ──
  try {
    await launchZomato(contextOptions);
  } catch (e) {
    console.log('[FoodCompare] ⚠️ Zomato setup failed: ' + e.message + ' — Swiggy still works.');
  }

  console.log('[FoodCompare] TIP: keep this Chrome window open while using the app.\n');
}

async function launchZomato(contextOptions) {
  console.log('\n[FoodCompare] Setting up Zomato...');
  const sessionExists = fs.existsSync(ZOMATO_SESSION_FILE);
  zomatoContext = await browser.newContext({
    ...contextOptions,
    ...(sessionExists ? { storageState: ZOMATO_SESSION_FILE } : {}),
  });
  const page = await zomatoContext.newPage();
  await page.goto('https://www.zomato.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  const hasZomatoSession = async () => {
    const cookies = await zomatoContext.cookies('https://www.zomato.com');
    // Zomato sets 'jwt' / 'fbtrack' / session cookies when logged in
    return cookies.some(c => c.name === 'jwt' || c.name === 'PHPSESSID' || c.name === 'zomato_login' || c.name === '_zomato_session');
  };

  if (await hasZomatoSession()) {
    console.log('[FoodCompare] ✅ Zomato session already active!');
    zomatoReady = true;
    return;
  }

  console.log('[FoodCompare] ⚡ Zomato window is open — please LOG IN (Google or phone number).');
  console.log('[FoodCompare] Waiting up to 10 minutes for Zomato login...');
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      if (await hasZomatoSession()) {
        await zomatoContext.storageState({ path: ZOMATO_SESSION_FILE });
        console.log('[FoodCompare] ✅ Zomato login detected! Session saved.');
        zomatoReady = true;
        return;
      }
    } catch (e) {}
  }
  console.log('[FoodCompare] ⚠️ No Zomato login detected — Zomato prices will be limited.');
  zomatoReady = true; // still try without login (public prices work)
}

// ── ZOMATO SEARCH: dish near location → list of {dishName,restaurant,price,rating,link} ──
async function zomatoSearch(dishName, lat, lng) {
  const page = await zomatoContext.newPage();
  try {
    await zomatoContext.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });
    // Zomato search URL (dishes tab). City slug is derived from GPS server-side via cookie.
    await page.goto('https://www.zomato.com/search?q=' + encodeURIComponent(dishName) + '&type=item',
      { waitUntil: 'domcontentloaded', timeout: 40000 });
    await page.waitForTimeout(4000);

    const results = await page.evaluate(function() {
      const out = [];
      // Zomato dish cards link to restaurant pages; find anchors containing a price
      const anchors = Array.from(document.querySelectorAll('a[href*="/order"], a[href*="zomato.com/"]'));
      const seen = new Set();
      for (const a of anchors) {
        const card = a.closest('div[class*="sc-"], div');
        if (!card) continue;
        const text = (card.innerText || '').replace(/\s+/g, ' ').trim();
        const m = text.match(/₹\s*(\d+)/);
        if (!m) continue;
        const price = parseInt(m[1], 10);
        // heuristics: first line = dish name, find restaurant-ish line
        const lines = (card.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
        const dish = lines[0] || '';
        let rest = lines.find(l => l.length > 2 && l !== dish && !/₹|★|min|km/.test(l)) || '';
        const rate = (text.match(/(\d\.\d)★?/) || [])[1] || null;
        const key = dish + '|' + rest;
        if (seen.has(key) || !dish) continue;
        seen.add(key);
        out.push({ dishName: dish, restaurant: rest, itemPrice: price, rating: rate, link: a.href });
      }
      return out.slice(0, 30);
    });
    return results;
  } finally { await page.close(); }
}

// ── OFFERS: scrape Swiggy + Zomato offer pages near the user ───────────────
async function scrapeOffersPage(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40000 });
  await page.waitForTimeout(5000);
  // Scroll to load lazy content
  for (let i = 0; i < 6; i++) { await page.evaluate(() => window.scrollBy(0, 900)); await page.waitForTimeout(500); }
  return await page.evaluate(function() {
    const out = [];
    const seen = new Set();
    const nodes = Array.from(document.querySelectorAll('a,div,section,li'));
    for (const el of nodes) {
      const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (t.length < 8 || t.length > 220) continue;
      // Look for offer-like text: % OFF, FLAT ₹, coupon/code words
      if (!/(\d+\s*%\s*off|flat\s*₹|free\s*delivery|\bcode[:\s]*[A-Z0-9]+|use\s*code|save\s*₹|get\s*₹|buy\s*1\s*get\s*1)/i.test(t)) continue;
      // Avoid mega containers — only take reasonably small cards
      if (el.children.length > 15) continue;
      const a = el.closest('a') || el.querySelector('a');
      const link = a ? a.href : '';
      const key = t.substring(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      const codeM = t.match(/\b(?:code|use)\s*[:\-]?\s*([A-Z][A-Z0-9]{3,})/);
      out.push({ title: t, code: codeM ? codeM[1] : null, link });
    }
    return out.slice(0, 40);
  });
}

app.get('/offers', async function(req, res) {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: 'lat, lng required' });
  const offers = { swiggy: [], zomato: [] };
  if (isReady && context) {
    try {
      await context.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });
      const p = await context.newPage();
      try { offers.swiggy = await scrapeOffersPage(p, 'https://www.swiggy.com/offers-near-me'); }
      finally { await p.close(); }
    } catch (e) { console.error('swiggy offers:', e.message); }
  }
  if (zomatoReady && zomatoContext) {
    try {
      await zomatoContext.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });
      const p = await zomatoContext.newPage();
      try { offers.zomato = await scrapeOffersPage(p, 'https://www.zomato.com/offers'); }
      finally { await p.close(); }
    } catch (e) { console.error('zomato offers:', e.message); }
  }
  res.json(offers);
});

// ── ZOMATO CART TOTAL: open restaurant link, add dish, read checkout total ──
async function zomatoCartTotal(dishName, lat, lng, link) {
  const page = await zomatoContext.newPage();
  try {
    await zomatoContext.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });
    await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await page.waitForTimeout(4000);

    // Find dish and click ADD
    const needle = dishName.toLowerCase();
    const words  = needle.split(' ').filter(w => w.length > 2);
    let added = false;
    for (let s = 0; s < 30 && !added; s++) {
      added = await page.evaluate(function(args) {
        const needle = args.needle, words = args.words;
        const norm = t => (t||'').toLowerCase().replace(/\s+/g,' ').trim();
        const all = Array.from(document.querySelectorAll('div,section,li'));
        for (const el of all) {
          const txt = norm(el.innerText);
          if (!txt.includes(needle) && !words.every(w => txt.includes(w))) continue;
          const btns = el.querySelectorAll('button, [role="button"], div');
          for (const b of btns) {
            const bt = norm(b.innerText);
            if (/^add/.test(bt) || bt === 'add +') {
              const r = b.getBoundingClientRect();
              if (r.width && r.height) { b.click(); return true; }
            }
          }
        }
        return false;
      }, { needle: needle, words: words });
      if (!added) { await page.evaluate(() => window.scrollBy(0, 800)); await page.waitForTimeout(600); }
    }
    if (!added) throw new Error('Dish not found on Zomato menu: ' + dishName);

    await page.waitForTimeout(1500);
    // Open cart
    await page.goto('https://www.zomato.com/cart', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2500);
    // Sometimes cart is a right-side panel — look for "View Cart"
    await page.evaluate(function() {
      const btn = Array.from(document.querySelectorAll('div,button,a')).find(b => /view cart/i.test(b.textContent||'') && b.getBoundingClientRect().width);
      if (btn) btn.click();
    });
    await page.waitForTimeout(2000);

    const totals = await page.evaluate(function() {
      function pick(labelRe) {
        const els = Array.from(document.querySelectorAll('div,span,p,td'));
        for (const el of els) {
          const t = (el.textContent||'').trim();
          if (t.length > 90 || !labelRe.test(t)) continue;
          const scope = (el.parentElement && el.parentElement.textContent) || t;
          const m = scope.match(/₹\s*([\d,]+(?:\.\d+)?)/);
          if (m) return parseFloat(m[1].replace(/,/g,''));
        }
        return 0;
      }
      const itemTotal   = pick(/item\s*total/i) || pick(/sub\s*total/i);
      const deliveryFee = pick(/delivery\s*(fee|charge)/i);
      const platformFee = pick(/platform\s*fee/i);
      const taxes       = pick(/(gst|taxes|govt)/i);
      const total       = pick(/to\s*pay/i) || pick(/grand\s*total/i) || pick(/total\s*bill/i) || pick(/total/i);
      return { total, itemTotal, deliveryFee, platformFee, taxes };
    });

    return totals;
  } finally { await page.close(); }
}

// ── SEARCH + CART TOTAL ─────────────────────────────────────────────────────
// Returns: { dishName, restaurant, itemPrice, deliveryFee, bestCoupon, couponDiscount, totalPayable, rating, deliveryMins }
async function getCartTotal(dishName, restaurantName, lat, lng, link) {
  if (!isReady) throw new Error('Server not ready yet — please wait and retry in a few seconds');

  const page = await context.newPage();
  try {
    // Set location
    await context.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });

    if (link) {
      // Go DIRECTLY to the restaurant menu page — most reliable path
      await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } else {
      // Fallback: use Swiggy search (may not find it)
      const searchUrl = 'https://www.swiggy.com/search?query=' + encodeURIComponent(restaurantName || dishName);
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2000);
      const restCard = await findRestaurantCard(page, restaurantName || dishName);
      if (!restCard) throw new Error('Restaurant not found: ' + (restaurantName || dishName));
      await restCard.click();
    }
    await page.waitForTimeout(4000); // let menu render

    // Find and add the dish
    const dishAdded = await findAndAddDish(page, dishName);
    if (!dishAdded) throw new Error('Dish not found in menu: ' + dishName);

    await page.waitForTimeout(1500);

    // Open cart
    await openCart(page);
    await page.waitForTimeout(2000);

    // Get cart details before coupon
    const cartBefore = await getCartDetails(page);

    // Try to apply best coupon
    const couponResult = await applyBestCoupon(page);
    await page.waitForTimeout(1500);

    // Get cart details after coupon
    const cartAfter = await getCartDetails(page);

    // Save session after successful use
    await context.storageState({ path: SESSION_FILE });

    return {
      dishName       : dishName,
      restaurant     : restaurantName,
      itemPrice      : cartBefore.itemTotal || 0,
      deliveryFee    : cartAfter.deliveryFee || 0,
      platformFee    : cartAfter.platformFee || 0,
      taxes          : cartAfter.taxes || 0,
      bestCoupon     : couponResult.code || null,
      couponDiscount : couponResult.discount || 0,
      totalPayable   : cartAfter.total || cartBefore.total || 0,
      totalBeforeCoupon: cartBefore.total || 0,
    };
  } finally {
    // Clear cart and close page
    try { await clearCart(page); } catch(e) {}
    await page.close();
  }
}

async function findRestaurantCard(page, restaurantName) {
  // Try to find restaurant by name in search results
  const cards = await page.$$('[data-testid="restaurant-item"], [class*="RestaurantList"], [class*="restaurant-item"]');
  for (const card of cards) {
    const name = await card.evaluate(function(el) { return el.textContent; });
    if (name.toLowerCase().includes(restaurantName.toLowerCase())) return card;
  }
  // Fallback: any visible restaurant card
  return cards[0] || null;
}

async function findAndAddDish(page, dishName) {
  const needle = dishName.toLowerCase();
  const words  = needle.split(' ').filter(function(w){ return w.length > 2; });

  // Scroll through the page clicking any visible ADD button for our dish
  for (let scroll = 0; scroll < 30; scroll++) {
    const clicked = await page.evaluate(function(args) {
      const needle = args.needle, words = args.words;
      const norm = function(t){ return (t||'').toLowerCase().replace(/\s+/g,' ').trim(); };
      // Walk all elements; find smallest element that contains dish name + an ADD button
      const all = Array.from(document.querySelectorAll('div,li,section'));
      for (const el of all) {
        const txt = norm(el.textContent);
        if (!txt.includes(needle) && !words.every(function(w){ return txt.includes(w); })) continue;
        // find a button-ish ADD inside
        const btns = el.querySelectorAll('button, [role="button"], div');
        for (const b of btns) {
          const bt = norm(b.textContent);
          if (bt === 'add' || bt === 'add +' || bt === 'add+') {
            const r = b.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) { b.click(); return true; }
          }
        }
      }
      return false;
    }, { needle: needle, words: words });
    if (clicked) {
      await page.waitForTimeout(800);
      // Customisation popup? click first variant + confirm
      await page.evaluate(function() {
        const radios = document.querySelectorAll('[class*="custom"] input[type="radio"], [class*="variant"] input[type="radio"]');
        if (radios[0]) radios[0].click();
        const confBtns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const conf = confBtns.find(b => /add item|continue|confirm|add to cart/i.test(b.textContent||''));
        if (conf) conf.click();
      });
      return true;
    }
    // Not found yet — scroll down to load more menu items
    await page.evaluate(function(){ window.scrollBy(0, 800); });
    await page.waitForTimeout(600);
  }
  return false;
}

async function openCart(page) {
  // Go straight to checkout — most reliable
  await page.goto('https://www.swiggy.com/checkout', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2500);
}

async function getCartDetails(page) {
  return await page.evaluate(function() {
    function pick(labelRe) {
      // Find any element whose text matches label, then read a ₹ number nearby
      const els = Array.from(document.querySelectorAll('div,span,td,li'));
      for (const el of els) {
        const t = (el.textContent||'').trim();
        if (t.length > 80) continue;
        if (!labelRe.test(t)) continue;
        // number within same element or its parent
        const scope = (el.parentElement && el.parentElement.textContent) || t;
        const m = scope.match(/₹\s*([\d,]+(?:\.\d+)?)/);
        if (m) return parseFloat(m[1].replace(/,/g,''));
      }
      return 0;
    }
    const itemTotal   = pick(/item\s*total/i);
    const deliveryFee = pick(/delivery\s*(fee|charge)/i);
    const platformFee = pick(/platform\s*fee/i);
    const taxes       = pick(/(gst|taxes|charges)/i) || pick(/gst/i);
    const total       = pick(/to\s*pay/i) || pick(/grand\s*total/i) || pick(/bill\s*total/i) || pick(/total/i);
    return { total, itemTotal, deliveryFee, platformFee, taxes };
  });
}

async function applyBestCoupon(page) {
  try {
    // Click "Apply Coupon" button
    const couponBtn = await page.$('[class*="ApplyCoupon"], [class*="apply-coupon"], button:has-text("coupon"), button:has-text("Coupon")');
    if (!couponBtn) return { code: null, discount: 0 };
    await couponBtn.click();
    await page.waitForTimeout(1500);

    // Get list of available coupons
    const coupons = await page.$$('[class*="CouponItem"], [class*="coupon-item"], [data-testid="coupon"]');
    if (!coupons.length) return { code: null, discount: 0 };

    // Try each coupon, pick the best one (biggest discount)
    let bestCode = null, bestDiscount = 0;

    for (const coupon of coupons.slice(0, 5)) {
      // Get discount amount shown on coupon
      const discountText = await coupon.evaluate(function(el) {
        var d = el.querySelector('[class*="discount"], [class*="Discount"], [class*="savings"]');
        return d ? d.textContent : '';
      });
      const discount = parseFloat(discountText.replace(/[^0-9.]/g, '')) || 0;

      // Apply this coupon
      const applyBtn = await coupon.$('button');
      if (applyBtn) {
        await applyBtn.click();
        await page.waitForTimeout(1000);

        // Check if applied successfully
        const applied = await page.evaluate(function() {
          return !!document.querySelector('[class*="CouponApplied"], [class*="coupon-applied"]');
        });

        if (applied) {
          const code = await coupon.evaluate(function(el) {
            var c = el.querySelector('[class*="code"], [class*="Code"]');
            return c ? c.textContent.trim() : '';
          });
          if (discount > bestDiscount) { bestCode = code; bestDiscount = discount; }
          // If not best, unapply
          if (discount <= bestDiscount && bestCode !== code) {
            const removeBtn = await page.$('[class*="RemoveCoupon"], [class*="remove-coupon"]');
            if (removeBtn) await removeBtn.click();
          } else {
            bestCode = code; bestDiscount = discount;
            break; // keep this one
          }
        }
      }
    }

    return { code: bestCode, discount: bestDiscount };
  } catch (e) {
    return { code: null, discount: 0 };
  }
}

async function clearCart(page) {
  // Navigate away clears cart context — actual cart clearing needs explicit action
  await page.goto('https://www.swiggy.com/', { waitUntil: 'domcontentloaded', timeout: 15000 });
}

// ── API ROUTES ───────────────────────────────────────────────────────────────

app.get('/health', function(req, res) {
  res.json({ ok: true, ready: isReady, zomatoReady: !!zomatoReady, loginMode: loginMode });
});

// ── Cloudflare quick tunnel (trycloudflare.com — free, no password page) ─────
function startTunnel(port) {
  console.log('[FoodCompare] Starting Cloudflare tunnel (no password needed)...');
  // cloudflared binary via npx
  const proc = spawn('npx', ['-y', 'cloudflared', 'tunnel', '--url', 'http://localhost:' + port], {
    shell: true,
  });
  let urlFound = false;
  const onData = (buf) => {
    const text = buf.toString();
    // cloudflared prints the public URL like https://something.trycloudflare.com
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !urlFound) {
      urlFound = true;
      const publicUrl = m[0];
      console.log('\n╔══════════════════════════════════════════╗');
      console.log('║  ✅ iPhone can now reach this PC!         ║');
      console.log('║  Public URL: ' + publicUrl.padEnd(28) + '  ║');
      console.log('╚══════════════════════════════════════════╝\n');
      console.log('>> Paste this URL in the app PC server box <<');
      console.log('URL: ' + publicUrl + '\n');
      fs.writeFileSync(path.join(__dirname, '..', 'my-pc-url.txt'), publicUrl);
      console.log('(Also saved to pc-server/my-pc-url.txt)\n');
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData); // cloudflared logs to stderr
  proc.on('exit', (code) => {
    if (!urlFound) {
      console.log('[FoodCompare] ⚠️ Tunnel failed to start (exit ' + code + ').');
      console.log('[FoodCompare] Alternative: run "npx -y cloudflared tunnel --url http://localhost:' + port + '" manually and paste the https://*.trycloudflare.com URL in the app.');
    }
  });
}

app.get('/cart-total', async function(req, res) {
  const { dish, restaurant, lat, lng, link } = req.query;
  if (!dish || !lat || !lng)
    return res.status(400).json({ error: 'dish, lat, lng required' });
  if (!isReady)
    return res.status(503).json({ error: loginMode ? 'Waiting for Swiggy login — please log in in the browser window on your PC' : 'Server starting — retry in a few seconds' });

  try {
    const result = await getCartTotal(dish, restaurant, lat, lng, link);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── ZOMATO endpoints ─────────────────────────────────────────────────────────
// ── BATCH CART TOTALS: real payable for many items in one call ──────────────
// GET /cart-totals?lat=..&lng=..&items=[{dish,restaurant,link}]
app.get('/cart-totals', async function(req, res) {
  const { lat, lng } = req.query;
  let items = [];
  try { items = JSON.parse(req.query.items || '[]'); } catch(e) {}
  if (!lat || !lng || !items.length)
    return res.status(400).json({ error: 'lat, lng, items required' });
  if (!isReady) return res.status(503).json({ error: 'Server not ready' });
  if (items.length > 10) items = items.slice(0, 10); // cap for speed

  await context.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });
  const results = [];
  const page = await context.newPage();
  try {
    for (const it of items) {
      const entry = { dish: it.dish, restaurant: it.restaurant, link: it.link, totalPayable: null, error: null };
      try {
        if (!it.link) throw new Error('no link');
        await page.goto(it.link, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3500);
        const added = await findAndAddDish(page, it.dish);
        if (!added) throw new Error('dish not found in menu');
        await page.waitForTimeout(1200);
        await page.goto('https://www.swiggy.com/checkout', { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForTimeout(2500);
        const details = await getCartDetails(page);
        entry.totalPayable   = details.total || null;
        entry.deliveryFee    = details.deliveryFee || 0;
        entry.platformFee    = details.platformFee || 0;
        entry.taxes          = details.taxes || 0;
        if (!entry.totalPayable) entry.error = 'could not read checkout total';
      } catch (e) { entry.error = e.message; }
      results.push(entry);
    }
  } finally { await page.close(); }
  res.json({ results });
});

app.get('/zomato-search', async function(req, res) {
  const { dish, lat, lng } = req.query;
  if (!dish || !lat || !lng) return res.status(400).json({ error: 'dish, lat, lng required' });
  if (!zomatoReady) return res.status(503).json({ error: 'Zomato not ready yet — log into Zomato in the PC browser first' });
  try {
    res.json({ results: await zomatoSearch(dish, lat, lng) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/zomato-cart-total', async function(req, res) {
  const { dish, lat, lng, link } = req.query;
  if (!dish || !lat || !lng || !link) return res.status(400).json({ error: 'dish, lat, lng, link required' });
  if (!zomatoReady) return res.status(503).json({ error: 'Zomato not ready yet' });
  try {
    res.json(await zomatoCartTotal(dish, lat, lng, link));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── START ────────────────────────────────────────────────────────────────────
app.listen(PORT, async function() {
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║   🍽  FoodCompare PC Server               ║');
  console.log('╚══════════════════════════════════════════╝\n');
  console.log('Local address: http://localhost:' + PORT);

  // Start a Cloudflare quick-tunnel (free, no account, no password page)
  startTunnel(PORT);

  // Launch browser and log in
  try {
    await launchBrowser();
  } catch (e) {
    console.error('[FoodCompare] Browser error:', e.message);
  }
});
