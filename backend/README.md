# FoodCompare API

Backend proxy for FoodCompare iPhone app. Fetches Swiggy dish prices by GPS location.

## Deploy on Render.com (free)

1. Fork this repo on GitHub
2. Go to render.com → New Web Service → Connect this repo
3. Build: `npm install` | Start: `npm start` | Plan: Free
4. Copy your URL into the FoodCompare app

## API

`GET /search?query=biryani&lat=17.38&lng=78.48`

Returns dish prices sorted by price ascending.
