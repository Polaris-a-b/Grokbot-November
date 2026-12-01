// osm-restaurants.js — real nearby restaurants from OpenStreetMap (Overpass API, no key).
//
//   import { osmRestaurants } from './osm-restaurants.js';
//   const list = await osmRestaurants({ dish, searchTerm, cuisine, lat, lng, radiusMeters, budget, openNow, signal });
//
// Returns up to 5 objects shaped exactly like the frontend contract:
//   { name, rating: null, reviews: null, priceLevel: 1|2|3|4|null, address, distanceMeters, mapsUrl, openNow: boolean|null, why }
// Throws on network / HTTP / Overpass errors (or when the 10 s budget runs out) so the caller can fall back.
// Zero dependencies; uses global fetch / AbortSignal (Node 20+). Set OSM_DEBUG=1 to log which mirror answered.

// Main server plus public mirrors (all listed on wiki.openstreetmap.org/wiki/Overpass_API).
// Two are raced at a time; recently failing mirrors are tried last.
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const USER_AGENT = 'Grokbot-hackathon-demo/1.0 (OpenStreetMap restaurant lookup)';
const TOTAL_BUDGET_MS = 10000; // hard cap for the whole call, across mirrors and both queries
const PARALLEL_MIRRORS = 2;
const HEDGE_AFTER_MS = 4000; // still no answer from the two? also ask one more mirror
const MATCH_LIMIT = 60; // `out center tags 60` for the cuisine/name-filtered query…
const NEAR_RADIUS = 1000; // …plus up to NEAR_LIMIT of those matches within 1 km, so the closest ones aren't cut
const NEAR_LIMIT = 40;
const FAMILY_LIMIT = 20; // looser "same family" matches (e.g. any Asian place for pho), near + full radius
const BROAD_RADIUS_MAX = 1200; // unfiltered "anything nearby" query only runs this close in…
const BROAD_LIMIT = 60;
const BROAD_MIN_REMAINING_MS = 2500; // …and only if there's still this much budget left
const MIRROR_PENALTY_MS = 60 * 1000; // a mirror that just failed is tried last for a minute
const CACHE_TTL_MS = 20 * 60 * 1000; // identical Overpass queries are answered from memory
const CACHE_MAX_ENTRIES = 100;
const MAX_RESULTS = 5;

// ---------------------------------------------------------------------------
// Dish word -> OSM cuisine values.
// k = keywords (matched as whole words, plural s/es allowed) — also used to look for the dish in place names.
// c = OSM cuisine= values that serve it. weak = generic word, only used when nothing specific matched.
// ---------------------------------------------------------------------------
const DISH_MAP = [
  // Vietnamese
  { k: ['pho', 'phở'], c: ['vietnamese', 'pho', 'noodle'] },
  { k: ['banh mi', 'bánh mì'], c: ['vietnamese', 'sandwich'] },
  { k: ['bun cha', 'bun bo hue', 'bun bo', 'bun thit nuong', 'com tam', 'goi cuon', 'spring roll', 'vermicelli bowl', 'bo luc lac'], c: ['vietnamese'] },
  // Japanese
  { k: ['ramen', 'tonkotsu', 'shoyu ramen', 'tsukemen'], c: ['ramen', 'japanese', 'noodle'] },
  { k: ['udon', 'soba'], c: ['japanese', 'udon', 'ramen', 'noodle'] },
  { k: ['sushi', 'sashimi', 'nigiri', 'maki', 'california roll', 'hand roll', 'temaki', 'omakase'], c: ['sushi', 'japanese'] },
  { k: ['teriyaki', 'katsu', 'tonkatsu', 'tempura', 'donburi', 'gyudon', 'katsudon', 'yakitori', 'okonomiyaki', 'takoyaki', 'onigiri', 'japanese curry', 'katsu curry', 'curry rice'], c: ['japanese'] },
  // Hawaiian
  { k: ['poke', 'poke bowl'], c: ['poke', 'hawaiian', 'sushi'] },
  { k: ['loco moco', 'spam musubi', 'kalua pork', 'plate lunch', 'huli huli', 'saimin', 'garlic shrimp'], c: ['hawaiian'] },
  // Thai
  { k: ['pad thai', 'pad see ew', 'pad kee mao', 'drunken noodles', 'larb', 'tom yum', 'tom kha', 'massaman', 'panang', 'green curry', 'red curry', 'yellow curry', 'thai curry', 'khao soi', 'som tam', 'papaya salad', 'pad krapow', 'thai basil', 'mango sticky rice'], c: ['thai'] },
  // Indian
  { k: ['tikka', 'masala', 'tikka masala', 'dal', 'daal', 'dhal', 'biryani', 'paneer', 'korma', 'vindaloo', 'samosa', 'naan', 'tandoori', 'saag', 'palak', 'butter chicken', 'chana', 'chole', 'dosa', 'idli', 'aloo gobi', 'rogan josh', 'chaat', 'pakora', 'thali'], c: ['indian'] },
  // Korean
  { k: ['bulgogi', 'bibimbap', 'japchae', 'kimchi', 'galbi', 'kalbi', 'tteokbokki', 'korean fried chicken', 'korean bbq', 'sundubu', 'kimbap', 'gimbap', 'bossam', 'jjajangmyeon', 'naengmyeon'], c: ['korean'] },
  // Chinese
  { k: ['kung pao', 'chow mein', 'lo mein', 'chow fun', 'mapo tofu', 'general tso', 'orange chicken', 'sweet and sour', 'wonton', 'hot pot', 'peking duck', 'char siu', 'egg roll', 'mongolian beef', 'stir fry', 'fried rice', 'lettuce wraps', 'dan dan', 'beef and broccoli', 'scallion pancake', 'congee'], c: ['chinese'] },
  { k: ['dumpling', 'dim sum', 'xiao long bao', 'soup dumpling', 'bao', 'potsticker', 'gyoza', 'har gow', 'siu mai'], c: ['dumpling', 'dim_sum', 'chinese'] },
  // Mexican
  { k: ['taco', 'tacos', 'burrito', 'burrito bowl', 'enchilada', 'quesadilla', 'tamale', 'carnitas', 'al pastor', 'birria', 'nachos', 'fajita', 'pozole', 'chilaquiles', 'torta', 'elote', 'mole', 'tostada', 'chimichanga', 'sope', 'huarache', 'mexican'], c: ['mexican', 'tex-mex', 'tacos', 'burrito'] },
  { k: ['pupusa'], c: ['salvadoran', 'latin_american'] },
  // Middle Eastern / Greek / Mediterranean
  { k: ['shawarma', 'falafel', 'hummus', 'kebab', 'kabob', 'kebap', 'doner', 'döner', 'shakshuka', 'baba ganoush', 'tabbouleh', 'manakish', 'kofta', 'mezze', 'fattoush', 'shish tawook', 'mansaf'], c: ['middle_eastern', 'lebanese', 'kebab', 'falafel', 'turkish', 'israeli', 'persian'] },
  { k: ['souvlaki', 'gyro', 'gyros', 'moussaka', 'spanakopita', 'greek salad', 'pastitsio', 'dolmades', 'tzatziki', 'loukoumades'], c: ['greek'] },
  { k: ['mediterranean', 'quinoa bowl', 'grain bowl'], c: ['mediterranean'] },
  // Italian
  { k: ['pizza', 'margherita', 'calzone', 'stromboli', 'neapolitan'], c: ['pizza', 'italian'] },
  { k: ['pasta', 'spaghetti', 'lasagna', 'lasagne', 'carbonara', 'fettuccine', 'alfredo', 'risotto', 'gnocchi', 'ravioli', 'pesto', 'bolognese', 'penne', 'linguine', 'rigatoni', 'minestrone', 'tiramisu', 'arancini', 'osso buco', 'cacio e pepe', 'amatriciana', 'chicken parm', 'parmigiana', 'bruschetta', 'tortellini'], c: ['italian'] },
  // American & friends
  { k: ['burger', 'cheeseburger', 'hamburger', 'smash burger', 'sliders'], c: ['burger', 'american'] },
  { k: ['hot dog'], c: ['hot_dog', 'american'] },
  { k: ['bbq', 'barbecue', 'brisket', 'pulled pork', 'ribs', 'smoked'], c: ['barbecue', 'bbq'] },
  { k: ['fried chicken', 'chicken sandwich', 'chicken tenders', 'nuggets', 'chicken wings', 'buffalo wings', 'wings', 'chicken and waffles', 'rotisserie chicken', 'roast chicken'], c: ['chicken', 'fried_chicken', 'wings', 'american'] },
  { k: ['steak', 'ribeye', 'filet mignon', 'prime rib', 'new york strip', 'porterhouse'], c: ['steak_house', 'steak'] },
  { k: ['mac and cheese', 'grilled cheese', 'meatloaf', 'pot roast', 'chicken fried steak', 'caesar salad', 'cobb salad', 'clam chowder', 'chili', 'corn dog', 'tomato soup'], c: ['american', 'diner'] },
  { k: ['philly cheesesteak', 'cheesesteak', 'club sandwich', 'blt', 'reuben', 'po boy', 'hoagie', 'sub', 'panini', 'cuban sandwich'], c: ['sandwich', 'deli'] },
  { k: ['pancakes', 'waffles', 'eggs benedict', 'omelet', 'omelette', 'french toast', 'biscuits and gravy', 'breakfast', 'brunch', 'breakfast burrito', 'hash browns'], c: ['breakfast', 'brunch', 'diner'] },
  // Seafood
  { k: ['fish and chips', 'fish n chips'], c: ['fish_and_chips', 'seafood', 'british'] },
  { k: ['lobster', 'lobster roll', 'crab', 'dungeness', 'oyster', 'oysters', 'cioppino', 'mussels', 'clams', 'scallops', 'seafood boil', 'crawfish'], c: ['seafood', 'fish'] },
  // European / Latin / African / Asian others
  { k: ['steak frites', 'croque monsieur', 'coq au vin', 'ratatouille', 'bouillabaisse', 'quiche', 'french onion soup', 'beef bourguignon', 'duck confit', 'escargot', 'cassoulet', 'nicoise'], c: ['french'] },
  { k: ['crepe', 'crepes', 'crêpe'], c: ['crepe', 'french'] },
  { k: ['paella', 'tapas', 'patatas bravas', 'gambas', 'tortilla espanola', 'churros', 'jamon'], c: ['spanish', 'tapas'] },
  { k: ['adobo', 'sinigang', 'lumpia', 'pancit', 'sisig', 'kare kare', 'lechon', 'halo halo', 'tocino', 'longganisa'], c: ['filipino'] },
  { k: ['jerk chicken', 'jerk', 'oxtail', 'ackee', 'plantains', 'mofongo', 'ropa vieja', 'arroz con pollo', 'curry goat'], c: ['caribbean', 'jamaican', 'cuban', 'puerto_rican'] },
  { k: ['injera', 'doro wat', 'tibs', 'kitfo', 'shiro'], c: ['ethiopian', 'eritrean'] },
  { k: ['ceviche', 'lomo saltado', 'aji de gallina', 'anticuchos', 'pollo a la brasa', 'causa'], c: ['peruvian'] },
  { k: ['arepa', 'arepas', 'empanada', 'empanadas', 'churrasco', 'feijoada', 'picanha'], c: ['latin_american', 'venezuelan', 'colombian', 'argentinian', 'brazilian'] },
  { k: ['laksa', 'nasi goreng', 'rendang', 'satay', 'mee goreng', 'roti canai'], c: ['malaysian', 'indonesian', 'singaporean'] },
  { k: ['momo', 'momos', 'thukpa'], c: ['nepalese', 'tibetan', 'himalayan'] },
  { k: ['pierogi', 'schnitzel', 'bratwurst', 'goulash', 'borscht'], c: ['german', 'polish', 'eastern_european', 'russian', 'ukrainian', 'austrian'] },
  { k: ['vegan', 'vegetarian', 'plant based', 'buddha bowl', 'tempeh'], c: ['vegan', 'vegetarian'] },
  // Generic words: only used if nothing more specific matched.
  { k: ['curry'], c: ['indian', 'thai', 'japanese'], weak: true },
  { k: ['noodle', 'noodles', 'noodle soup'], c: ['noodle', 'chinese', 'vietnamese', 'thai', 'ramen', 'japanese'], weak: true },
  { k: ['sandwich', 'wrap', 'deli'], c: ['sandwich', 'deli'], weak: true },
  { k: ['salad', 'bowl', 'healthy'], c: ['salad', 'healthy'], weak: true },
  { k: ['soup', 'stew', 'chowder'], c: ['soup'], weak: true },
  { k: ['fish', 'salmon', 'shrimp', 'prawn', 'tuna'], c: ['seafood', 'fish'], weak: true },
  { k: ['chicken'], c: ['chicken'], weak: true },
  { k: ['tofu'], c: ['vegetarian', 'vegan', 'chinese', 'korean'], weak: true },
  { k: ['rice', 'rice bowl'], c: ['asian'], weak: true },
];

// Cuisine label (the `cuisine` param, or a primary cuisine) -> wider family used as a softer match.
const CUISINE_FAMILY = {
  thai: ['thai', 'lao', 'asian'],
  vietnamese: ['vietnamese', 'pho', 'asian'],
  japanese: ['japanese', 'sushi', 'ramen', 'udon', 'izakaya', 'asian'],
  ramen: ['ramen', 'japanese', 'noodle'],
  sushi: ['sushi', 'japanese', 'poke'],
  korean: ['korean', 'asian'],
  chinese: ['chinese', 'dim_sum', 'dumpling', 'cantonese', 'sichuan', 'szechuan', 'hunan', 'shanghai', 'taiwanese', 'noodle', 'asian'],
  dumpling: ['dumpling', 'dim_sum', 'chinese'],
  indian: ['indian', 'pakistani', 'nepalese', 'bangladeshi', 'sri_lankan', 'himalayan', 'curry'],
  mexican: ['mexican', 'tex-mex', 'tacos', 'burrito', 'latin_american', 'salvadoran'],
  italian: ['italian', 'pizza', 'italian_pizza'],
  pizza: ['pizza', 'italian'],
  greek: ['greek', 'mediterranean'],
  mediterranean: ['mediterranean', 'greek', 'middle_eastern', 'lebanese', 'turkish', 'israeli', 'persian', 'falafel', 'kebab'],
  middle_eastern: ['middle_eastern', 'lebanese', 'turkish', 'israeli', 'persian', 'kebab', 'falafel', 'arab', 'afghan', 'mediterranean'],
  american: ['american', 'burger', 'diner', 'barbecue', 'bbq', 'sandwich', 'chicken', 'steak_house', 'hot_dog', 'regional', 'southern'],
  burger: ['burger', 'american', 'diner'],
  barbecue: ['barbecue', 'bbq', 'american', 'southern'],
  chicken: ['chicken', 'fried_chicken', 'wings', 'american'],
  steak_house: ['steak_house', 'steak', 'american'],
  seafood: ['seafood', 'fish', 'fish_and_chips', 'sushi'],
  french: ['french', 'crepe', 'brasserie', 'bistro', 'belgian'],
  hawaiian: ['hawaiian', 'poke'],
  poke: ['poke', 'hawaiian', 'sushi'],
  spanish: ['spanish', 'tapas'],
  filipino: ['filipino'],
  caribbean: ['caribbean', 'jamaican', 'cuban', 'puerto_rican'],
  ethiopian: ['ethiopian', 'eritrean'],
  peruvian: ['peruvian', 'latin_american'],
  sandwich: ['sandwich', 'deli'],
  breakfast: ['breakfast', 'brunch', 'diner'],
  vegan: ['vegan', 'vegetarian'],
  vegetarian: ['vegetarian', 'vegan'],
};

// Words in a place's NAME that reveal its cuisine when the cuisine= tag is missing (very common in OSM).
const CUISINE_NAME_WORDS = {
  thai: ['thai', 'siam', 'bangkok'],
  vietnamese: ['vietnamese', 'viet', 'saigon', 'hanoi', 'pho', 'phở', 'banh mi'],
  japanese: ['japanese', 'izakaya', 'teriyaki', 'sushi', 'ramen'],
  sushi: ['sushi'],
  ramen: ['ramen'],
  korean: ['korean', 'seoul'],
  chinese: ['chinese', 'szechuan', 'sichuan', 'hunan', 'canton', 'dim sum', 'dumpling'],
  dumpling: ['dumpling', 'dim sum'],
  indian: ['indian', 'tandoor', 'tandoori', 'masala', 'biryani', 'punjab', 'punjabi', 'bombay', 'mumbai', 'delhi', 'himalayan'],
  mexican: ['mexican', 'taqueria', 'cantina', 'taco', 'burrito', 'mexicana', 'mexico'],
  italian: ['italian', 'trattoria', 'osteria', 'ristorante', 'pasta', 'pizzeria'],
  pizza: ['pizza', 'pizzeria'],
  greek: ['greek', 'gyro', 'souvlaki', 'taverna'],
  middle_eastern: ['shawarma', 'falafel', 'lebanese', 'kebab', 'kabob', 'persian', 'turkish'],
  mediterranean: ['mediterranean'],
  burger: ['burger'],
  barbecue: ['bbq', 'barbecue', 'smokehouse'],
  steak_house: ['steakhouse'],
  chicken: ['chicken', 'wings'],
  seafood: ['seafood', 'oyster', 'crab', 'fish'],
  french: ['french', 'bistro', 'brasserie', 'creperie'],
  hawaiian: ['hawaiian', 'aloha'],
  poke: ['poke'],
  filipino: ['filipino', 'manila'],
  ethiopian: ['ethiopian', 'abyssinia', 'addis'],
  peruvian: ['peruvian', 'peru'],
  spanish: ['spanish', 'tapas'],
  caribbean: ['caribbean', 'jamaican', 'cuban', 'jerk'],
  breakfast: ['breakfast', 'brunch', 'pancake', 'waffle'],
  sandwich: ['sandwich', 'deli'],
  vegan: ['vegan', 'plant based'],
};

// Cuisines that read better lowercased in a sentence ("closest burger spot" vs "closest Thai kitchen").
const DISH_TYPE_CUISINES = new Set(['burger', 'pizza', 'sushi', 'ramen', 'noodle', 'sandwich', 'chicken', 'fried_chicken', 'wings', 'seafood', 'fish', 'barbecue', 'bbq', 'steak_house', 'steak', 'breakfast', 'brunch', 'poke', 'kebab', 'falafel', 'dumpling', 'dim_sum', 'vegan', 'vegetarian', 'hot_dog', 'diner', 'deli', 'tapas', 'crepe', 'pho', 'udon', 'tacos', 'burrito', 'salad', 'soup', 'fish_and_chips', 'healthy', 'regional', 'asian']);
const LABEL_OVERRIDES = { steak_house: 'steakhouse', bbq: 'BBQ', barbecue: 'BBQ', dim_sum: 'dim sum', fish_and_chips: 'fish & chips', 'tex-mex': 'Tex-Mex', hot_dog: 'hot dog', fried_chicken: 'fried chicken' };

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------
const norm = (s) => String(s ?? '')
  .normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const normCuisine = (s) => norm(s).replace(/ /g, '_');
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const reCache = new Map();
const wordRe = (kw) => {
  let re = reCache.get(kw);
  if (!re) reCache.set(kw, (re = new RegExp(`(?:^| )${escRe(norm(kw))}(?:s|es)?(?= |$)`)));
  return re;
};
const hasWord = (text, kw) => !!norm(kw) && wordRe(kw).test(text);
const titleCase = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
const uniq = (arr) => [...new Set(arr.filter(Boolean))];

function cuisineLabel(c) {
  if (!c) return '';
  if (LABEL_OVERRIDES[c]) return LABEL_OVERRIDES[c];
  const words = c.replace(/_/g, ' ');
  return DISH_TYPE_CUISINES.has(c) ? words : titleCase(words);
}

function familyOf(cuisines) {
  return uniq(cuisines.flatMap((c) => CUISINE_FAMILY[c] || [c]));
}

/** Work out what we are looking for: dish words for name matching, primary cuisines, wider family. */
function buildTarget({ dish, searchTerm, cuisine }) {
  const term = norm(searchTerm || dish);
  const text = norm(`${searchTerm || ''} ${dish || ''}`);

  const hits = [];
  for (const entry of DISH_MAP) {
    for (const kw of entry.k) if (hasWord(text, kw)) hits.push({ kw: norm(kw), entry });
  }
  // Drop keywords that are part of a longer matched keyword ("bbq" inside "korean bbq", "chicken" inside "fried chicken").
  const kept = hits.filter((h) => !hits.some((o) => o.kw !== h.kw && o.kw.length > h.kw.length && hasWord(o.kw, h.kw)));
  const strong = kept.filter((h) => !h.entry.weak);
  const used = strong.length ? strong : kept;

  const cuisineParam = cuisine ? normCuisine(cuisine) : '';
  let primary = uniq(used.flatMap((h) => h.entry.c));
  // Generic words like "curry": let the cuisine param pick the right family (Thai curry vs Indian curry).
  if (!strong.length && cuisineParam && primary.includes(cuisineParam)) primary = [cuisineParam];

  const dishWords = uniq(used.map((h) => h.kw).filter((kw) => !['bowl', 'rice', 'healthy', 'chicken', 'fish', 'smoked', 'sub', 'wrap', 'mole'].includes(kw)));
  // The search term itself (e.g. "loco moco") is always worth spotting in a name, if it is reasonably specific.
  if (term && term.split(' ').length <= 3 && term.length >= 3) dishWords.unshift(term);

  const paramFamily = cuisineParam ? familyOf([cuisineParam]) : [];
  const family = uniq([...familyOf(primary), ...paramFamily]).filter((c) => !primary.includes(c));
  return { term: term || 'that', primary, family, dishWords: uniq(dishWords), cuisineParam };
}

// ---------------------------------------------------------------------------
// Overpass
// ---------------------------------------------------------------------------
const ovStr = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const ovWord = (w) => escRe(w).replace(/ /g, '.?'); // "banh mi" also matches "Banh-Mi" / "BanhMi"
// A small [maxsize] (default 512 MB) and short [timeout] help busy servers admit the query sooner.
const OV_HEADER = '[out:json][timeout:8][maxsize:33554432];';
const OV_BASE = '["amenity"~"^(restaurant|fast_food)$"]["name"]';
const ovAround = (lat, lng, r) => `(around:${Math.round(r)},${lat.toFixed(6)},${lng.toFixed(6)})`;

/**
 * Places within the radius whose cuisine tag or name matches the dish. Measured on downtown Toronto: putting the
 * regex filters in the same statement as `around` makes Overpass scan its global tag index (hit the server's
 * own timeout after 11 s), while collecting the area's restaurants into .all first and regex-filtering that set
 * in memory returned in ~2.4 s. Returns null when there's nothing to filter on.
 */
function ovFilters(cuisines, names) {
  const f = [];
  if (cuisines.length) f.push(`["cuisine"~"${ovStr(`(^|;) *(${cuisines.map(escRe).join('|')}) *(;|$)`)}",i]`);
  if (names.length) f.push(`["name"~"${ovStr(`(^|[^a-z0-9])(${names.map(ovWord).join('|')})(s|es)?([^a-z0-9]|$)`)}",i]`);
  return f;
}

function buildMatchQuery(target, lat, lng, radius) {
  const accents = (words) => words.flatMap((w) => DISH_MAP.flatMap((e) => e.k.filter((k) => k !== w && norm(k) === w)));
  // Strong = the dish's own cuisines / dish word in the name. Family = looser relatives, only needed as filler,
  // kept in a separate, smaller output so they can't crowd strong matches out of the capped list.
  const strongNames = uniq([...target.dishWords, ...accents(target.dishWords), ...target.primary.flatMap((c) => CUISINE_NAME_WORDS[c] || [])]);
  const familyNames = uniq(target.family.flatMap((c) => CUISINE_NAME_WORDS[c] || [])).filter((w) => !strongNames.includes(w));
  const strong = ovFilters(target.primary, strongNames);
  const family = ovFilters(target.family, familyNames);
  if (!strong.length && !family.length) return null;

  const around = ovAround(lat, lng, radius);
  const nearAround = ovAround(lat, lng, NEAR_RADIUS);
  // Overpass outputs in OSM-id order, not by distance, so a capped list could skip the closest matches in a dense
  // downtown: for each set, emit its matches within NEAR_RADIUS first (own cap), then the capped full-radius list.
  const emit = (set, nearCap, cap) =>
    `${radius > NEAR_RADIUS ? `nw.${set}${nearAround}->.${set}n;\n.${set}n out center tags ${nearCap};\n` : ''}.${set} out center tags ${cap};\n`;
  let q = `${OV_HEADER}\n(\n  node${around}${OV_BASE};\n  way${around}${OV_BASE};\n)->.all;\n`;
  if (strong.length) q += `(\n  ${strong.map((f) => `nw.all${f};`).join('\n  ')}\n)->.s;\n${emit('s', NEAR_LIMIT, MATCH_LIMIT)}`;
  if (family.length) q += `(\n  ${family.map((f) => `nw.all${f};`).join('\n  ')}\n)->.f;\n${emit('f', FAMILY_LIMIT, FAMILY_LIMIT)}`;
  return q;
}

/** Any named restaurant close by — only used to fill the list when fewer than 3 places match. */
function buildBroadQuery(lat, lng, radius) {
  const around = ovAround(lat, lng, Math.min(radius, BROAD_RADIUS_MAX));
  return `${OV_HEADER}\n(\n  node${around}${OV_BASE};\n  way${around}${OV_BASE};\n);\nout center tags ${BROAD_LIMIT};\n`;
}

// --- mirror health + response cache ---
const mirrorHealth = new Map(); // url -> { okAt, failAt }
function orderedEndpoints() {
  const now = Date.now();
  const rank = (url) => {
    const h = mirrorHealth.get(url) || {};
    const penalized = h.failAt && now - h.failAt < MIRROR_PENALTY_MS && !(h.okAt > h.failAt);
    return penalized ? 1 : 0;
  };
  return ENDPOINTS
    .map((url, i) => ({ url, i, r: rank(url), ok: mirrorHealth.get(url)?.okAt || 0 }))
    .sort((a, b) => a.r - b.r || b.ok - a.ok || a.i - b.i)
    .map((x) => x.url);
}
const markMirror = (url, ok) => mirrorHealth.set(url, { ...mirrorHealth.get(url), [ok ? 'okAt' : 'failAt']: Date.now() });

const responseCache = new Map(); // query -> { at, json }
function cacheGet(query) {
  const hit = responseCache.get(query);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { responseCache.delete(query); return null; }
  return hit.json;
}
function cacheSet(query, json) {
  responseCache.set(query, { at: Date.now(), json });
  while (responseCache.size > CACHE_MAX_ENTRIES) responseCache.delete(responseCache.keys().next().value);
}

async function queryEndpoint(url, query, signal) {
  const host = new URL(url).host;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    body: `data=${encodeURIComponent(query)}`,
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
  let json;
  try { json = await res.json(); } catch { throw new Error(`non-JSON response from ${host}`); }
  if (!json || !Array.isArray(json.elements)) throw new Error(`unexpected response from ${host}`);
  if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) throw new Error(`${host}: ${json.remark.slice(0, 160)}`);
  return json;
}

/**
 * Run one Overpass query: race PARALLEL_MIRRORS mirrors at once (healthiest first); when one fails, start the next
 * unused mirror; first good answer wins and the rest are aborted. Bounded by `deadline` and the caller's `signal`.
 */
function overpass(query, signal, deadline) {
  const cached = cacheGet(query);
  if (cached) return Promise.resolve(cached);
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  if (deadline.aborted) return Promise.reject(new Error('OpenStreetMap (Overpass) lookup failed: 10s budget used up'));

  const done = new AbortController(); // aborts the losers once we have an answer
  const sig = AbortSignal.any([deadline, done.signal, ...(signal ? [signal] : [])]);
  const order = orderedEndpoints();
  const errors = [];

  return new Promise((resolve, reject) => {
    let next = 0;
    let inFlight = 0;
    let settled = false;

    let hedgeTimer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      done.abort();
      fn(value);
    };
    const fail = () => {
      if (signal?.aborted) return finish(reject, signal.reason ?? new Error('Aborted'));
      const untried = order.slice(next).map((u) => new URL(u).host);
      const why = [...errors, ...(untried.length ? [`not tried: ${untried.join(', ')}`] : [])];
      if (deadline.aborted) why.push('10s budget used up');
      finish(reject, new Error(`OpenStreetMap (Overpass) lookup failed: ${why.join('; ')}`));
    };
    const launch = () => {
      if (settled || sig.aborted || next >= order.length) return false;
      const url = order[next++];
      const host = new URL(url).host;
      inFlight++;
      queryEndpoint(url, query, sig).then(
        (json) => {
          markMirror(url, true);
          if (process.env.OSM_DEBUG) console.error(`[osm] answered by ${host}${errors.length ? ` (after: ${errors.join('; ')})` : ''}`);
          cacheSet(query, json);
          finish(resolve, json);
        },
        (err) => {
          inFlight--;
          if (settled) return;
          const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError' || deadline.aborted;
          if (!signal?.aborted) markMirror(url, false);
          errors.push(timedOut ? `timeout from ${host}` : (err?.message || String(err)));
          if (!launch() && inFlight === 0) fail();
        },
      );
      return true;
    };
    for (let i = 0; i < PARALLEL_MIRRORS; i++) launch();
    // Busy mirrors often hang silently instead of failing; if nobody has answered in a while, add one more.
    hedgeTimer = setTimeout(launch, HEDGE_AFTER_MS);
  });
}

// ---------------------------------------------------------------------------
// Place details
// ---------------------------------------------------------------------------
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371008.8;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function priceLevelOf(tags) {
  for (const key of ['price:range', 'price_range', 'price', 'price_level']) {
    const v = tags[key]?.trim();
    if (!v) continue;
    const sym = v.match(/^([$€£¥])\1{0,3}$/u);
    if (sym) return [...v].length;
    if (/^[1-4]$/.test(v) && key === 'price_level') return Number(v);
    const nums = v.replace(/[^\d.\-–]/g, ' ').match(/\d+(?:\.\d+)?/g);
    if (nums && /^[\s$€£]*\d+(?:\.\d+)?\s*(?:[-–]\s*[$€£]?\s*\d+(?:\.\d+)?)?\s*(?:usd|eur|gbp|[$€£])?\s*$/i.test(v)) {
      const top = Math.max(...nums.map(Number));
      if (top > 0) return top <= 15 ? 1 : top <= 30 ? 2 : top <= 60 ? 3 : 4;
    }
  }
  return tags.amenity === 'fast_food' ? 1 : null;
}

function addressOf(tags, lat, lng) {
  const number = tags['addr:housenumber']?.split(/[;,]/)[0].trim(); // "431;435" -> "431"
  const street = [number, tags['addr:street']].filter(Boolean).join(' ');
  if (street) return [street, tags['addr:city']].filter(Boolean).join(', ');
  if (tags['addr:full']) return tags['addr:full'];
  return `Near ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
}

// --- opening_hours: a deliberately small evaluator for the common simple forms. Anything else -> null. ---
const DAY_CODES = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa']; // Date#getDay() order
const DAY_TOKEN = '(?:mo|tu|we|th|fr|sa|su|ph)';
const DAY_SEL_RE = new RegExp(`^(${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?(?:\\s*,\\s*${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?)*)\\s*:?\\s*(.*)$`, 'i');

function expandDays(sel) {
  const days = new Set();
  for (const part of sel.toLowerCase().split(',').map((s) => s.trim())) {
    if (part === 'ph') continue; // public holidays: assume today isn't one
    const [a, b] = part.split('-').map((s) => s.trim());
    const ia = DAY_CODES.indexOf(a);
    if (ia < 0) return null;
    if (!b) { days.add(ia); continue; }
    const ib = DAY_CODES.indexOf(b);
    if (ib < 0) return null;
    for (let d = ia, n = 0; n < 7; d = (d + 1) % 7, n++) { days.add(d); if (d === ib) break; }
  }
  return days;
}

function parseSpans(timePart) {
  const t = timePart.trim().toLowerCase();
  if (t === 'off' || t === 'closed') return [];
  if (t === '24/7' || t === '00:00-24:00') return [[0, 1440]];
  const spans = [];
  for (const piece of t.split(',').map((s) => s.trim())) {
    const m = piece.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const start = Number(m[1]) * 60 + Number(m[2]);
    let end = Number(m[3]) * 60 + Number(m[4]);
    if (start > 1440 || end > 2880 || Number(m[2]) > 59 || Number(m[4]) > 59) return null;
    if (end <= start) end += 1440; // overnight, e.g. 18:00-02:00
    spans.push([start, end]);
  }
  return spans;
}

/** @returns {boolean|null} true/false when `oh` is simple enough to evaluate at `now` (server local time), else null. */
export function evaluateOpeningHours(oh, now = new Date()) {
  if (!oh || typeof oh !== 'string') return null;
  const s = oh.trim();
  if (/^24\/7$/.test(s)) return true;
  if (/["\[\]+|]|\b(?:sh|week|sunrise|sunset|dawn|dusk|easter|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(s)) return null;

  const schedule = Array.from({ length: 7 }, () => []);
  // Split into rules: ";" (later rule overrides those days) and "," followed by a day (additional rule).
  const rules = [];
  for (const semi of s.split(';')) {
    const parts = semi.split(new RegExp(`(?<=\\d|off|closed)\\s*,\\s*(?=${DAY_TOKEN}\\b)`, 'i'));
    parts.forEach((p, idx) => rules.push({ text: p.trim(), additive: idx > 0 }));
  }
  for (const { text, additive } of rules) {
    if (!text) continue;
    let days;
    let timePart;
    if (/^\d/.test(text)) {
      days = new Set([0, 1, 2, 3, 4, 5, 6]);
      timePart = text;
    } else {
      const m = text.match(DAY_SEL_RE);
      if (!m || !m[2]) return null;
      days = expandDays(m[1]);
      if (!days) return null;
      timePart = m[2];
    }
    const spans = parseSpans(timePart);
    if (!spans) return null;
    for (const d of days) schedule[d] = additive ? [...schedule[d], ...spans] : [...spans];
  }

  const dow = now.getDay();
  const mins = now.getHours() * 60 + now.getMinutes();
  if (schedule[dow].some(([a, b]) => mins >= a && mins < b)) return true;
  const yesterday = schedule[(dow + 6) % 7];
  if (yesterday.some(([, b]) => b > 1440 && mins + 1440 < b)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Scoring & copy
// ---------------------------------------------------------------------------
const fmtKm = (m) => `${Math.max(0.1, Math.round(m / 100) / 10).toFixed(1)} km`;

function scorePlace(place, target) {
  const name = place.normName;
  const tagged = (place.tags.cuisine || '').split(';').map(normCuisine).filter(Boolean);
  const fromName = Object.entries(CUISINE_NAME_WORDS).filter(([, words]) => words.some((w) => hasWord(name, w))).map(([c]) => c);
  const inferred = uniq([...tagged, ...fromName]);

  const dishWord = target.dishWords.find((w) => hasWord(name, w));
  const primaryHit = inferred.find((c) => target.primary.includes(c));
  const familyHit = inferred.find((c) => target.family.includes(c));

  let tier = 0;
  if (dishWord) tier = 3;
  else if (primaryHit) tier = 2;
  else if (familyHit) tier = 1;

  // Pick the most useful cuisine word to describe the place.
  // The place's own cuisine tag wins over anything guessed from its name.
  const pickFrom = [
    ...tagged.filter((c) => target.primary.includes(c)),
    ...tagged.filter((c) => target.family.includes(c)),
    primaryHit, familyHit, ...tagged, ...fromName,
  ].filter(Boolean);
  // Prefer a nationality-style label over a dish-type one when we have both ("Vietnamese" over "noodle").
  const label = pickFrom.find((c) => !DISH_TYPE_CUISINES.has(c)) || pickFrom[0]
    || (tier === 3 ? target.primary.find((c) => !DISH_TYPE_CUISINES.has(c)) || target.primary[0] : null);

  // Within the cuisine tier, a match on the dish's first cuisine (burger) beats a secondary one (american):
  // secondary matches are ranked as if 1.5x farther away.
  const bestPrimary = Math.min(...inferred.map((c) => target.primary.indexOf(c)).filter((i) => i >= 0), Infinity);
  const rankDistance = place.distanceMeters * (tier === 2 && bestPrimary > 0 ? 1.5 : 1);
  return { tier, dishWord, label: label || null, rankDistance };
}

function whyFor(r, target, { firstOfTier2 }) {
  const dist = fmtKm(r.distanceMeters);
  const dishLabel = target.term;
  const kind = r.tags.amenity === 'fast_food' ? 'spot' : 'kitchen';
  const lab = cuisineLabel(r.label);
  switch (r.tier) {
    case 3:
      return `${lab ? `${lab[0].toUpperCase()}${lab.slice(1)} ${kind}` : 'Local favorite'} ${dist} away — '${titleCase(r.dishWord)}' is right in the name.`;
    case 2:
      return firstOfTier2
        ? `Closest ${lab} ${kind}, ${dist} away.`
        : `${lab[0].toUpperCase()}${lab.slice(1)} ${kind} ${dist} away — a solid bet for ${dishLabel}.`;
    case 1:
      return `Nothing tagged for ${dishLabel} closer by, but this ${lab} ${kind} ${dist} away is the next best thing.`;
    default:
      return `No ${dishLabel} spots on OpenStreetMap near you, so here's a nearby ${lab ? `${lab} ` : ''}${kind}, ${dist} away — worth asking!`;
  }
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------
/** OSM elements -> filtered candidates sorted by relevance tier, then distance. */
function rankElements(elements, { lat, lng, radius, target, budget, openNow }) {
  const now = new Date();
  const seen = new Set();
  const places = [];
  for (const el of elements) {
    const key = `${el.type}/${el.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tags = el.tags || {};
    const plat = el.lat ?? el.center?.lat;
    const plng = el.lon ?? el.center?.lon;
    if (!tags.name || !Number.isFinite(plat) || !Number.isFinite(plng)) continue;
    if (tags.disused === 'yes' || tags['disused:amenity'] || tags.opening_hours === 'closed') continue;
    const distanceMeters = Math.round(haversine(lat, lng, plat, plng));
    if (distanceMeters > radius * 1.05) continue;
    places.push({ name: tags.name.trim(), normName: norm(tags.name), tags, lat: plat, lng: plng, distanceMeters });
  }

  // The same restaurant is sometimes mapped twice (node + building way): keep the closer one.
  places.sort((a, b) => a.distanceMeters - b.distanceMeters);
  const unique = [];
  const byName = new Map();
  for (const p of places) {
    const same = byName.get(p.normName) || [];
    if (same.some((u) => haversine(u.lat, u.lng, p.lat, p.lng) < 80)) continue;
    same.push(p);
    byName.set(p.normName, same);
    unique.push(p);
  }

  const budgetCap = Number.isInteger(budget) && budget >= 1 && budget <= 4 ? budget : 4;
  return unique
    .map((p) => ({ ...p, priceLevel: priceLevelOf(p.tags), openNow: evaluateOpeningHours(p.tags.opening_hours, now), ...scorePlace(p, target) }))
    .filter((p) => p.priceLevel == null || p.priceLevel <= budgetCap)
    .filter((p) => !openNow || p.openNow !== false)
    .sort((a, b) => b.tier - a.tier || a.rankDistance - b.rankDistance);
}

/**
 * Real nearby restaurants for a dish, from OpenStreetMap via Overpass. No API key. Hard 10 s budget.
 * @param {{dish?: string, searchTerm?: string, cuisine?: string, lat: number, lng: number,
 *          radiusMeters?: number, budget?: 1|2|3|4, openNow?: boolean, signal?: AbortSignal}} opts
 * @returns {Promise<Array<{name: string, rating: null, reviews: null, priceLevel: 1|2|3|4|null, address: string,
 *          distanceMeters: number, mapsUrl: string, openNow: boolean|null, why: string}>>} up to 5, best first
 */
export async function osmRestaurants({ dish, searchTerm, cuisine, lat, lng, radiusMeters = 3000, budget, openNow = false, signal } = {}) {
  lat = Number(lat);
  lng = Number(lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('osmRestaurants: lat/lng required');
  const radius = Math.min(Math.max(Number(radiusMeters) || 3000, 100), 50000);
  const target = buildTarget({ dish, searchTerm, cuisine });
  const ctx = { lat, lng, radius, target, budget, openNow };

  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(TOTAL_BUDGET_MS);
  const elements = [];

  // 1) Places whose cuisine tag or name matches (cheap: filtered server-side, capped at 60).
  const matchQuery = buildMatchQuery(target, lat, lng, radius);
  if (matchQuery) elements.push(...(await overpass(matchQuery, signal, deadline)).elements);
  let candidates = rankElements(elements, ctx);

  // 2) Fewer than 3 matches: also fetch whatever is close by (≤1.2 km), if there's budget left.
  if (candidates.filter((p) => p.tier >= 1).length < 3 && TOTAL_BUDGET_MS - (Date.now() - startedAt) >= BROAD_MIN_REMAINING_MS) {
    try {
      elements.push(...(await overpass(buildBroadQuery(lat, lng, radius), signal, deadline)).elements);
      candidates = rankElements(elements, ctx);
    } catch (err) {
      if (signal?.aborted || !candidates.length) throw err; // nothing to show at all -> let the caller fall back
    }
  }

  const matched = candidates.filter((p) => p.tier >= 1);
  const pool = matched.length >= 3 ? matched : candidates;
  // One branch per chain (the nearest), unless that would leave us short.
  const seenNames = new Set();
  const varied = pool.filter((p) => !seenNames.has(p.normName) && seenNames.add(p.normName));
  const top = [...varied, ...pool.filter((p) => !varied.includes(p))].slice(0, MAX_RESULTS);

  let tier2Seen = false;
  const closestTier2 = Math.min(...top.filter((p) => p.tier === 2).map((p) => p.distanceMeters));
  return top.map((p) => {
    const firstOfTier2 = p.tier === 2 && !tier2Seen && p.distanceMeters <= closestTier2; // only say "Closest" if true
    if (p.tier === 2) tier2Seen = true;
    const address = addressOf(p.tags, p.lat, p.lng);
    const query = address.startsWith('Near ') ? `${p.name} ${p.lat.toFixed(6)},${p.lng.toFixed(6)}` : `${p.name} ${address}`;
    return {
      name: p.name,
      rating: null,
      reviews: null,
      priceLevel: p.priceLevel,
      address,
      distanceMeters: p.distanceMeters,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`,
      openNow: p.openNow,
      why: whyFor(p, target, { firstOfTier2 }),
    };
  });
}

export default osmRestaurants;

// Test hooks.
export const __buildQueriesForTest = (opts, lat, lng, radius) => ({
  match: buildMatchQuery(buildTarget(opts), lat, lng, radius),
  broad: buildBroadQuery(lat, lng, radius),
});
