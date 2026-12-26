# AgriPredict

AgriPredict is a transparent agricultural decision-support web application built for Indian crop planning across six districts (**Pune, Nashik, and Nagpur** in Maharashtra; **Ludhiana**, Punjab; **Indore**, Madhya Pradesh; and **Mandya**, Karnataka) and six major crops (**Wheat, Rice, Soybeans, Corn, Cotton, and Sugarcane**).

## Implemented Feature's 

- **Rule-Based Yield & Cost Simulator**
  - Estimates harvest (tons/ha, quintals/acre, total farm output) using soil pH, rainfall, nitrogen, season, soil type, and irrigation rules.
  - Displays a **Suitability Index (0–100)** explicitly labeled as a rule-based input alignment score (not a trained ML probability).
  - Surfaces input validation errors/warnings, factors supporting vs limiting yield, and clear methodology/limitation notes.
  - Supports saving and reloading up to 6 comparison scenarios in `localStorage`.
- **Fair 6-Crop Comparison**
  - **Mode A — Same Field Conditions (default):** Evaluates all 6 crops under the exact same user-provided soil pH, rainfall, nitrogen, season, irrigation, district, and farm size.
  - **Mode B — Optimized Growing Conditions (hypothetical):** Clearly labeled seasonal planning mode showing each crop under its preferred season, optimal pH/N, and district average rain.
- **Crop Recommendations**
  - Ranks all 6 crops by overall fit, estimated net profit over A2+FL cost, or lowest upfront direct cost.
  - Includes an illustrative, browser-local seasonal task checklist.
- **Weather Forecast (Open-Meteo)**
  - Fetches live 7-day forecasts and **3-hourly** next-24h intervals via `/api/weather` with server-side 10-minute per-region caching.
  - Computes real daily mean relative humidity (via `relative_humidity_2m_mean` with hourly averaging fallback).
  - Uses request cancellation/sequencing on the client so rapid district switches cannot show stale data.
  - When Open-Meteo is unreachable, falls back to an explicitly labeled **Illustrative Demo Baseline** dated dynamically from today.
- **Pest Risk Scenarios (Illustrative Demo)**
  - Filterable by crop, district, and severity tier (`Low 0–39`, `Medium 40–69`, `High 70–100`).
  - Clearly labeled as illustrative regional scouting scenarios (not live trap telemetry) with safe, non-prescriptive IPM guidance.
- **Unified Farm Decision Report & PDF Export**
  - Reuses the exact live workbench state and calculations (zero duplicated math).
  - Tags every section by provenance (**User Input**, **Official 2024–25 Benchmark**, **Calculated Estimate**, **Live API Result**, **Illustrative Demo**).
  - Exports a multi-page downloadable `.pdf` via `jspdf`.
- **Agronomy Q&A & Briefs**
  - Server-side endpoints (`/api/agri-chat`, `/api/agri-analyze`, `/api/weather-advice`) validate inputs and structured JSON outputs, keep credentials strictly server-side, apply separate rate limits for AI vs weather routes, and never return fabricated fallback answers when unavailable.

## Planned / Not Yet Implemented

- Live satellite imagery (NDVI), drone orthomosaic ingestion, or IoT soil sensor connections.
- Trained machine-learning yield prediction models.
- Live pheromone-trap telemetry or automated SMS/email alerts.
- User accounts, server-side database storage, paid plans, or public REST API/webhooks.

*(The email form in informational modals stores entries only in the browser's `localStorage` as a clearly labeled demo.)*

## Official 2024–25 Benchmark Sources

All crops are harmonized on the **2024–25** crop year and **2024–25** marketing seasons (RMS 2024–25, KMS 2024–25, SS 2024–25). Next-season values (such as Wheat RMS 2025–26 MSP of ₹2,425/q) are stored separately as reference notes so marketing years are not mixed.

- **Yields:** MoA&FW DESAGRI *Agricultural Statistics at a Glance 2024–25*, Economic Survey 2024–25, and ICAR-NSRI (Rice `2.929 t/ha`, Wheat `3.595 t/ha`, Soybeans `1.179 t/ha`, Maize `3.590 t/ha`, Sugarcane `~83.4 t/ha`; Cotton `~1.32 t/ha` seed cotton/kapas converted from `~440 kg/ha` lint at 33.3% ginning out-turn).
- **MSP / FRP & A2+FL Costs:** CACP / PIB releases for RMS 2024–25 (Wheat ₹2,275/q, A2+FL ₹1,128/q), KMS 2024–25 (Paddy ₹2,300/q, Maize ₹2,225/q, Soybean ₹4,892/q, Cotton ₹7,121/q), and SS 2024–25 (Sugarcane FRP ₹340/q, A2+FL ₹164/q).
- **C2 Cost:** Illustrative modeled multiplier over A2+FL representing imputed owned-land rent and fixed capital interest.
- **Note on Rice:** The 2.929 t/ha DESAGRI figure is milled rice equivalent while KMS 2024–25 MSP applies to unmilled paddy; revenue uses the benchmark directly as a conservative proxy and discloses this explicitly in the UI and PDF report.

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Recharts, Lucide React, jsPDF
- **Backend:** Express (`server.ts`) with in-memory weather caching and bucketed rate limiting
- **Weather:** Open-Meteo Forecast API
- **Testing:** Node.js built-in test runner (`node --import tsx --test tests/*.test.ts`)

## Scripts

```bash
npm run dev      # Start dev server (port 3000)
npm test         # Run automated unit tests
npm run lint     # Type-check with tsc --noEmit
npm run build    # Production build into dist/
npm start        # Serve production build via Express
```

## Environment Variables

Configure secrets in your runtime environment (never commit real API keys to `.env` or frontend code):

- `OPENAI_API_KEY` — API key for the server-side agronomy Q&A / analysis endpoint
- `OPENAI_BASE_URL` — HTTPS base URL for the OpenAI-compatible chat completions API
- `OPENAI_MODEL` — Model identifier used server-side
- `GEMINI_API_KEY` — Optional secondary server-side key
- `PORT` — HTTP server port (defaults to `3000`)

## Accessibility & Performance

- Accessible modals with keyboard focus trapping, Escape closing, focus restoration, and background scroll lock.
- Non-color-only status indicators across weather, pest risk tiers, validation banners, and suitability scores.
- Referenced hero and feature images are optimized WebP assets with explicit dimensions, high-priority hero loading, and lazy loading below the fold.
