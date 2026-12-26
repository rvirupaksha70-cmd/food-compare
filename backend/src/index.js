process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const express = require('express');
const cors    = require('cors');
const fetch   = require('node-fetch');

const app  = express();
const PORT = process.env.PORT || 3001;

app.use(cors({ origin: '*' }));
app.use(express.json());

const HEADERS = {
  'User-Agent'     : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept'         : 'application/json, text/plain, */*',
  'Accept-Language': 'en-IN,en;q=0.9',
  'Referer'        : 'https://www.swiggy.com/',
  'Origin'         : 'https://www.swiggy.com',
};

// ── GET /suggest?query=biry&lat=..&lng=.. ──────────────────────────────────
app.get('/suggest', async (req, res) => {
  const { query, lat, lng } = req.query;
  if (!query || !lat || !lng) return res.json({ suggestions: [] });
  try {
    const url = 'https://www.swiggy.com/dapi/restaurants/search/suggest?lat=' + lat + '&lng=' + lng + '&str=' + encodeURIComponent(query);
    const r   = await fetch(url, { headers: HEADERS });
    const d   = await r.json();
    const raw = (d.data && d.data.suggestions) || [];
    // Return clean list: text + type (DISH or RESTAURANT)
    const suggestions = raw.slice(0, 8).map(function(s) {
      return { text: s.text, type: s.type || 'DISH' };
    });
    res.json({ suggestions });
  } catch (e) {
    res.json({ suggestions: [] });
  }
});

// ── GET /search?query=..&lat=..&lng=..&veg=0|1|-1 ─────────────────────────
// veg: 1=veg only, -1=nonveg only, 0=all (default)
app.get('/search', async (req, res) => {
  const { query, lat, lng, veg } = req.query;
  if (!query || !lat || !lng)
    return res.status(400).json({ error: 'query, lat, lng required' });

  try {
    const url = 'https://www.swiggy.com/dapi/restaurants/search/v3?lat=' + lat +
                '&lng=' + lng +
                '&str=' + encodeURIComponent(query) +
                '&trackingId=undefined&submitAction=ENTER&queryUniqueId=' + Date.now();

    const r    = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error('Swiggy ' + r.status);
    const data = await r.json();
    const results = parseResults(data, query, veg);
    res.json({ results });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

function parseResults(data, query, vegFilter) {
  const results = [];
  try {
    const cards   = (data && data.data && data.data.cards) || [];
    const grouped = cards.find(function(c) { return c.groupedCard; });
    if (!grouped) return results;
    const map = grouped.groupedCard.cardGroupMap;

    // ── DISH cards ──────────────────────────────────────────────────────────
    const dishCards = (map && map.DISH && map.DISH.cards) || [];
    dishCards.forEach(function(card) {
      const cc = card && card.card && card.card.card;
      if (!cc || !cc.dishes || !cc.restaurant) return;
      const rest = cc.restaurant.info;
      // Skip closed restaurants
      const av = rest.availability || {};
      if (av.opened === false || av.closed === true) return;

      cc.dishes.forEach(function(dish) {
        const info = dish.info;
        if (!info || !info.price || info.inStock === 0) return;

        // Veg filter: isVeg===1 means veg, undefined/0 means non-veg
        const isVeg = info.isVeg === 1;
        if (vegFilter === '1'  && !isVeg) return;   // veg only
        if (vegFilter === '-1' && isVeg)  return;   // non-veg only

        results.push({
          dishName    : info.name,
          itemPrice   : Math.round(info.price / 100),
          isVeg       : isVeg,
          restaurant  : rest.name || '',
          area        : rest.areaName || rest.locality || '',
          rating      : rest.avgRatingString || (rest.avgRating ? String(rest.avgRating) : null),
          deliveryMins: (rest.sla && rest.sla.deliveryTime)   || null,
          distanceKm  : (rest.sla && rest.sla.lastMileTravel) || null,
          isRestaurant: false,
          isBestseller: !!(info.ribbon && info.ribbon.text && info.ribbon.text.toLowerCase().includes('bestseller')),
          // Universal link: on iPhone opens Swiggy app directly at this restaurant's menu;
          // if app not installed, opens the restaurant page on the website.
          appLink     : 'https://www.swiggy.com/restaurants/' +
                        ((rest.slugs && rest.slugs.restaurant) || 'restaurant') + '-' + rest.id,
        });
      });
    });

    // ── RESTAURANT cards ────────────────────────────────────────────────────
    const restCards = (map && map.RESTAURANT && map.RESTAURANT.cards) || [];
    restCards.forEach(function(card) {
      const cc = card && card.card && card.card.card;
      if (!cc || !cc.info) return;
      const rest = cc.info;
      const av2 = rest.availability || {};
      if (av2.opened === false || av2.closed === true) return;
      results.push({
        dishName    : rest.name,
        itemPrice   : null,
        isVeg       : null,
        restaurant  : rest.name || '',
        area        : rest.areaName || rest.locality || '',
        rating      : rest.avgRatingString || (rest.avgRating ? String(rest.avgRating) : null),
        deliveryMins: (rest.sla && rest.sla.deliveryTime)   || null,
        distanceKm  : (rest.sla && rest.sla.lastMileTravel) || null,
        cuisines    : (rest.cuisines || []).slice(0, 4).join(', '),
        costForTwo  : rest.costForTwo ? Math.round(rest.costForTwo / 100) : null,
        isRestaurant: true,
        isBestseller: false,
        appLink     : 'https://www.swiggy.com/restaurants/' +
                      ((rest.slugs && rest.slugs.restaurant) || 'restaurant') + '-' + rest.id,
      });
    });

    // Sort: by price asc, restaurant cards last
    results.sort(function(a, b) {
      if (a.itemPrice === null) return 1;
      if (b.itemPrice === null) return -1;
      return a.itemPrice - b.itemPrice;
    });
  } catch (e) { console.error('parse:', e.message); }
  return results;
}

app.get('/health', function(req, res) { res.json({ ok: true }); });
app.listen(PORT, function() { console.log('Running on ' + PORT); });
