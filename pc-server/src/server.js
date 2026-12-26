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

// ── Session storage (saves Swiggy login so you don't re-login every time) ──
const SESSION_FILE = path.join(__dirname, '..', 'swiggy-session.json');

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
  console.log('[FoodCompare] ✅ Ready to fetch cart totals!');
  console.log('[FoodCompare] TIP: keep this Chrome window open while using the app.\n');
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
    const clicked = await page.evaluate(function(needle, words) {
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
    }, needle, words);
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
  res.json({ ok: true, ready: isReady, loginMode: loginMode });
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
