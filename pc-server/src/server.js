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
async function getCartTotal(dishName, restaurantName, lat, lng) {
  if (!isReady) throw new Error('Server not ready yet — please wait and retry in a few seconds');

  const page = await context.newPage();
  try {
    // Set location
    await context.setGeolocation({ latitude: parseFloat(lat), longitude: parseFloat(lng) });

    // Go to restaurant page via search
    const searchUrl = 'https://www.swiggy.com/search?query=' + encodeURIComponent(dishName);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);

    // Find the right restaurant card
    const restCard = await findRestaurantCard(page, restaurantName);
    if (!restCard) throw new Error('Restaurant not found: ' + restaurantName);

    // Click on restaurant
    await restCard.click();
    await page.waitForTimeout(3000);

    // Find and click the dish
    const dishAdded = await findAndAddDish(page, dishName);
    if (!dishAdded) throw new Error('Dish not found: ' + dishName);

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
  // Search for dish on menu page
  const dishQ = dishName.split(' ').slice(0, 2).join(' ');
  // Try search within restaurant
  const searchBtn = await page.$('[placeholder*="Search"]');
  if (searchBtn) {
    await searchBtn.fill(dishQ);
    await page.waitForTimeout(1000);
  }

  // Find dish items
  const items = await page.$$('[class*="menuItem"], [data-testid="menu-item"], [class*="MenuItem"]');
  for (const item of items) {
    const text = await item.evaluate(function(el) { return el.textContent.toLowerCase(); });
    const qLower = dishName.toLowerCase().split(' ')[0];
    if (text.includes(qLower)) {
      // Find add button within this item
      const addBtn = await item.$('[class*="add"], button');
      if (addBtn) {
        await addBtn.click();
        await page.waitForTimeout(500);
        // Handle customization popup if appears
        const customOk = await page.$('[class*="DishCustomization"] button, [class*="confirm"], [data-testid="confirm"]');
        if (customOk) await customOk.click();
        return true;
      }
    }
  }
  return false;
}

async function openCart(page) {
  // Look for cart button / floating cart
  const cartBtn = await page.$('[data-testid="cart-icon"], [class*="CartIcon"], [class*="cartFloat"], [href="/cart"]');
  if (cartBtn) await cartBtn.click();
  else await page.goto('https://www.swiggy.com/cart', { waitUntil: 'domcontentloaded', timeout: 20000 });
}

async function getCartDetails(page) {
  return await page.evaluate(function() {
    var getText = function(sel) {
      var el = document.querySelector(sel);
      return el ? el.textContent.replace(/[^0-9.]/g, '') : '';
    };
    var parseNum = function(s) { return parseFloat(s) || 0; };

    // Various Swiggy cart selectors
    var total       = parseNum(getText('[class*="TotalRow"] [class*="price"], [class*="totalAmount"], [class*="total-amount"]'));
    var itemTotal   = parseNum(getText('[class*="ItemTotal"], [class*="item-total"]'));
    var deliveryFee = parseNum(getText('[class*="DeliveryFee"], [class*="delivery-fee"]'));
    var platformFee = parseNum(getText('[class*="PlatformFee"], [class*="platform-fee"]'));
    var taxes       = parseNum(getText('[class*="Tax"], [class*="gst"]'));

    // Fallback: scan all price-like elements
    if (!total) {
      var allPrices = Array.from(document.querySelectorAll('[class*="price"], [class*="Price"], [class*="amount"], [class*="Amount"]'))
        .map(function(el) { return parseFloat(el.textContent.replace(/[^0-9.]/g, '')) || 0; })
        .filter(function(n) { return n > 0; });
      total = allPrices.length ? Math.max.apply(null, allPrices) : 0;
    }

    return { total: total, itemTotal: itemTotal, deliveryFee: deliveryFee, platformFee: platformFee, taxes: taxes };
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
  const { dish, restaurant, lat, lng } = req.query;
  if (!dish || !restaurant || !lat || !lng)
    return res.status(400).json({ error: 'dish, restaurant, lat, lng required' });
  if (!isReady)
    return res.status(503).json({ error: loginMode ? 'Waiting for Swiggy login — please log in in the browser window on your PC' : 'Server starting — retry in a few seconds' });

  try {
    const result = await getCartTotal(dish, restaurant, lat, lng);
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
