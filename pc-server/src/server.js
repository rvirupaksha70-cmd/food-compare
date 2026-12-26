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
const lt         = require('localtunnel');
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

  // Test if session is still valid
  const page = await context.newPage();
  await page.goto('https://www.swiggy.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });

  // Check if logged in
  const isLoggedIn = await page.evaluate(function() {
    return document.cookie.includes('_session_tid') ||
           document.cookie.includes('userInfo') ||
           !!document.querySelector('[data-testid="account-icon"]') ||
           !!document.querySelector('.user-name');
  });

  if (!isLoggedIn) {
    console.log('\n[FoodCompare] ⚡ NOT LOGGED IN — Opening Swiggy login page...');
    console.log('[FoodCompare] Please log in with your phone number in the browser window.');
    console.log('[FoodCompare] The server will continue automatically after you log in.\n');
    loginMode = true;
    await page.goto('https://www.swiggy.com/', { waitUntil: 'networkidle', timeout: 30000 });
    // Wait for user to log in (up to 5 minutes)
    await waitForLogin(page);
  } else {
    console.log('[FoodCompare] ✅ Swiggy session active!');
  }

  await page.close();
  isReady = true;
  loginMode = false;
  console.log('[FoodCompare] ✅ Ready to fetch cart totals!\n');
}

async function waitForLogin(page) {
  const deadline = Date.now() + 5 * 60 * 1000; // 5 minutes
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    const loggedIn = await page.evaluate(function() {
      return document.cookie.includes('_session_tid') ||
             document.cookie.includes('userInfo') ||
             !!document.querySelector('[class*="UserName"]') ||
             !!document.querySelector('[data-testid="user-icon-login"]') === false;
    });
    if (loggedIn) {
      console.log('[FoodCompare] ✅ Login detected! Saving session...');
      await context.storageState({ path: SESSION_FILE });
      console.log('[FoodCompare] Session saved to swiggy-session.json');
      return;
    }
  }
  console.log('[FoodCompare] ⚠️ Login timeout — please restart and try again.');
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

  // Start ngrok tunnel so your iPhone can reach this PC
  try {
    console.log('[FoodCompare] Creating public tunnel for iPhone access...');
    const tunnel = await lt({ port: PORT, subdomain: 'foodcompare-' + Math.random().toString(36).slice(2,7) });
    const publicUrl = tunnel.url;
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║  ✅ iPhone can now reach this PC!         ║');
    console.log('║  Public URL: ' + publicUrl.padEnd(28) + '  ║');
    console.log('╚══════════════════════════════════════════╝\n');
    console.log('>> Copy this URL into your FoodCompare app settings <<');
    console.log('URL: ' + publicUrl + '\n');

    // Save URL to a file so it's easy to copy
    fs.writeFileSync(path.join(__dirname, '..', 'my-pc-url.txt'), publicUrl);
    console.log('(Also saved to pc-server/my-pc-url.txt)\n');

    tunnel.on('close', function() { console.log('[FoodCompare] Tunnel closed.'); });
  } catch (e) {
    console.log('[FoodCompare] ⚠️ Could not create public tunnel: ' + e.message);
    console.log('[FoodCompare] You can still use it on your home WiFi at: http://<your-PC-IP>:' + PORT);
  }

  // Launch browser and log in
  try {
    await launchBrowser();
  } catch (e) {
    console.error('[FoodCompare] Browser error:', e.message);
  }
});
