# 🍲 Grokbot: "What's for dinner?" on autopilot

**Grok Hackathon, November 2026: Automate something in your life.**

Every day, the same question: *what are we eating?* Grokbot answers it for you, the way a
mom would: it looks at what you're craving, what's in the fridge, your diet, your budget,
how much time you have, and what you already ate this week. Then it just **decides**.

Then you choose:

- **🍳 Cook it**: Grok writes a recipe built around what's in your fridge, or finds a real
  recipe online (TheMealDB, with Grok web search as a fallback).
- **🚗 Eat out**: Grokbot finds the best-rated places near you that serve that dish, within
  your budget. Ranking uses a Bayesian-average rating, so a 4.9★ place with 6 reviews
  doesn't beat a 4.6★ place with 2,000.

**The automation:** turn on *Automate it*, and at 11:30 and 17:30 Grokbot decides lunch and
dinner on its own and sends you a notification. You never have to ask.

## Run it

Requires Node 22.9+ (built on Node 26). One dependency (the Anthropic SDK), no build step.

```bash
npm install
cp .env.example .env   # optional: add keys
npm start              # → http://localhost:3000
```

With no keys, it runs in **demo-kitchen mode** with realistic mock data, so the live demo
never breaks on stage.

| Env var | What it unlocks |
| --- | --- |
| `XAI_API_KEY` | Grok picks the meal, writes recipes, and web-searches for recipes and restaurants |
| `XAI_MODEL` | Defaults to `grok-4.7` |
| `ANTHROPIC_API_KEY` | Used when there's no Grok key: Claude does the same jobs (pick, recipes, web search) |
| `CLAUDE_MODEL` / `CLAUDE_WEB_MODEL` | Default `claude-haiku-5-5` for picks and recipes, `claude-sonnet-5-5` for web search |
| `GOOGLE_PLACES_API_KEY` | Real nearby restaurants with ratings and price levels (Places API, New) |

**Eat out without keys:** restaurant search uses **OpenStreetMap** (Overpass) for real places near
you — defaulting to downtown Toronto when location permission is off. Add Google Places or an
xAI key if you want ratings, review counts, and open-now filtering.

## How it works

```
 preferences + fridge + history ──► /api/decide ──► Grok (structured JSON) ──► today's dish
                                                                                   │
                                     ┌─────────────────────────────────────────────┴───┐
                                  Cook it                                           Eat out
                                     │                                                 │
                       /api/recipe (Grok writes one, or                  /api/restaurants (Google Places,
                       TheMealDB → Grok web_search)                      Grok web_search, or OpenStreetMap)
                                                                         → ranked by Bayesian rating / distance
```

- `server.js`: Node server with no framework. Calls Grok through the xAI **Responses API**
  with `json_schema` structured outputs and the `web_search` tool, and falls back to demo
  data on any failure.
- `public/`: vanilla HTML/CSS/JS, styled like mama's kitchen.

## Demo script (2 min)

1. "Every night my roommates and I waste 20 minutes deciding dinner." Open the app.
2. Type *"something cozy"*, add *"chicken, rice, spinach"* to the fridge, and hit **Decide for me**.
3. Read Grok's reason out loud. Hit **Something else** once to show the re-roll.
4. **Cook it → Grok writes a recipe**: it uses your fridge.
5. Go back, pick **Eat out**: you get the top-rated spots nearby within $$.
6. Finish on **Automate it → Test it now**: the notification pops. "I never ask again."
