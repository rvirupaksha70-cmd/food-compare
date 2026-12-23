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

function parse(data, query) {
  const results = [];
  try {
    const cards   = data?.data?.cards || [];
    const grouped = cards.find(c => c.groupedCard)?.groupedCard;
    if (!grouped) return results;
    const dishCards = grouped?.cardGroupMap?.DISH?.cards || [];
    const q = query.toLowerCase().split(' ')[0];

    for (const card of dishCards) {
      const cc = card?.card?.card;
      if (!cc?.dishes || !cc?.restaurant) continue;
      const rest = cc.restaurant.info;

      for (const dish of cc.dishes) {
        const info = dish.info;
        if (!info?.price || info.inStock === 0) continue;
        if (!info.name.toLowerCase().includes(q)) continue;

        results.push({
          dishName    : info.name,
          itemPrice   : Math.round(info.price / 100),
          restaurant  : rest.name         || '',
          area        : rest.areaName     || rest.locality || '',
          rating      : rest.avgRatingString || rest.avgRating || null,
          deliveryMins: rest.sla?.deliveryTime    || null,
          distanceKm  : rest.sla?.lastMileTravel  || null,
          offerText   : rest.aggregatedDiscountInfoV3?.header || '',
          isBestseller: !!(info.ribbon?.text?.toLowerCase().includes('bestseller')),
          deepLink    : `swiggy://menu?restaurantId=${rest.id}`,
          webLink     : `https://www.swiggy.com/city/${rest.slugs?.city||'hyderabad'}/${rest.slugs?.restaurant||''}/ITAT`,
        });
      }
    }
    results.sort((a, b) => a.itemPrice - b.itemPrice);
  } catch (e) { console.error(e.message); }
  return results;
}

app.get('/search', async (req, res) => {
  const { query, lat, lng } = req.query;
  if (!query || !lat || !lng)
    return res.status(400).json({ error: 'query, lat, lng required' });

  try {
    const url = `https://www.swiggy.com/dapi/restaurants/search/v3?lat=${lat}&lng=${lng}&str=${encodeURIComponent(query)}&trackingId=undefined&submitAction=ENTER&queryUniqueId=${Date.now()}`;
    const r   = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error(`Swiggy ${r.status}`);
    const data = await r.json();
    res.json({ results: parse(data, query) });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/health', (_, res) => res.json({ ok: true }));
app.listen(PORT, () => console.log(`Running on ${PORT}`));
