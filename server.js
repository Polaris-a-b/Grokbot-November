// Grokbot: decides what you eat, then hands you a recipe or the best nearby restaurant.
// One optional dependency (Anthropic SDK, for Claude). Every endpoint works without API keys (demo mode).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRA_DISHES } from './demo-dishes.js';
import { callClaude, hasClaude, CLAUDE_MODEL, CLAUDE_WEB_MODEL } from './claude.js';
import { osmRestaurants as fetchOsmRestaurants } from './osm-restaurants.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const XAI_API_KEY = process.env.XAI_API_KEY?.trim() || '';
const XAI_MODEL = process.env.XAI_MODEL?.trim() || 'grok-4.7';
const GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY?.trim() || '';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const TIMEOUT_MS = 25_000; // plain Grok calls
const WEB_TIMEOUT_MS = 30_000; // Grok + web_search is slower; still falls back to demo
const GOOGLE_TIMEOUT_MS = 12_000;
const MEALDB_TIMEOUT_MS = 8_000;
const ROUTE_DEADLINE_MS = 35_000; // the browser gives up at 45s, so every route answers well before that
const DIETS = ['vegetarian', 'vegan', 'gluten-free', 'dairy-free', 'halal', 'low-carb'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9À-ɏ]+/).filter((w) => w.length >= 3);
const list = (s) => String(s || '').toLowerCase().split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
const joinNice = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
const mapsSearchUrl = (q) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
const str = (v, fallback = '') => (typeof v === 'string' ? v.trim() : v == null ? fallback : String(v).trim());
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole-word (or whole-phrase) match, so "dal" doesn't match "medallions".
const hasWord = (hay, needle) => Boolean(needle) && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}(?![\\p{L}\\p{N}])`, 'iu').test(hay);
// Light singularizer so "eggs"/"egg", "tomatoes"/"tomato", "steaks"/"steak" compare equal.
const singular = (w) => (w.length > 3 ? w.replace(/ies$/, 'y').replace(/(o|ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1') : w);
const tokens = (s) => String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(singular);
const hasPhrase = (hay, needle) => needle.length > 0 && hay.some((_, i) => needle.every((t, j) => hay[i + j] === t));

async function fetchWithTimeout(url, opts = {}, ms = TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(ms);
  return fetch(url, { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout });
}

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// Seeded PRNG so demo restaurants are stable for the same search + place.
function seededRandom(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353), (h = (h << 13) | (h >>> 19));
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Demo dish catalog
// tags: v=vegetarian vg=vegan gf=gluten-free df=dairy-free h=halal lc=low-carb
// meals: L / D / LD. Ingredients for 2 servings: "item=qty; ..."
// ---------------------------------------------------------------------------
const TAG = { v: 'vegetarian', vg: 'vegan', gf: 'gluten-free', df: 'dairy-free', h: 'halal', lc: 'low-carb' };
const D = (name, cuisine, emoji, meals, tags, mins, costCook, costOut, searchTerm, style, main, keywords, ingr) => ({
  name, cuisine, emoji, searchTerm, style, main, keywords, mins, costCook, costOut,
  meals: { lunch: meals.includes('L'), dinner: meals.includes('D') },
  diets: new Set(tags.split(/\s+/).filter(Boolean).flatMap((t) => (t === 'vg' ? ['vegan', 'vegetarian', 'dairy-free'] : [TAG[t]]))),
  ingredients: ingr.split(';').map((p) => { const [item, qty] = p.split('='); return { item: item.trim(), qty: (qty || '').trim() }; }),
});

const DISHES = [
  D('Pad Thai', 'Thai', '🍜', 'LD', 'gf df h', 30, 5.5, 22, 'pad thai', 'stirfry', 'chicken or shrimp', 'noodles sweet tangy peanut', 'rice noodles=8 oz; chicken or shrimp=8 oz; eggs=2; bean sprouts=1 cup; green onions=3; tamarind paste=2 tbsp; fish sauce=2 tbsp; brown sugar=1 tbsp; roasted peanuts=1/4 cup; lime=1'),
  D('Chicken Tikka Masala', 'Indian', '🍛', 'D', 'gf h', 45, 6.5, 26, 'tikka masala', 'curry', 'chicken', 'spicy creamy comfort warm curry', 'chicken thighs=1 lb; plain yogurt=1/2 cup; garam masala=2 tsp; onion=1; garlic=3 cloves; ginger=1 tbsp; crushed tomatoes=14 oz; heavy cream=1/2 cup; basmati rice=1 cup'),
  D('Margherita Pizza', 'Italian', '🍕', 'LD', 'v', 40, 5, 24, 'margherita pizza', 'bake', 'pizza', 'cheesy comfort pizza', 'pizza dough=1 lb; crushed tomatoes=1 cup; fresh mozzarella=8 oz; fresh basil=1 handful; olive oil=2 tbsp; garlic=1 clove; salt=1 pinch'),
  D('Chicken Caesar Salad', 'American', '🥗', 'L', 'h lc', 15, 6, 19, 'caesar salad', 'salad', 'chicken', 'light fresh healthy crunchy salad', 'romaine lettuce=2 heads; chicken breast=2; parmesan=1/2 cup; croutons=1 cup; caesar dressing=1/3 cup; lemon=1/2'),
  D('Beef Pho', 'Vietnamese', '🍲', 'LD', 'gf df h', 50, 7, 20, 'pho', 'soup', 'beef', 'noodles soup warm brothy cozy', 'beef broth=6 cups; thinly sliced beef=8 oz; rice noodles=8 oz; onion=1; ginger=2 in piece; star anise=3; cinnamon stick=1; fish sauce=2 tbsp; bean sprouts=1 cup; thai basil and lime=to serve'),
  D('Chicken Burrito Bowl', 'Mexican', '🌯', 'LD', 'gf h', 25, 5.5, 16, 'burrito bowl', 'bowl', 'chicken', 'rice spicy hearty healthy', 'chicken breast=2; rice=1 cup; black beans=15 oz can; corn=1 cup; salsa=1/2 cup; avocado=1; cheddar=1/2 cup; lime=1; chili powder=1 tsp; cumin=1 tsp'),
  D('Teriyaki Salmon', 'Japanese', '🐟', 'D', 'df', 25, 11, 32, 'teriyaki salmon', 'grill', 'salmon', 'healthy sweet savory rice fish', 'salmon fillets=2; soy sauce=3 tbsp; mirin=2 tbsp; honey=1 tbsp; garlic=1 clove; ginger=1 tsp; rice=1 cup; broccoli=2 cups; sesame seeds=1 tsp'),
  D('Spaghetti Carbonara', 'Italian', '🍝', 'D', '', 25, 5, 26, 'carbonara', 'pasta', 'pancetta', 'creamy cheesy comfort pasta', 'spaghetti=8 oz; pancetta or bacon=4 oz; eggs=2; egg yolk=1; pecorino or parmesan=3/4 cup; black pepper=1 tsp'),
  D('Chana Masala', 'Indian', '🍛', 'LD', 'vg gf h', 35, 3, 18, 'chana masala', 'curry', 'chickpeas', 'spicy hearty warm healthy curry', 'chickpeas=2 cans; onion=1; garlic=3 cloves; ginger=1 tbsp; crushed tomatoes=14 oz; garam masala=2 tsp; cumin=1 tsp; cilantro=1 handful; basmati rice=1 cup'),
  D('Falafel Wrap', 'Middle Eastern', '🧆', 'L', 'vg h', 30, 4, 15, 'falafel', 'wrap', 'falafel', 'crunchy fresh light', 'chickpeas=1 can; parsley=1 cup; garlic=2 cloves; cumin=1 tsp; flour=2 tbsp; pita or flatbread=2; tahini=3 tbsp; cucumber=1; tomato=1'),
  D('Chicken Shoyu Ramen', 'Japanese', '🍜', 'LD', 'df h', 35, 5.5, 22, 'ramen', 'soup', 'chicken', 'noodles soup warm cozy savory', 'ramen noodles=2 portions; chicken broth=4 cups; soy sauce=3 tbsp; chicken thighs=2; eggs=2; green onions=3; garlic=2 cloves; ginger=1 tsp; spinach=2 cups'),
  D('Bibimbap', 'Korean', '🍚', 'LD', 'df h', 35, 6.5, 23, 'bibimbap', 'bowl', 'beef', 'rice spicy healthy colorful', 'rice=1 cup; ground beef=6 oz; spinach=2 cups; carrot=1; zucchini=1; bean sprouts=1 cup; eggs=2; gochujang=2 tbsp; sesame oil=1 tbsp'),
  D('Mushroom Risotto', 'Italian', '🍄', 'D', 'v gf h', 40, 6, 26, 'risotto', 'skillet', 'mushrooms', 'creamy cheesy comfort warm', 'arborio rice=1 cup; mushrooms=8 oz; vegetable broth=4 cups; onion=1/2; garlic=2 cloves; parmesan=1/2 cup; butter=2 tbsp'),
  D('Baja Fish Tacos', 'Mexican', '🌮', 'LD', 'gf df h', 25, 7, 20, 'fish tacos', 'wrap', 'fish', 'fresh crunchy light fish tangy tacos', 'white fish fillets=12 oz; corn tortillas=6; cabbage=2 cups; lime=2; chili powder=1 tsp; avocado=1; cilantro=1 handful; mayo=1/4 cup'),
  D('Chicken Souvlaki Plate', 'Greek', '🥙', 'LD', 'gf h lc', 30, 6.5, 21, 'souvlaki', 'grill', 'chicken', 'fresh grilled healthy tangy', 'chicken breast=1 lb; lemon=1; olive oil=3 tbsp; oregano=2 tsp; garlic=2 cloves; tzatziki=1/2 cup; tomato=1; cucumber=1; red onion=1/2; romaine lettuce=1 head'),
  D('Tomato Soup & Grilled Cheese', 'American', '🥪', 'L', 'v', 20, 3.5, 15, 'grilled cheese', 'soup', 'tomatoes', 'cheesy comfort warm cozy soup sandwich', 'crushed tomatoes=28 oz; vegetable broth=1 cup; onion=1/2; butter=2 tbsp; sandwich bread=4 slices; cheddar=4 slices; basil=1 pinch'),
  D('Ahi Poke Bowl', 'Hawaiian', '🐟', 'L', 'df h', 15, 12, 20, 'poke bowl', 'bowl', 'tuna', 'fresh light healthy rice fish raw', 'sushi-grade tuna=8 oz; soy sauce=2 tbsp; sesame oil=1 tbsp; sushi rice=1 cup; avocado=1; cucumber=1; edamame=1/2 cup; green onions=2; sesame seeds=1 tsp'),
  D('Thai Green Curry', 'Thai', '🍛', 'D', 'gf df h', 30, 6, 22, 'green curry', 'curry', 'chicken', 'spicy creamy warm coconut curry', 'green curry paste=3 tbsp; coconut milk=14 oz; chicken thighs=1 lb; bamboo shoots=1 cup; bell pepper=1; thai basil=1 handful; fish sauce=1 tbsp; jasmine rice=1 cup'),
  D('Classic Cheeseburger', 'American', '🍔', 'LD', 'h', 20, 6.5, 21, 'burger', 'grill', 'beef patties', 'cheesy comfort hearty juicy burger', 'ground beef=10 oz; burger buns=2; cheddar=2 slices; lettuce=2 leaves; tomato=1; red onion=1/2; pickles=6 slices; ketchup and mustard=to taste'),
  D('Tofu Veggie Stir-Fry', 'Chinese', '🥦', 'LD', 'vg h', 20, 4.5, 17, 'tofu stir fry', 'stirfry', 'tofu', 'healthy light quick rice savory', 'extra-firm tofu=14 oz; broccoli=2 cups; bell pepper=1; snap peas=1 cup; soy sauce=3 tbsp; garlic=2 cloves; ginger=1 tbsp; cornstarch=1 tbsp; rice=1 cup'),
  D('Kung Pao Chicken', 'Chinese', '🌶️', 'D', 'df h', 25, 5.5, 19, 'kung pao chicken', 'stirfry', 'chicken', 'spicy savory crunchy rice', 'chicken thighs=1 lb; dried chilies=8; roasted peanuts=1/3 cup; soy sauce=2 tbsp; rice vinegar=1 tbsp; sugar=1 tbsp; garlic=3 cloves; green onions=3; cornstarch=1 tbsp; rice=1 cup'),
  D('Shakshuka', 'Middle Eastern', '🍳', 'L', 'v gf h lc', 25, 4, 18, 'shakshuka', 'skillet', 'eggs', 'spicy warm cozy eggs brunch', 'eggs=4; crushed tomatoes=28 oz; bell pepper=1; onion=1; garlic=3 cloves; cumin=1 tsp; paprika=1 tsp; feta=1/3 cup; crusty bread=to serve'),
  D('Minestrone Soup', 'Italian', '🥣', 'L', 'vg h', 40, 3.5, 14, 'minestrone', 'soup', 'beans', 'soup warm healthy hearty cozy', 'vegetable broth=4 cups; cannellini beans=15 oz can; diced tomatoes=14 oz; carrot=1; celery=2 stalks; zucchini=1; small pasta=1/2 cup; onion=1; garlic=2 cloves; spinach=2 cups'),
  D('Chicken Quesadillas', 'Mexican', '🧀', 'L', 'h', 15, 4.5, 15, 'quesadilla', 'skillet', 'chicken', 'cheesy quick comfort', 'flour tortillas=4; cooked chicken=1 1/2 cups; monterey jack=1 1/2 cups; bell pepper=1; salsa=1/2 cup; sour cream=to serve'),
  D('Lemon Herb Roast Chicken', 'Mediterranean', '🍗', 'D', 'gf df h', 55, 7, 27, 'roast chicken', 'bake', 'chicken', 'hearty comfort warm healthy', 'chicken thighs=4; baby potatoes=1 lb; carrots=3; lemon=1; garlic=4 cloves; rosemary=2 sprigs; olive oil=3 tbsp'),
  D('California Sushi Rolls', 'Japanese', '🍣', 'LD', 'df', 45, 7.5, 26, 'sushi', 'wrap', 'crab', 'fresh light rice fish sushi', 'sushi rice=1 1/2 cups; rice vinegar=3 tbsp; nori sheets=4; imitation crab=6 oz; cucumber=1; avocado=1; sesame seeds=1 tbsp; soy sauce=to serve'),
  D('Lemongrass Chicken Banh Mi', 'Vietnamese', '🥖', 'L', 'df h', 25, 5, 14, 'banh mi', 'wrap', 'chicken', 'fresh crunchy tangy sandwich', 'baguette=1; chicken thighs=12 oz; lemongrass=1 stalk; fish sauce=1 tbsp; carrot=1; daikon=1/2 cup; rice vinegar=1/4 cup; cucumber=1/2; jalapeño=1; cilantro=1 handful; mayo=2 tbsp'),
  D('Red Lentil Dal', 'Indian', '🍲', 'LD', 'vg gf h', 35, 2.5, 17, 'dal', 'curry', 'lentils', 'warm cozy healthy hearty soup curry', 'red lentils=1 cup; onion=1; garlic=3 cloves; ginger=1 tbsp; turmeric=1 tsp; cumin seeds=1 tsp; diced tomatoes=14 oz; coconut milk=1/2 cup; basmati rice=1 cup'),
  D('Pesto Pasta', 'Italian', '🍝', 'LD', 'v', 20, 4.5, 21, 'pesto pasta', 'pasta', 'cherry tomatoes', 'fresh quick pasta light', 'pasta=8 oz; basil pesto=1/2 cup; cherry tomatoes=1 cup; parmesan=1/4 cup; pine nuts=2 tbsp; lemon=1/2'),
  D('Beef Bulgogi', 'Korean', '🥩', 'D', 'df h', 30, 9, 28, 'bulgogi', 'stirfry', 'beef', 'sweet savory rice hearty', 'thinly sliced beef=1 lb; soy sauce=1/4 cup; brown sugar=2 tbsp; asian pear=1/2; garlic=4 cloves; sesame oil=1 tbsp; green onions=3; rice=1 cup'),
  D('Mediterranean Quinoa Bowl', 'Mediterranean', '🥗', 'L', 'vg gf h', 20, 5.5, 17, 'grain bowl', 'bowl', 'chickpeas', 'fresh light healthy salad', 'quinoa=1 cup; chickpeas=1 can; cucumber=1; cherry tomatoes=1 cup; kalamata olives=1/4 cup; red onion=1/4; hummus=1/2 cup; lemon=1; olive oil=2 tbsp'),
  D('Steak Frites', 'French', '🥩', 'D', 'gf h', 30, 16, 45, 'steak frites', 'grill', 'steaks', 'hearty juicy indulgent', 'beef sirloin steaks=2; russet potatoes=2; butter=2 tbsp; garlic=2 cloves; thyme=2 sprigs; olive oil=2 tbsp; salt and pepper=to taste'),
  // Fits every diet (incl. vegan + low-carb), so a diet-safe pick always exists.
  D('Crispy Tofu Lettuce Wraps', 'Chinese', '🥬', 'LD', 'vg gf h lc', 25, 5, 16, 'lettuce wraps', 'stirfry', 'tofu', 'fresh light healthy crunchy quick savory', 'extra-firm tofu=14 oz; butter lettuce=1 head; shiitake mushrooms=4 oz; water chestnuts=1/2 cup; tamari=3 tbsp; garlic=2 cloves; ginger=1 tbsp; green onions=3; sesame oil=1 tbsp; sriracha=1 tsp'),
  // 60 more dishes with their own real steps (demo-dishes.js)
  ...EXTRA_DISHES.map((x) => ({ ...D(x.name, x.cuisine, x.emoji, x.meals, x.tags, x.mins, x.costCook, x.costOut, x.searchTerm, x.style, x.main, x.keywords, x.ingredients), steps: x.steps })),
];

const findDish = (name) => {
  const n = String(name || '').toLowerCase().trim();
  if (!n) return null;
  return DISHES.find((d) => d.name.toLowerCase() === n || d.searchTerm === n)
    || DISHES.find((d) => hasWord(n, d.searchTerm) || hasWord(d.name.toLowerCase(), n)) || null;
};
const dishText = (d) => `${d.name} ${d.cuisine} ${d.searchTerm} ${d.keywords} ${d.ingredients.map((i) => i.item).join(' ')}`.toLowerCase();
const sameDish = (a, b) => { a = a.toLowerCase().trim(); b = b.toLowerCase().trim(); return a === b || (a.length > 3 && b.length > 3 && (hasWord(a, b) || hasWord(b, a))); };

// Which pantry items a dish uses. `main` = items that are the dish's main protein/ingredient
// (d.main, or an ingredient line that contains it), e.g. "beef" for bulgogi but not "beef broth" alone.
function pantryInfo(d, pantry) {
  const mainToks = tokens(d.main);
  const itemToks = d.ingredients.map((i) => tokens(i.item));
  const mainItems = [mainToks, ...itemToks.filter((t) => hasPhrase(t, mainToks))];
  const fits = (pt) => (t) => hasPhrase(t, pt) || hasPhrase(pt, t);
  const main = [], other = [];
  for (const p of list(pantry)) {
    const pt = tokens(p);
    if (!pt.length) continue;
    if (mainItems.some(fits(pt))) main.push(p);
    else if (itemToks.some(fits(pt))) other.push(p);
  }
  return { main, all: [...main, ...other] };
}
const pantryMatches = (d, pantry) => pantryInfo(d, pantry).all;

function weatherMood(weather) {
  const w = String(weather || '').toLowerCase();
  const t = w.match(/(-?\d+(?:\.\d+)?)\s*°?\s*([cf])\b/);
  if (t) { const c = t[2] === 'f' ? (Number(t[1]) - 32) / 1.8 : Number(t[1]); if (c < 14) return 'warm'; if (c > 26) return 'fresh'; }
  if (/rain|cold|snow|chill|cool|wind|storm|fog|drizzle|sleet|freez|overcast/.test(w)) return 'warm';
  if (/hot|heat|humid|sunny|scorch|warm/.test(w)) return 'fresh';
  return null;
}

// ---------------------------------------------------------------------------
// Demo: decide
// ---------------------------------------------------------------------------
function weightedPick(items, weightOf) {
  const total = items.reduce((s, x) => s + weightOf(x), 0);
  let r = Math.random() * total;
  for (const x of items) if ((r -= weightOf(x)) <= 0) return x;
  return items.at(-1);
}

function demoDecide(input) {
  const avoid = list(input.avoid);
  const cravingWords = words(input.cravings);
  const mood = weatherMood(input.weather);
  const budgetCap = { 1: 18, 2: 32, 3: 60, 4: Infinity }[input.budget];
  const dietOk = (d) => input.diet.every((x) => !DIETS.includes(x) || d.diets.has(x));
  const avoidOk = (d) => !avoid.some((a) => dishText(d).includes(a));
  const notRecent = (d) => !input.recent.some((r) => sameDish(r, d.name) || sameDish(r, d.searchTerm));
  // Hard rules: diet > avoid > recent. If nothing survives, relax recent first, then avoid; never diet.
  // (Crispy Tofu Lettuce Wraps fits every diet, so the diet-only list is never empty.)
  const dietSafe = DISHES.filter(dietOk);
  const safeTiers = [dietSafe.filter((d) => avoidOk(d) && notRecent(d)), dietSafe.filter(avoidOk), dietSafe];
  const safe = safeTiers.find((t) => t.length) || DISHES.filter((d) => DIETS.every((x) => d.diets.has(x)));
  // Soft rules (relaxed if nothing left): time, meal.
  const softFit = (dishes) => [
    dishes.filter((d) => d.meals[input.meal] && d.mins <= input.timeMinutes),
    dishes.filter((d) => d.mins <= input.timeMinutes), dishes.filter((d) => d.meals[input.meal]), dishes,
  ].find((t) => t.length) || [];
  const pool = softFit(safe);

  const info = new Map(safe.map((d) => {
    const text = dishText(d);
    const craved = cravingWords.filter((w) => text.includes(w));
    const { all: pantry, main: pantryMain } = pantryInfo(d, input.pantry);
    const weight = 1 + craved.length * 4 + pantry.length * 1.5 + pantryMain.length * 2 + (mood && d.keywords.includes(mood) ? 2 : 0) + (d.costOut <= budgetCap ? 1 : 0);
    // Priority tier: craving + fridge > craving > fridge (main ingredient first) > everything else.
    const c = craved.length > 0;
    const tier = c && pantryMain.length ? 0 : c && pantry.length ? 1 : c ? 2 : pantryMain.length ? 3 : pantry.length ? 4 : 5;
    return [d, { craved, pantry, weight, tier }];
  }));
  // Typing "burger" should get a burger and "beef" in the fridge should get a beef dish, even if that
  // bends the soft time/meal rules; within the best tier, the soft rules still apply as far as they can.
  const best = Math.min(...safe.map((d) => info.get(d).tier));
  const chosen = weightedPick(softFit(safe.filter((d) => info.get(d).tier === best)), (d) => info.get(d).weight);
  const rest = pool.filter((d) => d !== chosen);
  const alternatives = [];
  while (alternatives.length < 2 && rest.length) {
    const a = weightedPick(rest, (d) => info.get(d).weight);
    alternatives.push(a); rest.splice(rest.indexOf(a), 1);
  }
  // Pad only with diet-safe dishes, preferring ones that also respect avoid/recent.
  for (const d of [...safe, ...dietSafe]) if (alternatives.length < 2 && d !== chosen && !alternatives.includes(d)) alternatives.push(d);

  return {
    dish: {
      name: chosen.name, cuisine: chosen.cuisine, emoji: chosen.emoji,
      why: demoWhy(chosen, info.get(chosen), input, mood),
      searchTerm: chosen.searchTerm, estCostCook: chosen.costCook, estCostOut: chosen.costOut,
    },
    alternatives: alternatives.map((d) => ({ name: d.name, cuisine: d.cuisine, emoji: d.emoji })),
    source: 'demo',
  };
}

function demoWhy(d, { craved, pantry }, input, mood) {
  const reasons = [];
  if (craved.length) reasons.push(`you said you were craving ${input.cravings.trim()}`);
  if (pantry.length) reasons.push(`you've already got ${joinNice(pantry.slice(0, 2))} in the fridge`);
  const moodFits = mood && d.keywords.includes(mood) && input.weather;
  if (mood === 'warm' && moodFits) reasons.push(`it's ${input.weather.trim()} out, so you need something warm and cozy`);
  if (mood === 'fresh' && moodFits) reasons.push(`with it ${input.weather.trim()} outside, something fresh will feel so good`);
  const diets = input.diet.filter((x) => d.diets.has(x));
  if (diets.length) reasons.push(`it's ${joinNice(diets)} just like you need`);
  if (d.mins <= input.timeMinutes) reasons.push(`it comes together in about ${d.mins} minutes, well within your ${input.timeMinutes}-minute window`);
  if (input.recent.length) reasons.push(`it's a nice change from ${input.recent[0]}`);
  if (!reasons.length) reasons.push(`it's a ${input.meal} that never lets anyone down`);
  const chosen = reasons.slice(0, 2);
  const opener = pick(['Okay sweetheart, ', "Alright honey, here's the plan: ", 'Trust me on this one, ', "I've got just the thing: "]);
  const closer = pick([' Go on, you deserve it.', ' Eat well, okay?', ' You can thank me later.', '']);
  return `${opener}${d.name} for ${input.meal} because ${chosen.join(', and ')}.${closer}`;
}

// ---------------------------------------------------------------------------
// Demo: recipe
// ---------------------------------------------------------------------------
const STEPS = {
  stirfry: (m) => [`Prep everything first: cut the ${m} into bite-size pieces, chop the vegetables and whisk the sauce ingredients together. Stir-fries move fast.`, 'Heat a wok or large skillet over high heat with a tablespoon of oil until shimmering.', `Sear the ${m} in a single layer until browned and just cooked through, then move it to a plate.`, 'Stir-fry the garlic, ginger and vegetables for 2 to 3 minutes until crisp-tender.', `Return the ${m}, pour in the sauce and toss until everything is glossy and hot.`, 'Taste, adjust the seasoning and serve right away.'],
  curry: (m) => ['Start the rice so it is ready when the curry is.', 'Warm oil in a heavy pot and cook the onion until soft and golden, about 6 minutes.', 'Add garlic, ginger and the spices or curry paste and stir for a minute until fragrant.', `Add the ${m} and the tomatoes or coconut milk, then bring to a gentle simmer.`, `Simmer 15 to 20 minutes, stirring now and then, until the ${m} is tender and the sauce has thickened.`, 'Season to taste, finish with fresh herbs and serve over the rice.'],
  soup: (m) => ['Heat a little oil or butter in a large pot over medium heat.', 'Soften the onion, garlic and aromatics for 5 minutes.', 'Pour in the broth or tomatoes and bring to a simmer.', `Add the ${m} and simmer until cooked through and the flavors meld, 10 to 20 minutes.`, 'Taste and season with salt, pepper and a squeeze of acid.', 'Ladle into warm bowls and top with herbs or your favorite garnish.'],
  bowl: (m) => ['Cook the rice or grain according to the package and keep it warm.', `Season and cook the ${m} until done, or prep it if it is served raw.`, 'Slice and prep all the vegetable toppings.', 'Stir together the sauce or dressing.', `Build the bowls: grain first, then the ${m} and toppings in neat sections.`, 'Drizzle with sauce, sprinkle with seeds or herbs and dig in.'],
  salad: (m) => [`Season the ${m} and cook it in a hot pan, 5 to 6 minutes per side, then let it rest.`, 'Wash, dry and chop the greens.', 'Toss the greens with the dressing and a squeeze of lemon.', `Slice the ${m} and lay it over the salad.`, 'Finish with cheese, croutons or crunchy toppings and serve.'],
  bake: (m) => ['Preheat the oven to 450°F (230°C).', `Prep the ${m} and the other ingredients, tossing with olive oil, salt and pepper.`, 'Arrange everything on a sheet pan or baking stone in a single layer.', 'Bake until golden and cooked through, rotating the pan halfway.', 'Rest for 5 minutes, then finish with fresh herbs, lemon or basil.', 'Slice or plate and serve hot.'],
  pasta: (m) => ['Bring a big pot of well-salted water to a boil.', 'Cook the pasta until al dente, saving a cup of the pasta water before draining.', `Meanwhile, cook the ${m} in a wide skillet and prepare the sauce.`, 'Toss the drained pasta into the skillet with the sauce, loosening with splashes of pasta water.', 'Finish with cheese and plenty of black pepper and serve immediately.'],
  wrap: (m) => ['Prep the crunchy fillings: slice the vegetables and quick-pickle anything that needs it.', `Season and cook the ${m} until golden and cooked through.`, 'Stir together the sauce.', 'Warm the tortillas, bread or wraps so they are soft and pliable.', `Fill with the ${m}, vegetables and sauce, then roll or fold.`, 'Serve right away with lime wedges or extra sauce.'],
  grill: (m) => [`Pat the ${m} dry and season generously, or marinate if you have time.`, 'Heat a grill or heavy skillet over medium-high heat until very hot.', `Cook the ${m} 3 to 5 minutes per side to your liking.`, 'Let it rest 5 minutes while you finish the sides.', 'Plate with the sides and spoon over any pan juices or sauce.'],
  skillet: (m) => ['Heat a large skillet over medium heat with a little oil or butter.', 'Cook the onion, garlic and vegetables until soft.', `Add the ${m} and cook, stirring, until done.`, 'Add the remaining ingredients and cook until everything comes together.', 'Finish with cheese or fresh herbs and serve straight from the pan.'],
};
const DIET_SWAPS = {
  vegetarian: 'swap the meat or fish for extra-firm tofu or chickpeas',
  vegan: 'use tofu or beans for any meat and olive oil or coconut milk for dairy',
  'gluten-free': 'use gluten-free pasta, bread or tortillas and tamari instead of soy sauce',
  'dairy-free': 'use olive oil instead of butter and a dairy-free cheese or skip it',
  halal: 'use halal-certified meat and skip any pork or wine',
  'low-carb': 'skip the rice, noodles, bread or potatoes and serve it over greens or cauliflower rice',
};

function formatQty(qty, factor) {
  if (factor === 1) return qty;
  const m = qty.match(/^(\d+(?:\.\d+)?)(?:\s+(\d+)\/(\d+)|\/(\d+))?(.*)$/);
  if (!m) return qty;
  let n = Number(m[1]);
  if (m[2]) n += Number(m[2]) / Number(m[3]);
  if (m[4]) n /= Number(m[4]);
  n = Math.round(n * factor * 4) / 4;
  const whole = Math.floor(n), frac = { 0.25: '1/4', 0.5: '1/2', 0.75: '3/4' }[n - whole];
  return `${whole && frac ? `${whole} ${frac}` : frac || Math.max(whole, 0.25)}${m[5]}`;
}

function demoRecipe(dishName, input) {
  const d = findDish(dishName);
  const servings = input.servings;
  const factor = servings / 2;
  const tips = [];
  let recipe;
  if (d) {
    recipe = {
      title: d.name, servings, timeMinutes: d.mins,
      ingredients: d.ingredients.map((i) => ({ item: i.item, qty: formatQty(i.qty, factor) })),
      steps: d.steps || STEPS[d.style](d.main),
    };
    for (const x of input.diet) if (DIET_SWAPS[x] && !d.diets.has(x)) tips.push(`To keep it ${x}, ${DIET_SWAPS[x]}.`);
    const have = pantryMatches(d, input.pantry);
    if (have.length) tips.push(`Nice, you already have ${joinNice(have)}. That's a head start.`);
    if (d.mins > input.timeMinutes) tips.push(`Short on time? Prep the vegetables while everything heats up and you can shave off ~${Math.min(15, d.mins - input.timeMinutes)} minutes.`);
  } else {
    const pantry = list(input.pantry).slice(0, 4);
    recipe = {
      title: cap(String(dishName)), servings, timeMinutes: clamp(input.timeMinutes, 15, 60),
      ingredients: [
        { item: 'your protein of choice', qty: formatQty('1 lb', factor) },
        ...pantry.map((p) => ({ item: p, qty: 'to taste' })),
        { item: 'onion', qty: '1' }, { item: 'garlic', qty: '3 cloves' },
        { item: 'olive oil', qty: '2 tbsp' }, { item: 'salt and pepper', qty: 'to taste' },
      ],
      steps: STEPS.skillet('protein'),
    };
    for (const x of input.diet) if (DIET_SWAPS[x]) tips.push(`To keep it ${x}, ${DIET_SWAPS[x]}.`);
  }
  tips.push('Taste as you go: a pinch of salt or squeeze of lemon at the end makes everything brighter.');
  return { recipe: { ...recipe, tips, sourceUrl: null, image: null }, source: 'demo' };
}

// ---------------------------------------------------------------------------
// Grok (xAI Responses API) with strict JSON schema output
// ---------------------------------------------------------------------------
const S = {
  str: { type: 'string' }, num: { type: 'number' }, int: { type: 'integer' },
  nstr: { type: ['string', 'null'] }, nnum: { type: ['number', 'null'] }, nint: { type: ['integer', 'null'] }, nbool: { type: ['boolean', 'null'] },
  arr: (items) => ({ type: 'array', items }),
  obj: (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false }),
};

function extractOutputText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) return data.output_text;
  const parts = [];
  for (const item of data?.output || []) {
    if (item?.type !== 'message') continue;
    for (const c of item.content || []) if (c?.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('');
}

async function callGrok({ system, user, name, schema, webSearch = false, signal }) {
  if (!XAI_API_KEY) throw new Error('XAI_API_KEY not set');
  const body = {
    model: XAI_MODEL,
    input: [{ role: 'system', content: system }, { role: 'user', content: user }],
    text: { format: { type: 'json_schema', name, schema, strict: true } },
  };
  if (webSearch) { body.tools = [{ type: 'web_search' }]; body.include = ['no_inline_citations']; }
  const res = await fetchWithTimeout('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${XAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }, webSearch ? WEB_TIMEOUT_MS : TIMEOUT_MS);
  if (!res.ok) throw new Error(`xAI HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const text = extractOutputText(await res.json()).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  if (!text) throw new Error('xAI response had no output_text');
  return JSON.parse(text);
}

// Which AI cooks: Grok if its key is set, else Claude, else demo data only.
const AI = XAI_API_KEY ? 'grok' : hasClaude ? 'claude' : null;
const callAI = (opts) => (AI === 'grok'
  ? callGrok(opts)
  : callClaude({ ...opts, timeoutMs: opts.webSearch ? WEB_TIMEOUT_MS : TIMEOUT_MS }));

const DECIDE_SCHEMA = S.obj({
  dish: S.obj({ name: S.str, cuisine: S.str, emoji: S.str, why: S.str, searchTerm: S.str, estCostCook: S.num, estCostOut: S.num }),
  alternatives: S.arr(S.obj({ name: S.str, cuisine: S.str, emoji: S.str })),
});
const RECIPE_SCHEMA = S.obj({
  title: S.str, servings: S.int, timeMinutes: S.int,
  ingredients: S.arr(S.obj({ item: S.str, qty: S.str })),
  steps: S.arr(S.str), tips: S.arr(S.str), sourceUrl: S.nstr, image: S.nstr,
});
const RESTAURANTS_SCHEMA = S.obj({
  restaurants: S.arr(S.obj({
    name: S.str, rating: S.nnum, reviews: S.nint, priceLevel: S.nint, address: S.str,
    lat: S.nnum, lng: S.nnum, openNow: S.nbool, why: S.str,
  })),
});

async function grokDecide(input, signal) {
  const out = await callAI({
    name: 'meal_decision',
    schema: DECIDE_SCHEMA,
    signal,
    system: `You are Grokbot, a warm, practical meal planner who decides what someone eats, like a loving mom who knows them well. Pick ONE specific, appealing dish for the requested meal.
Hard rules: respect every diet restriction; never include anything listed in "avoid"; never pick anything in "recent" or a close variant of it; it must be cookable at home within timeMinutes; if "pantry" lists a protein or main ingredient (e.g. beef, chickpeas, salmon), the dish MUST be built around it as the star ingredient unless that conflicts with diet, avoid or recent; otherwise favour pantry items, cravings and the weather; keep restaurant cost in line with budget (1=$ cheap, 2=$$, 3=$$$, 4=$$$$).
Fields: emoji = one food emoji. why = 1-2 warm, friendly sentences like a mom explaining her pick, referencing the user's actual inputs (if the dish uses a pantry item, say so by name). searchTerm = short generic dish term for a restaurant search (e.g. "pad thai"). estCostCook = realistic USD per serving to cook at home at current (late-2026) US grocery prices, counting the ingredients you'd actually need to buy (e.g. a cheeseburger is ~$6-7, not $3). estCostOut = realistic USD per person at a typical US sit-down/fast-casual spot for that dish, including tax and tip (e.g. a burger ~$20). alternatives = exactly 2 other different dishes that also satisfy every hard rule.`,
    user: JSON.stringify(input),
  });
  const d = out?.dish;
  if (!d?.name || !d?.why) throw new Error('AI decide: missing dish');
  if (input.recent.some((r) => sameDish(r, d.name))) throw new Error(`AI decide repeated a recent dish: ${d.name}`);
  const alternatives = (Array.isArray(out.alternatives) ? out.alternatives : [])
    .filter((a) => a?.name && !sameDish(a.name, d.name))
    .slice(0, 2).map((a) => ({ name: str(a.name), cuisine: str(a.cuisine), emoji: str(a.emoji, '🍽️') || '🍽️' }));
  // Pad with diet-safe demo picks (demoDecide never returns a dish that breaks the diet).
  if (alternatives.length < 2) {
    const demo = demoDecide(input);
    const extra = [demo.dish, ...demo.alternatives].filter((a) => !sameDish(a.name, d.name) && !alternatives.some((x) => sameDish(x.name, a.name)));
    alternatives.push(...extra.slice(0, 2 - alternatives.length).map((a) => ({ name: a.name, cuisine: a.cuisine, emoji: a.emoji })));
  }
  return {
    dish: {
      name: str(d.name), cuisine: str(d.cuisine), emoji: str(d.emoji) || '🍽️', why: str(d.why),
      searchTerm: str(d.searchTerm) || str(d.name).toLowerCase(),
      estCostCook: round2(Math.max(0, Number(d.estCostCook) || 0)), estCostOut: round2(Math.max(0, Number(d.estCostOut) || 0)),
    },
    alternatives,
    source: AI,
  };
}

function normalizeRecipe(r, input, fallbackTitle) {
  if (!r || !Array.isArray(r.ingredients) || !Array.isArray(r.steps) || !r.steps.length) throw new Error('AI recipe: malformed');
  return {
    title: str(r.title) || fallbackTitle,
    servings: Number.isInteger(r.servings) && r.servings > 0 ? r.servings : input.servings,
    timeMinutes: Number.isFinite(r.timeMinutes) && r.timeMinutes > 0 ? Math.round(r.timeMinutes) : input.timeMinutes,
    ingredients: r.ingredients.filter((i) => i?.item).map((i) => ({ item: str(i.item), qty: str(i.qty) })),
    steps: r.steps.map((s) => str(s)).filter(Boolean),
    tips: (Array.isArray(r.tips) ? r.tips : []).map((s) => str(s)).filter(Boolean),
    sourceUrl: /^https?:\/\//.test(r.sourceUrl || '') ? r.sourceUrl : null,
    image: /^https?:\/\//.test(r.image || '') ? r.image : null,
  };
}

async function grokRecipe(input, { web, signal }) {
  const constraints = `Dish: ${input.dish}. Servings: ${input.servings}. Max total time: ${input.timeMinutes} minutes. Diet: ${input.diet.join(', ') || 'none'}. Pantry on hand: ${input.pantry || 'unknown'}.`;
  const system = web
    ? 'You find real recipes online. Use web search to find one real, well-reviewed published recipe for the dish that fits the constraints as closely as possible. Report it faithfully: ingredients with quantities, concise numbered-free steps, a couple of helpful tips. sourceUrl MUST be the exact URL of the recipe page you used. image = a direct image URL from that page if you know it, otherwise null.'
    : 'You are Grokbot, a warm home-cooking coach. Write a reliable, tasty recipe for the dish. Use the pantry items wherever sensible, strictly respect the diet, and fit within the time limit. Steps are short imperative sentences without numbering. Tips are practical (substitutions, make-ahead, pantry swaps). sourceUrl and image must be null.';
  const r = await callAI({ name: 'recipe', schema: RECIPE_SCHEMA, system, user: constraints, webSearch: web, signal });
  const recipe = normalizeRecipe(r, input, cap(input.dish));
  if (web && !recipe.sourceUrl) throw new Error('AI web recipe: no sourceUrl');
  if (!web) { recipe.sourceUrl = null; recipe.image = null; }
  return { recipe, source: web ? `${AI}-web` : AI };
}

// ---------------------------------------------------------------------------
// TheMealDB (free, no key)
// ---------------------------------------------------------------------------
const MEAT_CATEGORIES = new Set(['Beef', 'Chicken', 'Lamb', 'Pork', 'Seafood', 'Goat']);
const MEAT_RE = /(?<![\p{L}])(chicken|beef|pork|bacon|ham|lamb|mutton|goat|veal|venison|turkey|duck|sausages?|chorizo|pancetta|prosciutto|salami|pepperoni|gammon|mince|minced meat|steaks?|fish|salmon|tuna|cod|haddock|anchov\w*|sardines?|prawns?|shrimps?|crab|lobster|mussels?|clams?|oysters?|squid|scallops?|gelatine?|lard|suet)(?![\p{L}])/iu;
const NOT_HALAL_RE = /(?<![\p{L}])(pork|bacon|ham|gammon|pancetta|prosciutto|lard|chorizo|salami|pepperoni|wine|beer|sherry|brandy|rum|bourbon|whiske?y|cognac|marsala|mirin|sake)(?![\p{L}])/iu;
const DAIRY_RE = /(?<!(coconut|almond|oat|soy|soya|rice|cashew|peanut|nut|cocoa|shea) )(?<![\p{L}])(milk|butter|cheese|cream|yogh?urt|ghee|parmesan|mozzarella|cheddar|feta|ricotta|mascarpone|cr[eè]me fra[iî]che|buttermilk|paneer|gruy[eè]re)(?![\p{L}])/iu;
const EGG_HONEY_RE = /(?<![\p{L}])(eggs?|egg yolks?|egg whites?|honey|mayonnaise|mayo)(?![\p{L}])/iu;

function mealDbIngredients(m) {
  const out = [];
  for (let i = 1; i <= 20; i++) {
    const item = str(m[`strIngredient${i}`]);
    if (item) out.push({ item, qty: str(m[`strMeasure${i}`]) });
  }
  return out;
}

// Best-effort diet check from TheMealDB category + ingredient names (gluten-free / low-carb aren't checkable).
function mealFitsDiet(m, diet) {
  const items = mealDbIngredients(m).map((i) => i.item);
  const any = (re) => items.some((x) => re.test(x));
  const vegan = diet.includes('vegan');
  if ((vegan || diet.includes('vegetarian')) && (MEAT_CATEGORIES.has(m.strCategory) || any(MEAT_RE))) return false;
  if (diet.includes('halal') && (m.strCategory === 'Pork' || any(NOT_HALAL_RE))) return false;
  if ((vegan || diet.includes('dairy-free')) && any(DAIRY_RE)) return false;
  if (vegan && any(EGG_HONEY_RE)) return false;
  return true;
}

// Dish-name similarity for TheMealDB results: "Spicy Weeknight Lasagne" -> "Lasagne" is fine,
// "Chicken Burrito Bowl" -> "Noodle bowl salad" or "Chicken Tikka Masala" -> "Recheado Masala Fish" is not.
const normName = (w) => (w.length > 4 ? w.replace(/[ae]$/, '') : w); // lasagna/lasagne, masala
const nameSet = (s) => new Set(s.split(' ').map((w) => normName(singular(w))));
const NAME_STOP = nameSet(('a an and the with without of in on for to or de la le el al alla au style classic easy quick simple best homemade home made '
  + 'weeknight spicy mild sweet sour savory savoury crispy creamy cheesy healthy fresh light hearty cozy one pot pan sheet mom mum my our '
  + 'bowl salad soup plate platter dish meal wrap sandwich'));
const NAME_COMMON = nameSet(('chicken beef pork lamb mutton goat fish seafood salmon tuna cod shrimp prawn crab tofu egg turkey duck paneer '
  + 'vegetable veggie vegan vegetarian bean lentil chickpea rice noodle pasta potato tomato mushroom cheese garlic lemon herb '
  + 'curry masala stew sauce fried roast roasted grilled baked braised stir fry steamed pie tart cake bread '
  + 'spaghetti penne linguine fettuccine tagliatelle macaroni rigatoni pizza burger taco burrito tortilla quesadilla'));
const NAME_PROTEINS = nameSet('chicken beef pork lamb mutton goat fish salmon tuna cod shrimp prawn crab tofu turkey duck paneer bean lentil chickpea');
const nameWords = (s) => [...new Set(tokens(s).map(normName))].filter((w) => w.length >= 3 && !NAME_STOP.has(w));
const distinctive = (ws) => ws.filter((w) => !NAME_COMMON.has(w) && !NAME_PROTEINS.has(w));

function nameMatchScore(wanted, candidate) {
  const want = nameWords(wanted), got = nameWords(candidate);
  const shared = want.filter((w) => got.includes(w));
  const wantP = want.filter((w) => NAME_PROTEINS.has(w)), gotP = got.filter((w) => NAME_PROTEINS.has(w));
  if (wantP.length && gotP.length && !wantP.some((w) => gotP.includes(w))) return 0; // chicken dish != fish dish
  const dist = distinctive(shared).length;
  // Accept: every meaningful requested word, or 2+ shared words, or 1 distinctive one ("lasagne", "carbonara").
  return shared.length && (shared.length === want.length || shared.length >= 2 || dist >= 1) ? shared.length + dist : 0;
}

async function mealDbSearch(q, signal) {
  const res = await fetchWithTimeout(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(q)}`, { signal }, MEALDB_TIMEOUT_MS);
  if (!res.ok) throw new Error(`TheMealDB HTTP ${res.status}`);
  return (await res.json())?.meals || [];
}

function splitInstructions(text) {
  let lines = String(text || '').split(/\r?\n+/)
    .map((l) => l.replace(/^\s*(step\s*\d+\s*[:.)-]?|\d+\s*[.):-]|[-*•▢])\s*/i, '').trim())
    .filter((l) => l && !/^(step\s*)?\d+$/i.test(l));
  if (lines.length <= 2) lines = lines.flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-Z])/)).map((s) => s.trim()).filter(Boolean);
  return lines;
}

async function mealDbRecipe(input, signal) {
  const dish = input.dish.trim();
  // Full name first, then up to two distinctive words ("Spicy Weeknight Lasagne" -> "lasagne"),
  // but only accept a result whose name really matches the requested dish.
  const queries = [dish, ...distinctive(nameWords(dish)).sort((a, b) => b.length - a.length).slice(0, 2)
    .map((w) => tokens(dish).find((t) => t.startsWith(w)) || w)];
  const tried = new Set();
  for (const q of queries) {
    if (tried.has(q.toLowerCase())) continue;
    tried.add(q.toLowerCase());
    const meals = (await mealDbSearch(q, signal))
      .filter((m) => m?.strMeal && mealFitsDiet(m, input.diet))
      .map((m) => ({ m, score: m.strMeal.toLowerCase() === dish.toLowerCase() ? Infinity : nameMatchScore(dish, m.strMeal) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (!meals.length) continue;
    const { m } = meals[0];
    const ingredients = mealDbIngredients(m);
    const steps = splitInstructions(m.strInstructions);
    return {
      recipe: {
        title: m.strMeal, servings: input.servings, timeMinutes: clamp(steps.length * 5, 15, 90),
        ingredients, steps,
        tips: [m.strArea && m.strCategory ? `A ${m.strArea} ${m.strCategory.toLowerCase()} classic from TheMealDB.` : 'Recipe from TheMealDB.'],
        sourceUrl: str(m.strSource) || str(m.strYoutube) || null,
        image: str(m.strMealThumb) || null,
      },
      source: 'themealdb',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Restaurants
// ---------------------------------------------------------------------------
const PRICE_MAP = { PRICE_LEVEL_FREE: 1, PRICE_LEVEL_INEXPENSIVE: 1, PRICE_LEVEL_MODERATE: 2, PRICE_LEVEL_EXPENSIVE: 3, PRICE_LEVEL_VERY_EXPENSIVE: 4 };

function restaurantWhy(r, term) {
  const bits = [];
  if (r.rating != null && r.reviews != null) bits.push(`${r.rating.toFixed(1)}★ across ${r.reviews.toLocaleString('en-US')} reviews`);
  else if (r.rating != null) bits.push(`rated ${r.rating.toFixed(1)}★`);
  if (r.reviews >= 800) bits.push('a proven crowd favorite');
  if (r.distanceMeters != null) bits.push(r.distanceMeters < 800 ? `a short ${Math.max(1, Math.round(r.distanceMeters / 80))}-min walk away` : `${(r.distanceMeters / 1000).toFixed(1)} km away`);
  if (r.priceLevel) bits.push(`${'$'.repeat(r.priceLevel)} prices`);
  if (r.openNow) bits.push('open right now');
  return `${cap(bits.join(', ') || `a solid local pick`)}. Great spot for ${term}.`;
}

// Bayesian average: pulls ratings with few reviews toward the prior mean.
function rankRestaurants(items, budget, term) {
  const rated = items.filter((r) => r.rating != null);
  const prior = rated.length ? rated.reduce((s, r) => s + r.rating, 0) / rated.length : 4.0;
  const M = 50;
  const score = (r) => (r.rating == null ? prior - 0.5 : (r.rating * (r.reviews || 0) + prior * M) / ((r.reviews || 0) + M));
  return items
    .filter((r) => r.priceLevel == null || r.priceLevel <= budget)
    .map((r) => ({ r, s: score(r) }))
    .sort((a, b) => b.s - a.s || (a.r.distanceMeters ?? 1e9) - (b.r.distanceMeters ?? 1e9))
    .slice(0, 5)
    .map(({ r }) => ({
      name: r.name, rating: r.rating, reviews: r.reviews, priceLevel: r.priceLevel, address: r.address,
      distanceMeters: r.distanceMeters, mapsUrl: r.mapsUrl, openNow: r.openNow,
      why: r.why || restaurantWhy(r, term),
    }));
}

async function googleRestaurants(input, signal) {
  const res = await fetchWithTimeout('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': GOOGLE_PLACES_API_KEY,
      'X-Goog-FieldMask': 'places.displayName,places.rating,places.userRatingCount,places.priceLevel,places.formattedAddress,places.location,places.googleMapsUri,places.currentOpeningHours.openNow',
    },
    body: JSON.stringify({
      textQuery: `${input.searchTerm} restaurant`,
      locationBias: { circle: { center: { latitude: input.lat, longitude: input.lng }, radius: input.radiusMeters } },
      openNow: input.openNow,
      maxResultCount: 20,
    }),
    signal,
  }, GOOGLE_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Google Places HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const places = (await res.json())?.places || [];
  const items = places.map((p) => {
    const lat = p.location?.latitude, lng = p.location?.longitude;
    const name = p.displayName?.text || 'Unknown';
    return {
      name, rating: numOrNull(p.rating), reviews: numOrNull(p.userRatingCount), priceLevel: PRICE_MAP[p.priceLevel] ?? null,
      address: p.formattedAddress || '',
      distanceMeters: Number.isFinite(lat) && Number.isFinite(lng) ? haversine(input.lat, input.lng, lat, lng) : null,
      mapsUrl: p.googleMapsUri || mapsSearchUrl(`${name} ${p.formattedAddress || ''}`),
      openNow: typeof p.currentOpeningHours?.openNow === 'boolean' ? p.currentOpeningHours.openNow : null,
    };
  });
  // locationBias is only a hint, so drop places outside the radius (stretch to 1.5x if that leaves too few).
  const within = (k) => items.filter((r) => r.distanceMeters == null || r.distanceMeters <= input.radiusMeters * k);
  let nearby = within(1);
  if (nearby.length < 3) nearby = within(1.5);
  const restaurants = rankRestaurants(nearby, input.budget, input.searchTerm);
  if (!restaurants.length) throw new Error('Google Places: no results within radius and budget');
  return { restaurants, source: 'google' };
}

async function osmRestaurants(input, signal) {
  const dish = findDish(input.searchTerm) || findDish(input.dish);
  const restaurants = await fetchOsmRestaurants({
    dish: input.dish,
    searchTerm: input.searchTerm,
    cuisine: dish?.cuisine,
    lat: input.lat,
    lng: input.lng,
    radiusMeters: input.radiusMeters,
    budget: input.budget,
    openNow: input.openNow,
    signal,
  });
  if (!restaurants.length) throw new Error('OpenStreetMap: no matching places nearby');
  return { restaurants, source: 'openstreetmap' };
}

async function grokRestaurants(input, signal) {
  const out = await callAI({
    name: 'restaurants',
    signal,
    schema: RESTAURANTS_SCHEMA,
    webSearch: true,
    system: `You are a local food scout. Use web search (Google Maps, Yelp, TripAdvisor, local food press) to find REAL, currently operating restaurants that serve the requested dish near the given coordinates. Never invent places. Prefer top-rated places with many reviews within the radius. Return up to 8.
rating = star rating 0-5 or null; reviews = review count or null; priceLevel = 1-4 ($ to $$$$) or null; address = full street address; lat/lng = coordinates if known else null; openNow = null unless you are sure; why = one short friendly sentence on why it is a great pick for this dish.`,
    user: `Dish: ${input.dish || input.searchTerm} (search term: "${input.searchTerm}"). Location: latitude ${input.lat}, longitude ${input.lng}. Radius: ${input.radiusMeters} m. Max price level: ${input.budget} (${'$'.repeat(input.budget)}).${input.openNow ? ' Must be open now.' : ''}`,
  });
  const items = (out?.restaurants || []).filter((r) => r?.name).map((r) => {
    const name = str(r.name), address = str(r.address);
    const lat = numOrNull(r.lat), lng = numOrNull(r.lng);
    const pl = Number.isInteger(r.priceLevel) ? clamp(r.priceLevel, 1, 4) : null;
    return {
      name, address, priceLevel: pl,
      rating: numOrNull(r.rating) != null ? clamp(r.rating, 0, 5) : null,
      reviews: Number.isInteger(r.reviews) && r.reviews >= 0 ? r.reviews : null,
      distanceMeters: lat != null && lng != null ? haversine(input.lat, input.lng, lat, lng) : null,
      mapsUrl: mapsSearchUrl(`${name}, ${address}`),
      openNow: typeof r.openNow === 'boolean' ? r.openNow : null,
      why: str(r.why),
    };
  });
  const restaurants = rankRestaurants(items, input.budget, input.searchTerm);
  if (!restaurants.length) throw new Error('AI restaurants: no results');
  return { restaurants, source: `${AI}-web` };
}

const NAME_PARTS = {
  Thai: ['Basil', 'Lemongrass', 'Siam', 'Tuk Tuk', 'Little Bangkok'], Indian: ['Saffron', 'Masala', 'Tandoor', 'Spice Route', 'Chai'],
  Italian: ['Nonna', 'Trattoria', 'Basilico', 'Forno', 'Piccolo'], Mexican: ['Cantina', 'Taquería', 'Casa Verde', 'El Sol', 'Lime'],
  Japanese: ['Sakura', 'Umami', 'Koi', 'Hinoki', 'Tsuki'], Vietnamese: ['Saigon', 'Pho Real', 'Lotus', 'Mekong', 'Banh'],
  Korean: ['Seoul', 'Kimchi', 'Hanok', 'Gochu', 'Bap'], Chinese: ['Jade', 'Dragon', 'Red Lantern', 'Golden Wok', 'Panda'],
  American: ['Liberty', 'Main Street', 'Blue Plate', 'Hometown', 'Corner'], 'Middle Eastern': ['Sumac', 'Za\'atar', 'Cedar', 'Olive Tree', 'Oasis'],
  Greek: ['Olympia', 'Santorini', 'Athena', 'Mykonos', 'Opa'], Hawaiian: ['Aloha', 'Ohana', 'Kona', 'Lanai', 'Mahalo'],
  French: ['Le Petit', 'Chez Margot', 'La Belle', 'Maison', 'Lumière'], Mediterranean: ['Olive Grove', 'Azure', 'Cypress', 'Aegean', 'Sea Salt'],
  default: ['Golden', 'Corner', 'Lucky', 'Blue Door', 'Happy Fork', 'Copper Pot', 'Little Spoon', 'Harvest', 'Wild Thyme', 'Northside'],
};
const NAME_SUFFIX = ['Kitchen', 'House', 'Eatery', 'Bistro', 'Table', 'Café', 'Bar & Grill', 'Noodle Bar', 'Canteen'];
const STREETS = ['Queen St W', 'King St E', 'Dundas St W', 'College St', 'Spadina Ave', 'Yonge St', 'Bloor St W', 'Ossington Ave', 'Danforth Ave'];

function demoRestaurants(input) {
  const rand = seededRandom(`${input.searchTerm}|${input.lat.toFixed(3)}|${input.lng.toFixed(3)}`);
  const cuisine = findDish(input.searchTerm)?.cuisine || findDish(input.dish)?.cuisine;
  const parts = [...new Set([...(NAME_PARTS[cuisine] || []), ...NAME_PARTS.default])];
  const items = [], used = new Set();
  for (let i = 0; i < 7; i++) {
    // Never run out of parts (that used to yield "undefined Bistro"); fall back to cycling the defaults.
    const part = parts.length ? parts.splice(Math.floor(rand() * parts.length), 1)[0] : NAME_PARTS.default[i % NAME_PARTS.default.length];
    let name = i === 0
      ? `${input.searchTerm.split(/\s+/).filter(Boolean).map(cap).join(' ')} ${['Corner', 'House', 'Spot'][Math.floor(rand() * 3)]}`
      : `${part} ${NAME_SUFFIX[Math.floor(rand() * NAME_SUFFIX.length)]}`;
    while (used.has(name)) name += ' II';
    used.add(name);
    const dist = 150 + rand() * Math.max(300, input.radiusMeters * 0.9 - 150);
    const bearing = rand() * 2 * Math.PI;
    const lat = input.lat + (dist * Math.cos(bearing)) / 111_320;
    const lng = input.lng + (dist * Math.sin(bearing)) / (111_320 * Math.cos((input.lat * Math.PI) / 180) || 1);
    const rating = Math.round((3.9 + rand() * 1.0) * 10) / 10;
    items.push({
      name,
      rating, reviews: Math.round(20 + rand() ** 2 * 2400),
      priceLevel: i === 4 ? null : 1 + Math.floor(rand() * input.budget),
      address: `${100 + Math.floor(rand() * 2800)} ${STREETS[Math.floor(rand() * STREETS.length)]}`,
      distanceMeters: haversine(input.lat, input.lng, lat, lng),
      mapsUrl: mapsSearchUrl(input.searchTerm),
      openNow: input.openNow ? true : rand() > 0.2,
    });
  }
  return { restaurants: rankRestaurants(items, input.budget, input.searchTerm), source: 'demo' };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------
const optStr = (v, field) => { if (v == null) return ''; if (typeof v !== 'string') throw bad(`${field} must be a string`); return v.trim().slice(0, 500); };
const optStrArr = (v, field) => {
  if (v == null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw bad(`${field} must be an array of strings`);
  return v.map((x) => x.trim()).filter(Boolean).slice(0, 30);
};
const optNum = (v, field, def, lo, hi) => {
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw bad(`${field} must be a number between ${lo} and ${hi}`);
  return n;
};
const optBudget = (v) => { const n = optNum(v, 'budget', 2, 1, 4); if (!Number.isInteger(n)) throw bad('budget must be 1, 2, 3 or 4'); return n; };

function parseDecide(b) {
  if (b.meal !== 'lunch' && b.meal !== 'dinner') throw bad('meal must be "lunch" or "dinner"');
  return {
    meal: b.meal, cravings: optStr(b.cravings, 'cravings'),
    diet: optStrArr(b.diet, 'diet').map((x) => x.toLowerCase()), avoid: optStr(b.avoid, 'avoid'),
    budget: optBudget(b.budget), timeMinutes: optNum(b.timeMinutes, 'timeMinutes', 30, 5, 600),
    pantry: optStr(b.pantry, 'pantry'), recent: optStrArr(b.recent, 'recent'), weather: optStr(b.weather, 'weather'),
  };
}

function parseRecipe(b) {
  const dish = optStr(b.dish, 'dish');
  if (!dish) throw bad('dish is required');
  const mode = b.mode ?? 'generate';
  if (mode !== 'generate' && mode !== 'find') throw bad('mode must be "generate" or "find"');
  return {
    dish, mode, diet: optStrArr(b.diet, 'diet').map((x) => x.toLowerCase()),
    timeMinutes: optNum(b.timeMinutes, 'timeMinutes', 30, 5, 600), pantry: optStr(b.pantry, 'pantry'),
    servings: Math.round(optNum(b.servings, 'servings', 2, 1, 20)),
  };
}

function parseRestaurants(b) {
  const dish = optStr(b.dish, 'dish');
  const searchTerm = optStr(b.searchTerm, 'searchTerm') || dish;
  if (!searchTerm) throw bad('dish or searchTerm is required');
  if (typeof b.lat !== 'number' || typeof b.lng !== 'number') throw bad('lat and lng must be numbers');
  if (b.openNow != null && typeof b.openNow !== 'boolean') throw bad('openNow must be a boolean');
  return {
    dish, searchTerm, lat: optNum(b.lat, 'lat', 0, -90, 90), lng: optNum(b.lng, 'lng', 0, -180, 180),
    budget: optBudget(b.budget), radiusMeters: optNum(b.radiusMeters, 'radiusMeters', 3000, 100, 50000),
    openNow: b.openNow === true,
  };
}

function shortPlaceLabel(hit) {
  const a = hit?.address || {};
  const neighbourhood = a.neighbourhood || a.suburb || a.quarter || a.city_district;
  const city = a.city || a.town || a.village || a.municipality;
  const road = [a.house_number, a.road].filter(Boolean).join(' ');
  const bits = [road || neighbourhood, city].filter(Boolean);
  if (bits.length) return bits.join(', ');
  const display = str(hit?.display_name);
  return display ? display.split(',').slice(0, 2).map((p) => p.trim()).join(', ') : 'that spot';
}

async function nominatim(path, params) {
  const url = new URL(`https://nominatim.openstreetmap.org/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await fetchWithTimeout(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Grokbot/1.0 (hackathon meal planner; local demo)',
    },
  }, MEALDB_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Geocoder HTTP ${res.status}`);
  return res.json();
}

async function geocodeAddress(address) {
  const q = str(address);
  if (!q) throw bad('address is required');
  const params = { q, format: 'json', addressdetails: 1, limit: 1 };
  // Soft Canada bias when the query already smells local.
  if (/toronto|ontario|\bon\b|canada/i.test(q)) params.countrycodes = 'ca';
  const results = await nominatim('search', params);
  const hit = Array.isArray(results) ? results[0] : null;
  const lat = Number(hit?.lat), lng = Number(hit?.lon);
  if (!hit || !Number.isFinite(lat) || !Number.isFinite(lng)) throw bad(`Couldn't find "${q}". Try a street, neighbourhood, or city.`);
  return { lat, lng, label: shortPlaceLabel(hit), address: str(hit.display_name) || q, source: 'nominatim' };
}

async function reverseGeocode(lat, lng) {
  const hit = await nominatim('reverse', {
    lat, lon: lng, format: 'json', addressdetails: 1, zoom: 16,
  });
  if (!hit || hit.error) throw new Error('reverse geocode failed');
  return { lat, lng, label: shortPlaceLabel(hit), address: str(hit.display_name), source: 'nominatim' };
}

// ---------------------------------------------------------------------------
// Route handlers (each falls back to demo data on any failure)
// ---------------------------------------------------------------------------
// Tries each attempt in order (passing an AbortSignal), then the demo fallback. The whole chain is
// capped at ROUTE_DEADLINE_MS: if it runs long, in-flight calls are aborted and the demo result is sent.
async function withFallback(label, attempts, fallback, deadlineMs = ROUTE_DEADLINE_MS) {
  const ctrl = new AbortController();
  const chain = (async () => {
    for (const fn of attempts) {
      if (ctrl.signal.aborted) return null;
      try { const r = await fn(ctrl.signal); if (r) return r; } catch (err) {
        if (!ctrl.signal.aborted) console.error(`[${label}] ${err.name === 'TimeoutError' ? 'timed out' : err.message}`);
      }
    }
    return ctrl.signal.aborted ? null : fallback();
  })();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      console.error(`[${label}] still waiting after ${deadlineMs / 1000}s, answering with demo data`);
      ctrl.abort(new Error('route deadline'));
      try { resolve(fallback()); } catch (err) { reject(err); }
    }, deadlineMs);
  });
  try { return await Promise.race([chain, deadline]); } finally { clearTimeout(timer); }
}

// Startup Grok health check (non-blocking). ok stays null until it finishes.
const grokHealth = { ok: null, error: null, models: [] };

async function checkGrokHealth() {
  if (!XAI_API_KEY) return;
  try {
    const res = await fetchWithTimeout('https://api.x.ai/v1/models', { headers: { Authorization: `Bearer ${XAI_API_KEY}` } }, 10_000);
    if (!res.ok) {
      const text = await res.text();
      let msg; try { msg = JSON.parse(text)?.error; } catch {}
      throw new Error(`xAI HTTP ${res.status}: ${str(msg) || text.slice(0, 200)}`);
    }
    const data = await res.json();
    const models = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    grokHealth.models = models.map((m) => str(m?.id)).filter(Boolean);
    const names = new Set(models.flatMap((m) => [m?.id, ...(Array.isArray(m?.aliases) ? m.aliases : [])]).filter(Boolean));
    Object.assign(grokHealth, { ok: true, error: null });
    if (!names.has(XAI_MODEL)) {
      console.warn(`⚠️  XAI_MODEL "${XAI_MODEL}" is not in your xAI model list; Grok calls will likely fail and fall back to demo data.`
        + ` Available: ${grokHealth.models.slice(0, 8).join(', ') || '(none listed)'}`);
    } else console.log(`   Grok health check ok (${XAI_MODEL} available)`);
  } catch (err) {
    Object.assign(grokHealth, { ok: false, error: err.name === 'TimeoutError' ? 'xAI health check timed out' : err.message });
    console.warn(`⚠️  Grok health check failed: ${grokHealth.error}`);
  }
}

const routes = {
  'GET /api/status': async () => ({
    grok: Boolean(XAI_API_KEY) && grokHealth.ok !== false, places: Boolean(GOOGLE_PLACES_API_KEY),
    model: AI === 'claude' ? `${CLAUDE_MODEL} + ${CLAUDE_WEB_MODEL} (web)` : XAI_MODEL, grokError: grokHealth.error,
    ai: AI === 'grok' ? (grokHealth.ok !== false ? 'grok' : null) : AI,
  }),

  'POST /api/geocode': async (body) => {
    const address = optStr(body.address, 'address');
    if (address) return geocodeAddress(address);
    if (typeof body.lat === 'number' && typeof body.lng === 'number') {
      const lat = optNum(body.lat, 'lat', 0, -90, 90);
      const lng = optNum(body.lng, 'lng', 0, -180, 180);
      try { return await reverseGeocode(lat, lng); }
      catch { return { lat, lng, label: `${lat.toFixed(4)}, ${lng.toFixed(4)}`, address: '', source: 'coords' }; }
    }
    throw bad('Provide an address, or lat and lng');
  },

  'POST /api/decide': async (body) => {
    const input = parseDecide(body);
    return withFallback('decide', AI ? [(signal) => grokDecide(input, signal)] : [], () => demoDecide(input));
  },

  'POST /api/recipe': async (body) => {
    const input = parseRecipe(body);
    const attempts = input.mode === 'find'
      ? [(signal) => mealDbRecipe(input, signal), ...(AI ? [(signal) => grokRecipe(input, { web: true, signal })] : [])]
      : AI ? [(signal) => grokRecipe(input, { web: false, signal })] : [];
    return withFallback(`recipe:${input.mode}`, attempts, () => demoRecipe(input.dish, input));
  },

  'POST /api/restaurants': async (body) => {
    const input = parseRestaurants(body);
    const attempts = [];
    if (GOOGLE_PLACES_API_KEY) attempts.push((signal) => googleRestaurants(input, signal));
    // Free OpenStreetMap before the paid AI web search; AI only runs if OSM finds nothing.
    attempts.push((signal) => osmRestaurants(input, signal));
    if (AI) attempts.push((signal) => grokRestaurants(input, signal));
    return withFallback('restaurants', attempts, () => demoRestaurants(input));
  },
};

// ---------------------------------------------------------------------------
// HTTP plumbing: JSON API + static files
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
};

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function readJsonBody(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, 'Request body too large');
    if (Number(req.headers['content-length']) > limit) { req.resume(); return reject(tooLarge()); }
    // Past the limit: stop buffering and let the handler answer 413 with Connection: close.
    let size = 0, over = false; const chunks = [];
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; chunks.length = 0; reject(tooLarge()); } else chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(bad('Body must be a JSON object'));
        resolve(parsed);
      } catch { reject(bad('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return sendJson(res, 400, { error: 'Bad path' }); }
  if (rel.includes('\0')) return sendJson(res, 400, { error: 'Bad path' });
  let file = path.resolve(PUBLIC_DIR, `.${path.posix.normalize(`/${rel}`)}`);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    let stat = await fs.promises.stat(file);
    if (stat.isDirectory()) { file = path.join(file, 'index.html'); stat = await fs.promises.stat(file); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size, 'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/')) {
      const handler = routes[`${req.method} ${pathname}`];
      if (!handler) {
        const known = Object.keys(routes).some((k) => k.endsWith(` ${pathname}`));
        throw new HttpError(known ? 405 : 404, known ? 'Method not allowed' : 'Not found');
      }
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const data = await handler(body);
      sendJson(res, 200, data);
      console.log(`${req.method} ${pathname} 200 ${data.source ? `[${data.source}] ` : ''}${Date.now() - started}ms`);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, pathname);
    } else {
      sendJson(res, 405, { error: 'Method not allowed' });
    }
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error(`${req.method} ${pathname} failed:`, err);
    else console.log(`${req.method} ${pathname} ${status} ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? 'Internal server error' : err.message }, status === 413 ? { Connection: 'close' } : {});
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`🍽️  Grokbot listening on http://localhost:${PORT}`);
  console.log(`   AI: ${AI === 'grok' ? `Grok (${XAI_MODEL})` : AI === 'claude' ? `Claude (${CLAUDE_MODEL}, web: ${CLAUDE_WEB_MODEL})` : 'off (demo mode)'} · Google Places: ${GOOGLE_PLACES_API_KEY ? 'on' : 'off'}`);
});
checkGrokHealth().catch(() => {});
