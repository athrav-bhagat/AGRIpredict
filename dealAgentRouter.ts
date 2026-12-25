import { GoogleGenAI } from "@google/genai";
import express, { type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CropType,
  QUINTALS_PER_TON,
  type RegionName,
  YIELD_BASELINES,
} from "./src/data/agriData.ts";
import {
  type AgentMemoryConstraints,
  type B2bBuyerRfq,
  type BuyerType,
  type DealTaskDraft,
  type DealExecutionTraceStep,
  type ExecutedDealResult,
  type NegotiationRound,
  type WatchdogEventResult,
  applyConstraintsToRfqs,
  buildDealBriefSummaries,
  buildVirtualFpoPool,
  computeSustainabilityImpact,
  getBaselineMsp,
  rankRfqsForFarm,
  validateBuyerRegistration,
} from "./src/data/b2bMarketData.ts";
import { extractJsonObject, stripReasoning } from "./src/utils/aiHelpers.ts";

export const dealAgentRouter = express.Router();
dealAgentRouter.use(express.json({ limit: "32kb" }));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BUYERS_DATA_FILE = path.join(__dirname, "data", "registered_buyers.json");

const VALID_BUYER_TYPES: BuyerType[] = [
  "Processor",
  "Flour Mill",
  "Sugar Mill",
  "Cotton Ginner",
  "FPO Aggregator",
  "Export Packhouse",
];

function loadRegisteredBuyers(): B2bBuyerRfq[] {
  try {
    if (!fs.existsSync(BUYERS_DATA_FILE)) return [];
    const raw = fs.readFileSync(BUYERS_DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as B2bBuyerRfq[]) : [];
  } catch {
    return [];
  }
}

function saveRegisteredBuyers(list: B2bBuyerRfq[]): void {
  try {
    fs.mkdirSync(path.dirname(BUYERS_DATA_FILE), { recursive: true });
    fs.writeFileSync(BUYERS_DATA_FILE, JSON.stringify(list, null, 2), "utf8");
  } catch {
    // Non-fatal in read-only hosts; in-memory array still serves session
  }
}

let registeredBuyersStore: B2bBuyerRfq[] = loadRegisteredBuyers();

// In-memory live buyer RFQ broadcast store (2-device live demo sync)
export interface LiveBuyerRfq {
  id: string;
  buyerName: string;
  buyerType: BuyerType;
  district: RegionName;
  crop: CropType;
  tonsRequired: number;
  offeredPriceInrPerQ: number;
  distanceKm: number;
  pickupWindowDays: number;
  createdAt: string;
}

let liveRfqsStore: LiveBuyerRfq[] = [];

function liveRfqToB2bRfq(item: LiveBuyerRfq): B2bBuyerRfq {
  const moistureMaxPct =
    item.crop === "Sugarcane" ? 75 : item.crop === "Cotton" ? 9 : item.crop === "Rice" ? 15 : 12;
  return {
    id: item.id,
    buyerName: item.buyerName,
    buyerType: item.buyerType,
    region: item.district,
    crop: item.crop,
    requiredTons: item.tonsRequired,
    acceptsMinPoolTons: Math.max(1, Math.min(5, item.tonsRequired)),
    offeredPricePerQuintalInr: item.offeredPriceInrPerQ,
    distanceKm: item.distanceKm,
    transportRatePerTonKmInr: item.crop === "Sugarcane" ? 1.6 : 2.0,
    pickupWindowDays: item.pickupWindowDays,
    moistureMaxPct,
    qualitySpec: `Live Buyer RFQ · ${item.crop}, <=${moistureMaxPct}% moisture`,
    hasCoveredDrying: true,
    alternateUrgentPickup: true,
    town: `${item.district.split(",")[0]} (Live Broadcast)`,
    createdAtIso: item.createdAt,
    provenance: "user-registered",
  };
}

function getAllDynamicBuyers(): B2bBuyerRfq[] {
  return [...liveRfqsStore.map(liveRfqToB2bRfq), ...registeredBuyersStore];
}

interface CommittedDealRecord {
  dealId: string;
  committedAtIso: string;
  buyerName: string;
  region: RegionName;
  crop: CropType;
  farmerTons: number;
  totalPooledTons: number;
  agreedPricePerQuintalInr: number;
  extraProfitVsMspInr: number;
  status: "COMMITTED" | "PMFBY_ALERT";
  whatsappSentReady: boolean;
}

const committedDealsLog: CommittedDealRecord[] = [];

const REGION_COORDS: Record<RegionName, { lat: number; lon: number }> = {
  "Pune, Maharashtra": { lat: 18.5204, lon: 73.8567 },
  "Nashik, Maharashtra": { lat: 19.9975, lon: 73.7898 },
  "Nagpur, Maharashtra": { lat: 21.1458, lon: 79.0882 },
  "Ludhiana, Punjab": { lat: 30.901, lon: 75.8573 },
  "Indore, Madhya Pradesh": { lat: 22.7196, lon: 75.8577 },
  "Mandya, Karnataka": { lat: 12.5218, lon: 76.8951 },
};

const VALID_REGIONS = Object.keys(REGION_COORDS) as RegionName[];
const VALID_CROPS = YIELD_BASELINES.map((b) => b.crop) as CropType[];

const weatherMemo = new Map<
  RegionName,
  {
    expiresAt: number;
    data: {
      provenance: string;
      total7dRainMm: number;
      avgHumidityPct: number;
      maxTempC: number;
    };
  }
>();

function normalizeRegion(raw: unknown): RegionName {
  const s = String(raw || "").trim().toLowerCase();
  const exact = VALID_REGIONS.find((r) => r.toLowerCase() === s);
  if (exact) return exact;
  const prefix = VALID_REGIONS.find((r) => r.toLowerCase().startsWith(s));
  return prefix ?? "Pune, Maharashtra";
}

function normalizeCrop(raw: unknown): CropType {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "maize") return "Corn";
  if (s === "paddy") return "Rice";
  if (s === "soybean") return "Soybeans";
  return VALID_CROPS.find((c) => c.toLowerCase() === s) ?? "Soybeans";
}

function getCleanChatUrl(): string {
  const raw = (process.env.OPENAI_BASE_URL || "https://integrate.api.nvidia.com/v1")
    .trim()
    .replace(/\/+$/, "");
  return raw.endsWith("/chat/completions") ? raw : `${raw}/chat/completions`;
}

function addDaysIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatInrPlain(n: number): string {
  return `Rs. ${new Intl.NumberFormat("en-IN").format(Math.round(n))}`;
}

async function fetchWeatherSafe(region: RegionName) {
  const cached = weatherMemo.get(region);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const { lat, lon } = REGION_COORDS[region];
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,precipitation_sum,relative_humidity_2m_mean` +
    `&forecast_days=7&timezone=Asia%2FKolkata`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      daily?: {
        precipitation_sum?: number[];
        relative_humidity_2m_mean?: number[];
        temperature_2m_max?: number[];
      };
    };
    const rainArr = json.daily?.precipitation_sum ?? [0];
    const humArr = json.daily?.relative_humidity_2m_mean ?? [62];
    const tempArr = json.daily?.temperature_2m_max ?? [31];
    const data = {
      provenance: "Live API (Open-Meteo 7d)",
      total7dRainMm: Number(rainArr.reduce((a, b) => a + (b || 0), 0).toFixed(1)),
      avgHumidityPct: Math.round(humArr.reduce((a, b) => a + (b || 0), 0) / humArr.length),
      maxTempC: Math.round(Math.max(...tempArr)),
    };
    weatherMemo.set(region, { expiresAt: Date.now() + 10 * 60 * 1000, data });
    return data;
  } catch {
    return {
      provenance: "Illustrative Demo Baseline (API Unreachable)",
      total7dRainMm: 22.4,
      avgHumidityPct: 64,
      maxTempC: 32,
    };
  }
}

/**
 * Clean LLM caller:
 * - Uses `max_completion_tokens` (compatible with Groq gpt-oss & modern OpenAI-compatible APIs)
 * - Strips extra fields like `reasoning` before reusing assistant turns
 * - Never sends `name` on role: "tool" messages
 * - Falls back cleanly to Gemini when configured, then deterministic fallback
 */
async function callGroqOrGeminiJson(
  systemPrompt: string,
  userPrompt: string,
  maxCompletionTokens = 950
): Promise<{ ok: true; content: string; mode: string } | { ok: false; reason: string }> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = (process.env.OPENAI_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b").trim();

  if (apiKey && apiKey !== "YOUR_OPENAI_API_KEY" && apiKey.length > 10) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      const cleanMessages = [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ];
      const res = await fetch(getCleanChatUrl(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: cleanMessages,
          temperature: 0.25,
          max_completion_tokens: maxCompletionTokens,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null } }>;
        };
        // Only consume sanitized content (never forward raw `reasoning` field)
        const text = stripReasoning(data.choices?.[0]?.message?.content ?? "");
        if (text) return { ok: true, content: text, mode: `live-llm (${model})` };
      } else {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Try Gemini fallback next if configured
      const geminiKey = process.env.GEMINI_API_KEY?.trim();
      if (geminiKey && geminiKey !== "MY_GEMINI_API_KEY") {
        try {
          const ai = new GoogleGenAI({ apiKey: geminiKey });
          const interaction = await ai.interactions.create({
            model: "gemini-helium",
            input: userPrompt,
            system_instruction: systemPrompt,
            response_format: { type: "text", mime_type: "application/json" },
            generation_config: { thinking_level: "low" },
            store: false,
          });
          const text = stripReasoning(interaction.output_text ?? "");
          if (text) return { ok: true, content: text, mode: "gemini-fallback" };
        } catch {
          return { ok: false, reason: `Primary (${msg}) and Gemini fallback unavailable` };
        }
      }
      return { ok: false, reason: `Primary LLM unavailable (${msg})` };
    }
  }

  return { ok: false, reason: "OPENAI_API_KEY not configured — deterministic engine used" };
}

function buildDeterministicNegotiation(params: {
  buyerName: string;
  crop: CropType;
  region: RegionName;
  baseOfferPerQ: number;
  mspPerQ: number;
  transportPerQ: number;
  pooledTons: number;
  neighborsAdded: number;
  moistureMaxPct: number;
}): {
  rounds: NegotiationRound[];
  finalPricePerQ: number;
  freightSplitAgreed: string;
  freightSavingsPerQ: number;
} {
  const isCane = params.crop === "Sugarcane";
  const bumpHigh = isCane ? 18 : Math.max(40, Math.round(params.baseOfferPerQ * 0.036));
  const bumpFinal = isCane ? 11 : Math.max(25, Math.round(params.baseOfferPerQ * 0.022));
  const openingAsk = params.baseOfferPerQ + bumpHigh;
  const buyerCounter = params.baseOfferPerQ + Math.round(bumpFinal * 0.45);
  const finalPrice = params.baseOfferPerQ + bumpFinal;
  const freightSavingsPerQ = Math.max(isCane ? 3 : 8, Math.round(params.transportPerQ * 0.5));
  const poolNote =
    params.neighborsAdded > 0
      ? `a pooled ${params.pooledTons}t cluster lot (${params.neighborsAdded + 1} farmers)`
      : `a single-origin ${params.pooledTons}t farm lot`;

  const rounds: NegotiationRound[] = [
    {
      round: 1,
      speaker: "Farmer Broker Agent",
      offerPerQuintalInr: openingAsk,
      freightSplit: "Buyer bears 100% farmgate pickup",
      message: `We have ${poolNote} of ${params.crop} in ${params.region.split(",")[0]} ready within your pickup window. Requesting ₹${openingAsk.toLocaleString("en-IN")}/q with buyer-paid pickup, matching clean <${params.moistureMaxPct}% moisture spec.`,
      rationale: "Anchored above listed RFQ using guaranteed bulk volume & unified pickup point.",
    },
    {
      round: 2,
      speaker: "Buyer Procurement Agent",
      offerPerQuintalInr: buyerCounter,
      freightSplit: "50/50 split on consolidated truck",
      message: `${params.buyerName} values reliable ${params.pooledTons}t lots, but ₹${openingAsk.toLocaleString("en-IN")}/q compresses crushing/milling margins. Countering at ₹${buyerCounter.toLocaleString("en-IN")}/q with a 50/50 freight split upon moisture verification.`,
      rationale: "Protects processing margin while offering partial freight sharing for bulk consolidation.",
    },
    {
      round: 3,
      speaker: "Farmer Broker Agent",
      offerPerQuintalInr: finalPrice,
      freightSplit: "50/50 shared pickup (50% freight saved)",
      message: `Agreed on consolidated single-point dispatch and pre-loading moisture check (≤${params.moistureMaxPct}%). Locking final rate at ₹${finalPrice.toLocaleString("en-IN")}/q with 50/50 freight split — saving growers ₹${freightSavingsPerQ}/q on haulage.`,
      rationale: `Secures ₹${(finalPrice - params.mspPerQ).toLocaleString("en-IN")}/q above 2024–25 MSP/FRP plus freight savings.`,
    },
  ];

  return {
    rounds,
    finalPricePerQ: finalPrice,
    freightSplitAgreed: "50/50 Buyer–FPO Shared Pickup",
    freightSavingsPerQ,
  };
}

function buildWhatsappSnippets(params: {
  dealId: string;
  buyerName: string;
  crop: CropType;
  region: RegionName;
  farmerTons: number;
  pooledTons: number;
  neighborsAdded: number;
  agreedPricePerQ: number;
  extraVsMspInr: number;
  freightSplit: string;
  pickupDays: number;
}): { en: string; hi: string; mr: string } {
  const shortDist = params.region.split(",")[0];
  const poolEn =
    params.neighborsAdded > 0
      ? `${params.pooledTons}t Virtual FPO Pool (${params.neighborsAdded + 1} farmers)`
      : `${params.farmerTons}t Direct Lot`;
  const en =
    `*AgriPredict B2B Deal Alert (${params.dealId})*\n` +
    `Buyer: ${params.buyerName}\n` +
    `Crop: ${params.crop} (${shortDist})\n` +
    `Lot: ${poolEn} | Your share: ${params.farmerTons}t\n` +
    `Agreed Rate: Rs. ${params.agreedPricePerQ.toLocaleString("en-IN")}/q (${params.freightSplit})\n` +
    `Extra vs 2024-25 MSP/FRP: +${formatInrPlain(params.extraVsMspInr)}\n` +
    `Pickup Window: ${params.pickupDays} days\n` +
    `Note: Simulated regional RFQ demo offer.`;

  const hi =
    `*AgriPredict B2B सौदा (${params.dealId})*\n` +
    `खरीदार: ${params.buyerName}\n` +
    `फसल: ${params.crop} (${shortDist})\n` +
    `आपका हिस्सा: ${params.farmerTons} टन (कुल पूल: ${params.pooledTons} टन)\n` +
    `तय भाव: रु. ${params.agreedPricePerQ.toLocaleString("en-IN")}/क्विंटल\n` +
    `MSP से अतिरिक्त लाभ: +${formatInrPlain(params.extraVsMspInr)}\n` +
    `पिकअप समय: ${params.pickupDays} दिन (डेमो RFQ डेटा)।`;

  const mr =
    `*AgriPredict B2B करार (${params.dealId})*\n` +
    `खरेदीदार: ${params.buyerName}\n` +
    `पीक: ${params.crop} (${shortDist})\n` +
    `तुमचा वाटा: ${params.farmerTons} टन (एकूण पूल: ${params.pooledTons} टन)\n` +
    `ठरलेला दर: रु. ${params.agreedPricePerQ.toLocaleString("en-IN")}/क्विंटल\n` +
    `MSP पेक्षा अतिरिक्त नफा: +${formatInrPlain(params.extraVsMspInr)}\n` +
    `उचल वेळ: ${params.pickupDays} दिवस (डेमो RFQ माहिती).`;

  return { en, hi, mr };
}

// ---------------------------------------------------------------------------
// POST /api/agent/deal-execute — 4-Tool Autonomous B2B Deal & FPO Pipeline
// ---------------------------------------------------------------------------
dealAgentRouter.post("/api/agent/deal-execute", async (req: Request, res: Response) => {
  const startedAt = Date.now();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const region = normalizeRegion(body.region);
  const crop = normalizeCrop(body.crop);
  const farmAcres = Math.max(0.5, Math.min(500, Number(body.farmAcres) || 5));
  const farmerTons = Number(Math.max(0.5, Number(body.farmerTons) || 4.0).toFixed(1));
  const requestedRfqId = typeof body.rfqId === "string" ? body.rfqId.trim() : "";
  const farmerName = typeof body.farmerName === "string" && body.farmerName.trim()
    ? body.farmerName.trim().slice(0, 50)
    : "Your Farm";

  const rawConstraints = (body.constraints ?? {}) as Record<string, unknown>;
  const appliedConstraints: AgentMemoryConstraints = {
    excludedBuyerIds: Array.isArray(rawConstraints.excludedBuyerIds)
      ? rawConstraints.excludedBuyerIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 20)
      : [],
    excludedBuyerNames: Array.isArray(rawConstraints.excludedBuyerNames)
      ? rawConstraints.excludedBuyerNames.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 20)
      : [],
    minNetPriceInr:
      typeof rawConstraints.minNetPriceInr === "number" &&
      Number.isFinite(rawConstraints.minNetPriceInr) &&
      rawConstraints.minNetPriceInr > 0
        ? Math.round(rawConstraints.minNetPriceInr)
        : null,
    maxDistanceKm:
      typeof rawConstraints.maxDistanceKm === "number" &&
      Number.isFinite(rawConstraints.maxDistanceKm) &&
      rawConstraints.maxDistanceKm > 0
        ? Math.round(rawConstraints.maxDistanceKm)
        : null,
  };

  const trace: DealExecutionTraceStep[] = [];
  let stepNum = 1;

  // TOOL 1: scan_and_rank_b2b_rfqs (includes live broadcast RFQs + registered buyers!)
  let t0 = Date.now();
  const rankedRfqs = rankRfqsForFarm({
    region,
    crop,
    farmerTons,
    extraBuyers: getAllDynamicBuyers(),
  });

  // GAP 1: Persistent Constraint Memory -> Autonomous Self-Replanning
  const constraintResult = applyConstraintsToRfqs(rankedRfqs, appliedConstraints);
  if (constraintResult.active) {
    trace.push({
      step: stepNum++,
      tool: "apply_agent_memory_constraints",
      status: "self_corrected",
      summary: constraintResult.summary,
      durationMs: Math.max(1, Date.now() - t0),
    });
  }

  const eligiblePool = constraintResult.candidates;
  const selectedRfq =
    (!appliedConstraints.excludedBuyerIds.includes(requestedRfqId)
      ? eligiblePool.find((r) => r.id === requestedRfqId)
      : undefined) ?? eligiblePool[0];
  const { mspPerQuintalInr, marketingSeason } = getBaselineMsp(crop);
  trace.push({
    step: stepNum++,
    tool: "scan_and_rank_b2b_rfqs",
    status: "ok",
    summary: `Scanned ${rankedRfqs.length} regional RFQs (${eligiblePool.length} eligible) for ${crop} in ${region.split(",")[0]} — selected ${selectedRfq.buyerName} (${selectedRfq.distanceKm} km, net ₹${selectedRfq.netRealizationPerQuintalInr}/q after ₹${selectedRfq.transportCostPerQuintalInr}/q haulage)`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  // TOOL 2: form_virtual_fpo_pool
  t0 = Date.now();
  const fpoPool = buildVirtualFpoPool({
    region,
    farmerTons,
    targetMoqTons: selectedRfq.requiredTons,
    pricePerQuintalInr: selectedRfq.offeredPricePerQuintalInr,
    transportRatePerTonKmInr: selectedRfq.transportRatePerTonKmInr,
    distanceKm: selectedRfq.distanceKm,
    farmerLabel: farmerName,
  });
  trace.push({
    step: stepNum++,
    tool: "form_virtual_fpo_pool",
    status: fpoPool.needsPooling ? "self_corrected" : "ok",
    summary: fpoPool.needsPooling
      ? `Short of ${selectedRfq.requiredTons}t MOQ — bundled ${fpoPool.neighborsAdded} nearby cluster farmers to reach ${fpoPool.totalPooledTons}t (est. freight saving ₹${fpoPool.sharedTruckSavingsInr.toLocaleString("en-IN")})`
      : `Farmer lot (${farmerTons}t) already satisfies buyer's ${selectedRfq.requiredTons}t MOQ solo`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  // TOOL 3: run_two_agent_negotiation (3-round Broker vs Buyer)
  t0 = Date.now();
  const fallbackNeg = buildDeterministicNegotiation({
    buyerName: selectedRfq.buyerName,
    crop,
    region,
    baseOfferPerQ: selectedRfq.offeredPricePerQuintalInr,
    mspPerQ: mspPerQuintalInr,
    transportPerQ: selectedRfq.transportCostPerQuintalInr,
    pooledTons: fpoPool.totalPooledTons,
    neighborsAdded: fpoPool.neighborsAdded,
    moistureMaxPct: selectedRfq.moistureMaxPct,
  });

  let rounds = fallbackNeg.rounds;
  let finalAgreedPricePerQ = fallbackNeg.finalPricePerQ;
  let freightSplitAgreed = fallbackNeg.freightSplitAgreed;
  let freightSavingsPerQ = fallbackNeg.freightSavingsPerQ;
  let mode = "deterministic-multi-agent";
  let fallbackReason: string | undefined;

  const isCane = crop === "Sugarcane";
  // Tighten anchor when farmer demanded a higher minimum net price via Agent Memory
  const minFloorBoost =
    appliedConstraints.minNetPriceInr !== null &&
    appliedConstraints.minNetPriceInr > selectedRfq.netRealizationPerQuintalInr
      ? Math.min(
          isCane ? 20 : Math.round(selectedRfq.offeredPricePerQuintalInr * 0.045),
          appliedConstraints.minNetPriceInr - selectedRfq.netRealizationPerQuintalInr
        )
      : 0;
  const maxAllowedFinal =
    selectedRfq.offeredPricePerQuintalInr +
    (isCane ? 22 : Math.round(selectedRfq.offeredPricePerQuintalInr * 0.045)) +
    Math.round(minFloorBoost * 0.35);

  if (minFloorBoost > 0) {
    finalAgreedPricePerQ = Math.min(maxAllowedFinal, finalAgreedPricePerQ + Math.round(minFloorBoost * 0.5));
  }

  const llmAttempt = await callGroqOrGeminiJson(
    "You orchestrate a crisp 3-round agricultural B2B negotiation between two agents: 'Farmer Broker Agent' and 'Buyer Procurement Agent'. " +
      "Return ONLY valid JSON (no markdown): " +
      '{ "rounds": [ { "round": 1, "speaker": "Farmer Broker Agent", "offerPerQuintalInr": number, "freightSplit": string, "message": "1-2 concise sentences", "rationale": "short note" }, ' +
      '{ "round": 2, "speaker": "Buyer Procurement Agent", "offerPerQuintalInr": number, "freightSplit": string, "message": "...", "rationale": "..." }, ' +
      '{ "round": 3, "speaker": "Farmer Broker Agent", "offerPerQuintalInr": number, "freightSplit": string, "message": "...", "rationale": "..." } ], ' +
      '"finalPricePerQuintalInr": number, "freightSplitAgreed": string }. ' +
      `Keep finalPricePerQuintalInr strictly between ${selectedRfq.offeredPricePerQuintalInr} and ${maxAllowedFinal}. Use exact lot sizes provided.`,
    JSON.stringify({
      buyer: selectedRfq.buyerName,
      buyerType: selectedRfq.buyerType,
      region,
      crop,
      baseOfferPerQ: selectedRfq.offeredPricePerQuintalInr,
      mspPerQ: mspPerQuintalInr,
      pooledTons: fpoPool.totalPooledTons,
      farmerTons,
      neighborsAdded: fpoPool.neighborsAdded,
      moistureMaxPct: selectedRfq.moistureMaxPct,
      distanceKm: selectedRfq.distanceKm,
    }),
    900
  );

  if (llmAttempt.ok) {
    const parsed = extractJsonObject(llmAttempt.content);
    const rawRounds = parsed?.rounds;
    if (Array.isArray(rawRounds) && rawRounds.length === 3) {
      const sanitized: NegotiationRound[] = [];
      for (let i = 0; i < 3; i++) {
        const r = rawRounds[i] as Record<string, unknown> | undefined;
        if (!r || typeof r.message !== "string") break;
        sanitized.push({
          round: i + 1,
          speaker: i === 1 ? "Buyer Procurement Agent" : "Farmer Broker Agent",
          offerPerQuintalInr: Math.max(
            selectedRfq.offeredPricePerQuintalInr,
            Math.min(
              maxAllowedFinal + (i === 0 ? (isCane ? 8 : 120) : 0),
              Math.round(Number(r.offerPerQuintalInr) || fallbackNeg.rounds[i].offerPerQuintalInr)
            )
          ),
          freightSplit: String(r.freightSplit || fallbackNeg.rounds[i].freightSplit).slice(0, 60),
          message: String(r.message).trim().slice(0, 320),
          rationale: String(r.rationale || fallbackNeg.rounds[i].rationale).trim().slice(0, 140),
        });
      }
      if (sanitized.length === 3) {
        rounds = sanitized;
        const proposedFinal = Number(parsed?.finalPricePerQuintalInr);
        finalAgreedPricePerQ =
          Number.isFinite(proposedFinal)
            ? Math.max(selectedRfq.offeredPricePerQuintalInr, Math.min(maxAllowedFinal, Math.round(proposedFinal)))
            : sanitized[2].offerPerQuintalInr;
        freightSplitAgreed = String(parsed?.freightSplitAgreed || fallbackNeg.freightSplitAgreed).slice(0, 60);
        mode = llmAttempt.mode;
      }
    } else {
      fallbackReason = "Structured negotiation parse fallback — used deterministic 3-round script";
    }
  } else {
    fallbackReason = llmAttempt.reason;
  }

  const adjustedTransportPerQ = Math.max(0, selectedRfq.transportCostPerQuintalInr - freightSavingsPerQ);
  const finalNetPerQ = finalAgreedPricePerQ - adjustedTransportPerQ;
  const farmerQuintals = farmerTons * QUINTALS_PER_TON;
  const finalFarmerTotalNetInr = Math.round(finalNetPerQ * farmerQuintals);
  const extraProfitWonByAgentInr = Math.round(
    (finalNetPerQ - selectedRfq.netRealizationPerQuintalInr) * farmerQuintals
  );
  const extraProfitVsMspInr = Math.round((finalNetPerQ - mspPerQuintalInr) * farmerQuintals);

  trace.push({
    step: stepNum++,
    tool: "run_two_agent_negotiation",
    status: "ok",
    summary: `3-round Broker vs Buyer settled at ₹${finalAgreedPricePerQ.toLocaleString("en-IN")}/q (${freightSplitAgreed}) — agent won +₹${extraProfitWonByAgentInr.toLocaleString("en-IN")} over opening RFQ`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  // TOOL 4: verify_weather_delivery_risk
  t0 = Date.now();
  const wx = await fetchWeatherSafe(region);
  const riskTier: "Low" | "Moderate" | "High" =
    wx.total7dRainMm >= 60 || (wx.avgHumidityPct >= 82 && selectedRfq.moistureMaxPct <= 13)
      ? "High"
      : wx.total7dRainMm >= 25 || wx.avgHumidityPct >= 72
        ? "Moderate"
        : "Low";
  const advisory =
    riskTier === "High"
      ? `7-day rainfall (${wx.total7dRainMm} mm) and ${wx.avgHumidityPct}% humidity threaten ≤${selectedRfq.moistureMaxPct}% moisture spec. Use tarpaulin covers and prioritize early dispatch.`
      : riskTier === "Moderate"
        ? `Light–moderate rain (${wx.total7dRainMm} mm) expected over 7 days. Schedule sun-drying before weighing and confirm dry-floor loading.`
        : `Favorable dry delivery window (${wx.total7dRainMm} mm rain, ${wx.avgHumidityPct}% humidity). Ideal for hitting ≤${selectedRfq.moistureMaxPct}% moisture spec without penalties.`;
  const deliveryClause =
    riskTier === "High"
      ? `Covered loading & moisture grace (+1% tolerance if rained in transit) recommended within ${selectedRfq.pickupWindowDays} days.`
      : `Standard single-point pickup within ${selectedRfq.pickupWindowDays} days; moisture verified ≤${selectedRfq.moistureMaxPct}%.`;

  trace.push({
    step: stepNum++,
    tool: "verify_weather_delivery_risk",
    status: wx.provenance.includes("Live") ? (riskTier === "High" ? "alert" : "ok") : "fallback",
    summary: `${riskTier} delivery risk — ${wx.total7dRainMm} mm rain (7d), ${wx.avgHumidityPct}% humidity [${wx.provenance}]`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  const dealId = `DEAL-${region.slice(0, 3).toUpperCase()}-${Date.now().toString().slice(-5)}`;
  const clusterNames = fpoPool.members
    .filter((m) => !m.isPrimaryFarmer)
    .map((m) => m.village)
    .join(", ");

  const proposedTasks: DealTaskDraft[] = [
    {
      title: fpoPool.needsPooling
        ? `Confirm FPO pickup truck with ${clusterNames}`
        : `Confirm direct dispatch truck (${farmerTons}t)`,
      category: "Harvest Prep",
      targetDate: addDaysIso(2),
      notes: `Deal ${dealId} · Consolidated ${fpoPool.totalPooledTons}t lot for ${selectedRfq.buyerName}. Agreed freight: ${freightSplitAgreed}.`,
    },
    {
      title: `Complete moisture grading check (≤${selectedRfq.moistureMaxPct}%)`,
      category: "Observation",
      targetDate: addDaysIso(Math.max(3, Math.min(7, selectedRfq.pickupWindowDays - 2))),
      notes: `Spec: ${selectedRfq.qualitySpec}. Weather risk: ${riskTier} (${wx.total7dRainMm} mm rain in 7d).`,
    },
    {
      title: `Dispatch ${farmerTons}t lot to ${selectedRfq.buyerName}`,
      category: "Harvest Prep",
      targetDate: addDaysIso(selectedRfq.pickupWindowDays),
      notes: `Agreed rate: ₹${finalAgreedPricePerQ}/q (${freightSplitAgreed}). Net est. payout: ₹${finalFarmerTotalNetInr.toLocaleString("en-IN")}.`,
    },
  ];

  // GAP 2: Formula-backed Sustainability & Community Impact Receipt
  const sustainabilityImpact = computeSustainabilityImpact({
    fpoPool,
    distanceKm: selectedRfq.distanceKm,
    mspPerQuintalInr,
    finalNetPerQuintalInr: finalNetPerQ,
    weatherRiskTier: riskTier,
  });

  // GAP 3: Zero-Cost Multi-Language Deal Briefs (EN / MR / HI)
  const briefSummaries = buildDealBriefSummaries({
    buyerName: selectedRfq.buyerName,
    crop,
    region,
    farmerTons,
    pooledTons: fpoPool.totalPooledTons,
    neighborsAdded: fpoPool.neighborsAdded,
    agreedPricePerQ: finalAgreedPricePerQ,
    extraVsMspInr: extraProfitVsMspInr,
    pickupDays: selectedRfq.pickupWindowDays,
    weatherRiskTier: riskTier,
    rainMm: wx.total7dRainMm,
  });

  const payload: ExecutedDealResult = {
    dealId,
    mode,
    fallbackReason,
    createdAtIso: new Date().toISOString(),
    region,
    crop,
    farmAcres,
    farmerTons,
    mspPerQuintalInr,
    marketingSeason,
    selectedRfq,
    rankedRfqs,
    fpoPool,
    negotiationRounds: rounds,
    openingPricePerQuintalInr: selectedRfq.offeredPricePerQuintalInr,
    finalAgreedPricePerQuintalInr: finalAgreedPricePerQ,
    freightSplitAgreed,
    farmerFreightSavingsPerQuintalInr: freightSavingsPerQ,
    finalNetPerQuintalInr: finalNetPerQ,
    finalFarmerTotalNetInr,
    extraProfitWonByAgentInr,
    extraProfitVsMspInr,
    weatherRisk: {
      provenance: wx.provenance,
      total7dRainMm: wx.total7dRainMm,
      avgHumidityPct: wx.avgHumidityPct,
      maxTempC: wx.maxTempC,
      riskTier,
      advisory,
      deliveryClause,
    },
    proposedTasks,
    whatsappSnippets: {
      en: `${briefSummaries.en}\n(Deal ${dealId} · ${freightSplitAgreed} · Simulated demo RFQ)`,
      hi: `${briefSummaries.hi}\n(सौदा ${dealId} · डेमो RFQ)`,
      mr: `${briefSummaries.mr}\n(करार ${dealId} · डेमो RFQ)`,
    },
    briefSummaries,
    sustainabilityImpact,
    appliedConstraints: constraintResult.active ? appliedConstraints : undefined,
    memoryNote: constraintResult.active ? constraintResult.summary : undefined,
    totalDurationMs: Date.now() - startedAt,
    trace,
    provenanceLabel: "Simulated Regional RFQ Feed & Simulated FPO Cluster",
  };

  return res.json(payload);
});

// ---------------------------------------------------------------------------
// POST /api/agent/event-trigger — Zero-Prompt Autonomous Watchdog
// ---------------------------------------------------------------------------
dealAgentRouter.post("/api/agent/event-trigger", async (req: Request, res: Response) => {
  const startedAt = Date.now();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const eventType: "cloudburst" | "mandi-crash" =
    body.eventType === "mandi-crash" ? "mandi-crash" : "cloudburst";
  const region = normalizeRegion(body.region);
  const crop = normalizeCrop(body.crop);
  const farmerTons = Number(Math.max(0.5, Number(body.farmerTons) || 4.0).toFixed(1));
  const farmerQuintals = farmerTons * QUINTALS_PER_TON;
  const lockedPricePerQ = Number(body.lockedPricePerQuintalInr) || 0;
  const { mspPerQuintalInr } = getBaselineMsp(crop);

  const trace: DealExecutionTraceStep[] = [];
  const rankedRfqs = rankRfqsForFarm({
    region,
    crop,
    farmerTons,
    extraBuyers: getAllDynamicBuyers(),
  });
  const activeDealPrice = lockedPricePerQ > 0 ? lockedPricePerQ : rankedRfqs[0].offeredPricePerQuintalInr;
  const exposureInr = Math.round(activeDealPrice * farmerQuintals);

  if (eventType === "cloudburst") {
    let t0 = Date.now();
    trace.push({
      step: 1,
      tool: "detect_weather_anomaly",
      status: "alert",
      summary: `Simulated alert: 88 mm cloudburst & >90% humidity forecast within 48h in ${region.split(",")[0]} — threatens ${crop} moisture spec`,
      durationMs: Math.max(1, Date.now() - t0),
    });

    t0 = Date.now();
    const alternateBuyer =
      rankedRfqs.find((r) => r.hasCoveredDrying && r.alternateUrgentPickup) ??
      rankedRfqs.find((r) => r.hasCoveredDrying) ??
      null;
    trace.push({
      step: 2,
      tool: "reroute_covered_buyers",
      status: alternateBuyer ? "self_corrected" : "ok",
      summary: alternateBuyer
        ? `Matched covered-drying urgent buyer: ${alternateBuyer.buyerName} (${alternateBuyer.distanceKm} km, net ₹${alternateBuyer.netRealizationPerQuintalInr}/q)`
        : "No covered-drying urgent buyer open — switching straight to PMFBY protection",
      durationMs: Math.max(1, Date.now() - t0),
    });

    t0 = Date.now();
    const deadlineDate = new Date(Date.now() + 72 * 60 * 60 * 1000);
    const pmfbyChecklist = [
      "Capture 4–6 geotagged, timestamped photos of waterlogged/damaged standing crop BEFORE clearing the field.",
      "Do NOT plow, burn, or discard damaged harvest until surveyor inspection or acknowledgment number is issued.",
      "Prepare Land Record (7/12 or Khasra), bank passbook copy, sowing proof & crop insurance policy number.",
      "File loss intimation within 72 hours via PMFBY Crop Insurance App, Krishi Rakshak helpline (14447), or bank branch.",
    ];
    trace.push({
      step: 3,
      tool: "activate_pmfby_72h_shield",
      status: "alert",
      summary: `Generated statutory 72-hour PMFBY Loss Intimation Dossier (deadline: ${deadlineDate.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })})`,
      durationMs: Math.max(1, Date.now() - t0),
    });

    const protectedInr = alternateBuyer
      ? Math.round(alternateBuyer.netRealizationPerQuintalInr * farmerQuintals * 0.92)
      : Math.round(exposureInr * 0.8);

    const proposedTasks: DealTaskDraft[] = [
      {
        title: `URGENT: Tarp & stage ${farmerTons}t ${crop} for early covered pickup`,
        category: "Harvest Prep",
        targetDate: addDaysIso(1),
        notes: alternateBuyer
          ? `Alternate covered buyer: ${alternateBuyer.buyerName} (${alternateBuyer.town}).`
          : "Move harvested lots onto raised dry flooring under double tarpaulin.",
      },
      {
        title: "Take geotagged damage photos (before field clearing)",
        category: "Observation",
        targetDate: addDaysIso(1),
        notes: "Required for PMFBY localized calamity / post-harvest loss claim evidence.",
      },
      {
        title: "Submit PMFBY 72-hour loss intimation (Helpline 14447)",
        category: "Observation",
        targetDate: addDaysIso(2),
        notes: `Strict 72h statutory window ends ${deadlineDate.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
      },
    ];

    const result: WatchdogEventResult = {
      eventId: `EVT-STORM-${Date.now().toString().slice(-5)}`,
      eventType: "cloudburst",
      triggeredAtIso: new Date().toISOString(),
      mode: "autonomous-watchdog-engine",
      headline: "Pre-Harvest Cloudburst Detected (48h) — Rescue & 72h PMFBY Shield Activated",
      severity: "Critical",
      region,
      crop,
      farmerTons,
      exposureInr,
      protectedInr,
      pmfbyDeadlineIso: deadlineDate.toISOString(),
      pmfbyChecklist,
      alternateBuyer,
      actionRecommendation: alternateBuyer
        ? `Reroute immediate harvest to ${alternateBuyer.buyerName} (has covered drying & urgent pickup, ~${formatInrPlain(protectedInr)} salvage value) AND keep the downloaded 72-hour PMFBY Loss Intimation Dossier ready if field damage occurs.`
        : `Prioritize emergency covered storage and submit the 72-hour PMFBY Loss Intimation Dossier before clearing any damaged field.`,
      proposedTasks,
      trace,
      totalDurationMs: Date.now() - startedAt,
      provenanceLabel: "Simulated Event Trigger · Simulated Regional RFQ Feed",
    };

    return res.json(result);
  }

  // Event 2: Sudden Local Mandi Price Drop (-12%)
  let t0 = Date.now();
  const crashedSpotPerQ = Math.round(mspPerQuintalInr * 0.88);
  const spotLossTotalInr = Math.round((mspPerQuintalInr - crashedSpotPerQ) * farmerQuintals);
  const protectedInr = Math.round((activeDealPrice - crashedSpotPerQ) * farmerQuintals);

  trace.push({
    step: 1,
    tool: "detect_mandi_price_shock",
    status: "alert",
    summary: `Simulated local mandi drop (-12%): ${crop} spot price fell to ₹${crashedSpotPerQ.toLocaleString("en-IN")}/q vs 2024–25 MSP ₹${mspPerQuintalInr.toLocaleString("en-IN")}/q`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  t0 = Date.now();
  trace.push({
    step: 2,
    tool: "evaluate_contract_shield",
    status: "self_corrected",
    summary: `Locked B2B rate (₹${activeDealPrice.toLocaleString("en-IN")}/q) shields ₹${protectedInr.toLocaleString("en-IN")} vs crashed spot auction across ${farmerTons}t`,
    durationMs: Math.max(1, Date.now() - t0),
  });

  t0 = Date.now();
  trace.push({
    step: 3,
    tool: "queue_lockin_actions",
    status: "ok",
    summary: "Queued urgent contract lock-in, advance booking & WhatsApp dispatch confirmation",
    durationMs: Math.max(1, Date.now() - t0),
  });

  const proposedTasks: DealTaskDraft[] = [
    {
      title: `URGENT: Lock B2B rate ₹${activeDealPrice}/q with ${rankedRfqs[0].buyerName}`,
      category: "Harvest Prep",
      targetDate: addDaysIso(1),
      notes: `Shields ₹${protectedInr.toLocaleString("en-IN")} against simulated -12% mandi dip (₹${crashedSpotPerQ}/q spot).`,
    },
    {
      title: "Request advance pickup token & confirm moisture window",
      category: "Observation",
      targetDate: addDaysIso(2),
      notes: "Secure written term sheet confirmation prior to market glut arrival.",
    },
    {
      title: "Alert FPO cluster members via WhatsApp dispatch",
      category: "Harvest Prep",
      targetDate: addDaysIso(2),
      notes: `Prevent distressed spot sales (est. -₹${spotLossTotalInr.toLocaleString("en-IN")} vs MSP).`,
    },
  ];

  const result: WatchdogEventResult = {
    eventId: `EVT-PRICE-${Date.now().toString().slice(-5)}`,
    eventType: "mandi-crash",
    triggeredAtIso: new Date().toISOString(),
    mode: "autonomous-watchdog-engine",
    headline: `Local Mandi Dropped -12% — Your B2B FPO Contract Shields ${formatInrPlain(protectedInr)}`,
    severity: "Protected",
    region,
    crop,
    farmerTons,
    exposureInr,
    protectedInr,
    alternateBuyer: rankedRfqs[0],
    actionRecommendation: `Spot mandi dropped to ₹${crashedSpotPerQ.toLocaleString("en-IN")}/q (-₹${(mspPerQuintalInr - crashedSpotPerQ).toLocaleString("en-IN")}/q below MSP). Do NOT sell in open auction — lock in ${rankedRfqs[0].buyerName} at ₹${activeDealPrice.toLocaleString("en-IN")}/q immediately and notify cluster neighbors.`,
    proposedTasks,
    trace,
    totalDurationMs: Date.now() - startedAt,
    provenanceLabel: "Simulated Event Trigger · Simulated Regional RFQ Feed",
  };

  return res.json(result);
});

// ---------------------------------------------------------------------------
// POST /api/agent/deals/commit & GET /api/agent/deals
// ---------------------------------------------------------------------------
dealAgentRouter.post("/api/agent/deals/commit", (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const record: CommittedDealRecord = {
    dealId: String(b.dealId || `DEAL-${Date.now()}`),
    committedAtIso: new Date().toISOString(),
    buyerName: String(b.buyerName || "Regional Buyer").slice(0, 80),
    region: normalizeRegion(b.region),
    crop: normalizeCrop(b.crop),
    farmerTons: Number(b.farmerTons) || 4,
    totalPooledTons: Number(b.totalPooledTons) || Number(b.farmerTons) || 4,
    agreedPricePerQuintalInr: Number(b.agreedPricePerQuintalInr) || 0,
    extraProfitVsMspInr: Number(b.extraProfitVsMspInr) || 0,
    status: b.status === "PMFBY_ALERT" ? "PMFBY_ALERT" : "COMMITTED",
    whatsappSentReady: true,
  };
  committedDealsLog.unshift(record);
  res.json({ ok: true, record, totalDeals: committedDealsLog.length });
});

dealAgentRouter.get("/api/agent/deals", (_req: Request, res: Response) => {
  res.json({ deals: committedDealsLog.slice(0, 20) });
});

// ---------------------------------------------------------------------------
// Open Buyer Registry (No Login — Persisted to data/registered_buyers.json)
// ---------------------------------------------------------------------------
dealAgentRouter.get("/api/buyers", (req: Request, res: Response) => {
  const regionFilter = typeof req.query.region === "string" ? req.query.region.trim() : "";
  const cropFilter = typeof req.query.crop === "string" ? req.query.crop.trim() : "";
  const list = registeredBuyersStore.filter((b) => {
    if (regionFilter && b.region !== regionFilter) return false;
    if (cropFilter && b.crop !== cropFilter) return false;
    return true;
  });
  res.json({ buyers: list, total: registeredBuyersStore.length });
});

dealAgentRouter.post("/api/buyers/register", (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const check = validateBuyerRegistration({
    buyerName: typeof body.buyerName === "string" ? body.buyerName : undefined,
    contactPhone: typeof body.contactPhone === "string" ? body.contactPhone : undefined,
    town: typeof body.town === "string" ? body.town : undefined,
    requiredTons: Number(body.requiredTons),
    offeredPricePerQuintalInr: Number(body.offeredPricePerQuintalInr),
    distanceKm: body.distanceKm !== undefined ? Number(body.distanceKm) : 25,
    pickupWindowDays: body.pickupWindowDays !== undefined ? Number(body.pickupWindowDays) : 10,
  });

  if (!check.ok) {
    res.status(400).json({ error: check.error });
    return;
  }

  const region = normalizeRegion(body.region);
  const crop = normalizeCrop(body.crop);
  const buyerType: BuyerType = VALID_BUYER_TYPES.includes(body.buyerType as BuyerType)
    ? (body.buyerType as BuyerType)
    : "Processor";
  const town =
    typeof body.town === "string" && body.town.trim()
      ? body.town.trim().slice(0, 60)
      : region.split(",")[0];
  const requiredTons = Number(Math.max(1, Number(body.requiredTons)).toFixed(1));
  const moistureMaxPct = Number(
    Math.min(75, Math.max(7, Number(body.moistureMaxPct) || (crop === "Sugarcane" ? 75 : 12.5)))
  );

  const created: B2bBuyerRfq = {
    id: `BUY-${region.slice(0, 3).toUpperCase()}-${Date.now().toString().slice(-5)}`,
    buyerName: String(body.buyerName).trim().slice(0, 80),
    buyerType,
    region,
    crop,
    requiredTons,
    acceptsMinPoolTons: Math.max(1, Math.min(5, requiredTons)),
    offeredPricePerQuintalInr: Math.round(Number(body.offeredPricePerQuintalInr)),
    distanceKm: Math.round(Number(body.distanceKm ?? 25)),
    transportRatePerTonKmInr: crop === "Sugarcane" ? 1.6 : 2.0,
    pickupWindowDays: Math.round(Number(body.pickupWindowDays ?? 10)),
    moistureMaxPct,
    qualitySpec:
      typeof body.qualitySpec === "string" && body.qualitySpec.trim()
        ? body.qualitySpec.trim().slice(0, 120)
        : `Direct buyer spec: ${crop}, <=${moistureMaxPct}% moisture`,
    hasCoveredDrying: Boolean(body.hasCoveredDrying),
    alternateUrgentPickup: Boolean(body.alternateUrgentPickup),
    town,
    contactPhone: check.phoneDigits,
    createdAtIso: new Date().toISOString(),
    provenance: "user-registered",
  };

  registeredBuyersStore = [created, ...registeredBuyersStore].slice(0, 100);
  saveRegisteredBuyers(registeredBuyersStore);
  res.status(201).json({ ok: true, buyer: created, total: registeredBuyersStore.length });
});

dealAgentRouter.delete("/api/buyers/:id", (req: Request, res: Response) => {
  const id = String(req.params.id || "").trim();
  const before = registeredBuyersStore.length;
  registeredBuyersStore = registeredBuyersStore.filter((b) => b.id !== id);
  if (registeredBuyersStore.length === before) {
    res.status(404).json({ error: "Buyer listing not found." });
    return;
  }
  saveRegisteredBuyers(registeredBuyersStore);
  res.json({ ok: true, total: registeredBuyersStore.length });
});

// ---------------------------------------------------------------------------
// Live 2-Device Buyer-to-Farmer RFQ Sync (In-Memory Session Broadcast)
// ---------------------------------------------------------------------------
dealAgentRouter.get("/api/b2b/live-rfqs", (_req: Request, res: Response) => {
  res.json({ rfqs: liveRfqsStore, total: liveRfqsStore.length });
});

dealAgentRouter.post("/api/b2b/live-rfqs", (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const buyerName = String(body.buyerName || "").trim().slice(0, 90);
  if (buyerName.length < 3) {
    res.status(400).json({ error: "Enter a valid buyer name (at least 3 characters)." });
    return;
  }
  const tonsRequired = Number(body.tonsRequired);
  if (!Number.isFinite(tonsRequired) || tonsRequired < 1 || tonsRequired > 5000) {
    res.status(400).json({ error: "Enter quantity between 1 and 5,000 tons." });
    return;
  }
  const offeredPriceInrPerQ = Math.round(Number(body.offeredPriceInrPerQ));
  if (!Number.isFinite(offeredPriceInrPerQ) || offeredPriceInrPerQ < 100 || offeredPriceInrPerQ > 25000) {
    res.status(400).json({ error: "Enter offered price between Rs. 100 and Rs. 25,000 per quintal." });
    return;
  }
  const distanceKm = Math.round(Number(body.distanceKm ?? 24));
  if (!Number.isFinite(distanceKm) || distanceKm < 1 || distanceKm > 400) {
    res.status(400).json({ error: "Enter distance between 1 and 400 km." });
    return;
  }
  const pickupWindowDays = Math.round(Number(body.pickupWindowDays ?? 7));
  if (!Number.isFinite(pickupWindowDays) || pickupWindowDays < 1 || pickupWindowDays > 90) {
    res.status(400).json({ error: "Pickup window must be between 1 and 90 days." });
    return;
  }

  const district = normalizeRegion(body.district);
  const crop = normalizeCrop(body.crop);
  const buyerType: BuyerType = VALID_BUYER_TYPES.includes(body.buyerType as BuyerType)
    ? (body.buyerType as BuyerType)
    : "Processor";

  const created: LiveBuyerRfq = {
    id: `LIVE-${district.slice(0, 3).toUpperCase()}-${Date.now().toString().slice(-5)}`,
    buyerName,
    buyerType,
    district,
    crop,
    tonsRequired: Number(tonsRequired.toFixed(1)),
    offeredPriceInrPerQ,
    distanceKm,
    pickupWindowDays,
    createdAt: new Date().toISOString(),
  };

  liveRfqsStore = [created, ...liveRfqsStore].slice(0, 50);
  res.status(201).json({ ok: true, rfq: created, total: liveRfqsStore.length });
});

dealAgentRouter.delete("/api/b2b/live-rfqs", (_req: Request, res: Response) => {
  const cleared = liveRfqsStore.length;
  liveRfqsStore = [];
  res.json({ ok: true, cleared, total: 0 });
});

// ---------------------------------------------------------------------------
// POST /api/agent/negotiate-counter — Interactive Live Buyer Counter-Offer
// ---------------------------------------------------------------------------
dealAgentRouter.post("/api/agent/negotiate-counter", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const buyerName = String(b.buyerName || "Regional Buyer").slice(0, 80);
  const crop = normalizeCrop(b.crop);
  const baseOfferPerQ = Math.max(100, Math.round(Number(b.baseOfferPerQ) || 5000));
  const currentAgreedPerQ = Math.max(100, Math.round(Number(b.currentAgreedPerQ) || baseOfferPerQ));
  const farmerCounterPricePerQ = Math.max(100, Math.round(Number(b.farmerCounterPricePerQ) || currentAgreedPerQ));
  const farmerFreightChoice =
    b.farmerFreightChoice === "Buyer Pays 100%" ||
    b.farmerFreightChoice === "Farmer Pays 100%"
      ? b.farmerFreightChoice
      : "50/50 Split";
  const moistureMaxPct = Number(b.moistureMaxPct) || 12;
  const pooledTons = Math.max(1, Number(b.pooledTons) || 20);

  const isCane = crop === "Sugarcane";
  // Give realistic margin wiggle room based on freight concession
  const freightBonus =
    farmerFreightChoice === "Farmer Pays 100%"
      ? isCane ? 8 : Math.round(baseOfferPerQ * 0.015)
      : farmerFreightChoice === "Buyer Pays 100%"
        ? isCane ? -6 : -Math.round(baseOfferPerQ * 0.012)
        : 0;
  const maxBuyerCeiling =
    baseOfferPerQ + (isCane ? 22 : Math.round(baseOfferPerQ * 0.048)) + freightBonus;

  let decision: "ACCEPT" | "COUNTER" | "REJECT";
  let buyerReplyPricePerQ: number;
  let freightSplitAgreed: string = farmerFreightChoice;
  let buyerMessage: string;
  let rationale: string;

  if (farmerCounterPricePerQ <= maxBuyerCeiling) {
    decision = "ACCEPT";
    buyerReplyPricePerQ = farmerCounterPricePerQ;
    buyerMessage = `${buyerName} accepts ₹${farmerCounterPricePerQ.toLocaleString("en-IN")}/q (${farmerFreightChoice}) for the ${pooledTons}t lot, subject to ≤${moistureMaxPct}% moisture verification at delivery.`;
    rationale = "Within buyer procurement ceiling given consolidated bulk volume.";
  } else if (farmerCounterPricePerQ <= maxBuyerCeiling + (isCane ? 25 : Math.round(baseOfferPerQ * 0.06))) {
    decision = "COUNTER";
    buyerReplyPricePerQ = Math.max(currentAgreedPerQ, Math.round((maxBuyerCeiling + currentAgreedPerQ) / 2));
    freightSplitAgreed = farmerFreightChoice === "Buyer Pays 100%" ? "50/50 Split" : farmerFreightChoice;
    buyerMessage = `₹${farmerCounterPricePerQ.toLocaleString("en-IN")}/q is slightly above our milling/crushing margin today. Best we can approve for ${pooledTons}t is ₹${buyerReplyPricePerQ.toLocaleString("en-IN")}/q with ${freightSplitAgreed}.`;
    rationale = `Buyer ceiling near ₹${maxBuyerCeiling.toLocaleString("en-IN")}/q under ${farmerFreightChoice}.`;
  } else {
    decision = "REJECT";
    buyerReplyPricePerQ = maxBuyerCeiling;
    freightSplitAgreed = "50/50 Split";
    buyerMessage = `We cannot meet ₹${farmerCounterPricePerQ.toLocaleString("en-IN")}/q without breaching our margin cap. Our firm walk-away limit remains ₹${maxBuyerCeiling.toLocaleString("en-IN")}/q (50/50 freight).`;
    rationale = "Exceeds buyer margin threshold by >5%.";
  }

  // Optional crisp Groq wording polish (never overrides numeric decision!)
  const llm = await callGroqOrGeminiJson(
    "Write ONE short, realistic 1-sentence buyer procurement reply matching the exact decision and rupee price provided. Return JSON only: { \"buyerMessage\": \"...\" }",
    JSON.stringify({ buyerName, crop, decision, farmerCounterPricePerQ, buyerReplyPricePerQ, freightSplitAgreed, moistureMaxPct, pooledTons }),
    260
  );
  if (llm.ok) {
    const parsed = extractJsonObject(llm.content);
    if (typeof parsed?.buyerMessage === "string" && parsed.buyerMessage.trim().length > 10) {
      buyerMessage = parsed.buyerMessage.trim().slice(0, 260);
    }
  }

  res.json({
    decision,
    buyerReplyPricePerQ,
    freightSplitAgreed,
    buyerMessage,
    rationale,
  });
});
