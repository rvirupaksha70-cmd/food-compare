# FoodCompare PC Server

Gets the REAL final cart price from Swiggy — including coupons applied, delivery fee, platform fee, and taxes.

## Why this exists
Swiggy's app shows the real cart total only after:
1. You log in
2. You add items to cart
3. You apply a coupon

No free API gives this. This PC server opens a real browser, logs in as you, adds items to cart, applies the best coupon, and returns the real total to your iPhone app.

## One-time setup (5 minutes on your home PC)

### Step 1 — Install Node.js
1. Go to https://nodejs.org
2. Download the LTS version (20.x)
3. Install it (next → next → finish)
4. Restart your PC

### Step 2 — Copy this folder
Copy the whole `pc-server` folder to your home PC anywhere (e.g. `C:\foodcompare-pc\`)

### Step 3 — Run SETUP.bat once
Double-click `SETUP.bat`
- Installs all required packages (~2 minutes)
- Downloads the browser (~1 minute)
- Done

### Step 4 — Log into Swiggy once
Double-click `START.bat`
- A browser window opens showing Swiggy
- Log in with your phone number (same as your iPhone app)
- Close the browser window when done
- Your login is saved — you never need to log in again

## Every time you want to use it

1. Double-click `START.bat` on your PC
2. Wait ~10 seconds — it shows a public URL like `https://foodcompare-abc.loca.lt`
3. Open your FoodCompare app on iPhone
4. Go to the app, search normally

The app automatically uses the PC server for real cart totals when it's running.

## What it returns per dish

| Field | What it means |
|---|---|
| `totalPayable` | The REAL final amount after all coupons |
| `bestCoupon` | Which coupon was applied |
| `couponDiscount` | How much you saved |
| `deliveryFee` | Delivery fee for this restaurant |
| `platformFee` | Swiggy platform fee |
| `taxes` | GST and other taxes |

## Notes
- Your login is saved in `swiggy-session.json` — delete it to log in again
- The PC must be on and connected to internet
- Works over mobile data too (not just WiFi) via the tunnel
- Free forever — no monthly cost
