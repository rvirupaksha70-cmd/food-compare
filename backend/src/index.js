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

function parseResults(data, query) {
  const results = [];
  try {
    const cards   = data && data.data && data.data.cards || [];
    const grouped = cards.find(function(c){ return c.groupedCard; });
    if (!grouped) return results;
    const map = grouped.groupedCard.cardGroupMap;

    // ── DISH cards (dish-level search e.g. "biryani") ──
    const dishCards = (map && map.DISH && map.DISH.cards) || [];
    dishCards.forEach(function(card) {
      const cc = card && card.card && card.card.card;
      if (!cc || !cc.dishes || !cc.restaurant) return;
      const rest = cc.restaurant.info;
      cc.dishes.forEach(function(dish) {
        const info = dish.info;
        if (!info || !info.price || info.inStock === 0) return;
        results.push(makeResult(info.name, info.price, rest, info));
      });
    });

    // ── RESTAURANT cards (restaurant-name search e.g. "paradise biryani") ──
    const restCards = (map && map.RESTAURANT && map.RESTAURANT.cards) || [];
    restCards.forEach(function(card) {
      const cc = card && card.card && card.card.card;
      if (!cc || !cc.info) return;
      const rest = cc.info;
      // For restaurant results we don't have individual dish prices,
      // so show the restaurant itself with costForTwo as reference
      results.push({
        dishName    : rest.name,
        itemPrice   : null,                        // no dish price — user taps to open
        restaurant  : rest.name,
        area        : rest.areaName || rest.locality || '',
        rating      : rest.avgRatingString || rest.avgRating || null,
        deliveryMins: rest.sla && rest.sla.deliveryTime || null,
        distanceKm  : rest.sla && rest.sla.lastMileTravel || null,
        cuisines    : (rest.cuisines || []).slice(0,3).join(', '),
        costForTwo  : rest.costForTwo ? Math.round(rest.costForTwo / 100) : null,
        isRestaurant: true,
        isBestseller: false,
        deepLink    : 'swiggy://menu?restaurantId=' + rest.id,
        webLink     : 'https://www.swiggy.com/city/' + (rest.slugs && rest.slugs.city || 'hyderabad') + '/' + (rest.slugs && rest.slugs.restaurant || '') + '/ITAT',
      });
    });

    results.sort(function(a, b) {
      // nulls (restaurant cards) go last
      if (a.itemPrice === null) return 1;
      if (b.itemPrice === null) return -1;
      return a.itemPrice - b.itemPrice;
    });
  } catch (e) { console.error('parse error:', e.message); }
  return results;
}

function makeResult(dishName, pricePaise, rest, info) {
  return {
    dishName    : dishName,
    itemPrice   : Math.round(pricePaise / 100),
    restaurant  : rest.name || '',
    area        : rest.areaName || rest.locality || '',
    rating      : rest.avgRatingString || rest.avgRating || null,
    deliveryMins: rest.sla && rest.sla.deliveryTime || null,
    distanceKm  : rest.sla && rest.sla.lastMileTravel || null,
    cuisines    : '',
    isRestaurant: false,
    isBestseller: !!(info.ribbon && info.ribbon.text && info.ribbon.text.toLowerCase().includes('bestseller')),
    deepLink    : 'swiggy://menu?restaurantId=' + rest.id,
    webLink     : 'https://www.swiggy.com/city/' + (rest.slugs && rest.slugs.city || 'hyderabad') + '/' + (rest.slugs && rest.slugs.restaurant || '') + '/ITAT',
  };
}

app.get('/search', async (req, res) => {
  const { query, lat, lng } = req.query;
  if (!query || !lat || !lng)
    return res.status(400).json({ error: 'query, lat, lng required' });

  try {
    const url = 'https://www.swiggy.com/dapi/restaurants/search/v3?lat=' + lat + '&lng=' + lng +
                '&str=' + encodeURIComponent(query) +
                '&trackingId=undefined&submitAction=ENTER&queryUniqueId=' + Date.now();
    const r   = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error('Swiggy ' + r.status);
    const data = await r.json();
    res.json({ results: parseResults(data, query) });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/health', function(req, res) { res.json({ ok: true }); });
app.listen(PORT, function() { console.log('Running on ' + PORT); });
