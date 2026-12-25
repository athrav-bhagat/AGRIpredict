import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import express, { type NextFunction, type Request, type Response } from "express";
import { YIELD_BASELINES } from "./src/data/agriData.ts";
import {
  FC_CROPS,
  FC_LOCATIONS,
  type FcBuyerRequirement,
  type FcCrop,
  type FcCropListing,
  type FcUnit,
  type PaymentStatus,
  SIMULATED_FC_BUYERS,
  type SaleStatus,
  type SmsTemplateId,
} from "./src/data/farmerConnectSeed.ts";
import { extractJsonObject, stripReasoning } from "./src/utils/aiHelpers.ts";
import {
  buildAgreementTermsText,
  convertToQuintals,
  matchListingToBuyers,
  renderSmsTemplate,
} from "./src/utils/farmerConnectHelpers.ts";

export const farmerConnectRouter = express.Router();
farmerConnectRouter.use(express.json({ limit: "2mb" }));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(__dirname, "data", "farmer_connect_db.json");

interface FarmerAccount {
  id: string;
  name: string;
  phone: string;
  location: string;
  salt: string;
  passwordHash: string;
  isDemo: boolean;
  createdAtIso: string;
}

interface SessionRecord {
  token: string;
  farmerId: string;
  createdAtIso: string;
  expiresAtIso: string;
}

interface SaleRecord {
  id: string;
  farmerId: string;
  farmerName: string;
  listingId: string;
  buyerId: string;
  buyerName: string;
  buyerVerification: FcBuyerRequirement["verification"];
  crop: FcCrop;
  grade: string;
  quantity: number;
  unit: FcUnit;
  pricePerQuintalInr: number;
  currency: "INR";
  deductionsPerQuintalInr: number;
  deductionBreakdown: string;
  grossProceedsInr: number;
  estimatedNetProceedsInr: number;
  deliveryTerms: string;
  expiryAtIso: string;
  status: SaleStatus;
  paymentStatus: PaymentStatus;
  qrImageDataUrl?: string;
  qrUpdatedAtIso?: string;
  agreementId: string;
  isDemo: boolean;
  createdAtIso: string;
  updatedAtIso: string;
}

interface AgreementRecord {
  id: string;
  saleId: string;
  version: string;
  regionCode: string;
  eSignRequirement: string;
  termsText: string;
  termsSha256: string;
  locked: boolean;
  isDemo: boolean;
  legallyReviewed: false;
  farmerAcceptedAtIso?: string;
  buyerAcceptedAtIso?: string;
  createdAtIso: string;
}

interface SmsLogRecord {
  id: string;
  idempotencyKey: string;
  farmerId: string;
  buyerId: string;
  buyerName: string;
  templateId: SmsTemplateId;
  message: string;
  provider: string;
  status: "sent" | "demo_not_sent" | "blocked_no_consent" | "blocked_opt_out" | "failed";
  attempts: number;
  error?: string;
  createdAtIso: string;
}

interface ReminderPreference {
  enabled: boolean;
  cadenceDays: number;
  nextRunAtIso: string;
  lastDemoTriggeredAtIso?: string;
}

interface FarmerReminderSettings {
  farmerId: string;
  listingExpiry: ReminderPreference;
  offerUpdates: ReminderPreference;
  harvestFollowUp: ReminderPreference;
  paymentFollowUp: ReminderPreference;
  updatedAtIso: string;
}

interface FcDatabase {
  farmers: FarmerAccount[];
  sessions: SessionRecord[];
  listings: FcCropListing[];
  buyerRequirements: FcBuyerRequirement[];
  sales: SaleRecord[];
  agreements: AgreementRecord[];
  smsLogs: SmsLogRecord[];
  optOutPhones: string[];
  reminders: FarmerReminderSettings[];
}

function logEvent(action: string, meta: Record<string, string | number | boolean>): void {
  // Structured log — never records passwords, tokens, API keys, or payment credentials
  console.log(JSON.stringify({ ts: new Date().toISOString(), scope: "farmer_connect", action, ...meta }));
}

function hashPassword(password: string, salt?: string): { salt: string; hash: string } {
  const actualSalt = salt ?? crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, actualSalt, 64).toString("hex");
  return { salt: actualSalt, hash };
}

function verifyPassword(password: string, salt: string, expectedHex: string): boolean {
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizePhone(raw: unknown): string {
  return String(raw || "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
}

function isValidImageDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw) return false;
  if (raw.length > 850_000) return false; // ~600 KB binary max
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(raw);
}

function defaultReminders(farmerId: string): FarmerReminderSettings {
  const plus = (d: number) => new Date(Date.now() + d * 86400_000).toISOString();
  return {
    farmerId,
    listingExpiry: { enabled: true, cadenceDays: 7, nextRunAtIso: plus(7) },
    offerUpdates: { enabled: true, cadenceDays: 1, nextRunAtIso: plus(1) },
    harvestFollowUp: { enabled: false, cadenceDays: 5, nextRunAtIso: plus(5) },
    paymentFollowUp: { enabled: true, cadenceDays: 3, nextRunAtIso: plus(3) },
    updatedAtIso: new Date().toISOString(),
  };
}

function emptyDb(): FcDatabase {
  return {
    farmers: [],
    sessions: [],
    listings: [],
    buyerRequirements: [],
    sales: [],
    agreements: [],
    smsLogs: [],
    optOutPhones: [],
    reminders: [],
  };
}

function loadDb(): FcDatabase {
  try {
    if (!fs.existsSync(DB_PATH)) return emptyDb();
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, "utf8")) as Partial<FcDatabase>;
    return {
      farmers: Array.isArray(parsed.farmers) ? parsed.farmers : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      listings: Array.isArray(parsed.listings) ? parsed.listings : [],
      buyerRequirements: Array.isArray(parsed.buyerRequirements) ? parsed.buyerRequirements : [],
      sales: Array.isArray(parsed.sales) ? parsed.sales : [],
      agreements: Array.isArray(parsed.agreements) ? parsed.agreements : [],
      smsLogs: Array.isArray(parsed.smsLogs) ? parsed.smsLogs : [],
      optOutPhones: Array.isArray(parsed.optOutPhones) ? parsed.optOutPhones : [],
      reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
    };
  } catch {
    return emptyDb();
  }
}

let db: FcDatabase = loadDb();

function saveDb(): void {
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const tmp = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
    fs.renameSync(tmp, DB_PATH);
  } catch {
    logEvent("db_write_skipped", { reason: "readonly_or_fs_error" });
  }
}

function sanitizeFarmer(f: FarmerAccount) {
  return {
    id: f.id,
    name: f.name,
    phone: f.phone,
    location: f.location,
    isDemo: f.isDemo,
    createdAtIso: f.createdAtIso,
  };
}

function createSession(farmerId: string): SessionRecord {
  const token = crypto.randomBytes(24).toString("hex");
  const now = new Date();
  const exp = new Date(now.getTime() + 7 * 86400_000);
  const sess: SessionRecord = {
    token,
    farmerId,
    createdAtIso: now.toISOString(),
    expiresAtIso: exp.toISOString(),
  };
  db.sessions = [sess, ...db.sessions.filter((s) => new Date(s.expiresAtIso) > now)].slice(0, 100);
  saveDb();
  return sess;
}

function getFarmerFromReq(req: Request): FarmerAccount | null {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const sess = db.sessions.find((s) => s.token === token);
  if (!sess || new Date(sess.expiresAtIso) <= new Date()) return null;
  return db.farmers.find((f) => f.id === sess.farmerId) ?? null;
}

interface AuthedRequest extends Request {
  farmer?: FarmerAccount;
}

function requireFarmer(req: AuthedRequest, res: Response, next: NextFunction): void {
  const farmer = getFarmerFromReq(req);
  if (!farmer) {
    res.status(401).json({ error: "Please log in to Farmer Connect to perform this action." });
    return;
  }
  req.farmer = farmer;
  next();
}

function getSmsConfig() {
  const provider = (process.env.SMS_PROVIDER || "").trim().toLowerCase();
  const twilioReady = Boolean(
    process.env.TWILIO_ACCOUNT_SID?.trim() &&
      process.env.TWILIO_AUTH_TOKEN?.trim() &&
      process.env.TWILIO_FROM_NUMBER?.trim()
  );
  const msg91Ready = Boolean(
    process.env.MSG91_AUTH_KEY?.trim() && process.env.MSG91_SENDER_ID?.trim()
  );
  const configured =
    (provider === "twilio" && twilioReady) || (provider === "msg91" && msg91Ready);
  return {
    provider: configured ? provider : provider || "none",
    configured,
  };
}

function getAiConfig() {
  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  return {
    openAiReady: Boolean(openAiKey && openAiKey !== "YOUR_OPENAI_API_KEY" && openAiKey.length > 10),
    geminiReady: Boolean(geminiKey && geminiKey !== "MY_GEMINI_API_KEY" && geminiKey.length > 10),
    model: process.env.OPENAI_MODEL?.trim() || "nvidia/nemotron-3.5-lightning-30b-a3b",
  };
}

function getCleanChatUrl(): string {
  const raw = (process.env.OPENAI_BASE_URL || "https://integrate.api.nvidia.com/v1")
    .trim()
    .replace(/\/+$/, "");
  return raw.endsWith("/chat/completions") ? raw : `${raw}/chat/completions`;
}

// Per-farmer SMS rate limiter (max 6 sends per 5 min)
const smsSendLog = new Map<string, number[]>();
function isSmsRateLimited(farmerId: string): boolean {
  const now = Date.now();
  const list = (smsSendLog.get(farmerId) ?? []).filter((t) => now - t < 5 * 60_000);
  if (list.length >= 6) {
    smsSendLog.set(farmerId, list);
    return true;
  }
  list.push(now);
  smsSendLog.set(farmerId, list);
  return false;
}

// ---------------------------------------------------------------------------
// 1. PROVIDER STATUS (Honest Setup Check)
// ---------------------------------------------------------------------------
farmerConnectRouter.get("/api/fc/status", (_req: Request, res: Response) => {
  const sms = getSmsConfig();
  const ai = getAiConfig();
  const marketPriceConfigured = Boolean(
    process.env.MARKET_PRICE_API_URL?.trim() && process.env.MARKET_PRICE_API_KEY?.trim()
  );
  res.json({
    authMode: "server-session-scrypt (JSON file store; demo session isolated)",
    aiConfigured: ai.openAiReady || ai.geminiReady,
    marketPriceConfigured,
    smsProvider: sms.provider,
    smsConfigured: sms.configured,
    schedulerConfigured: process.env.ENABLE_SERVER_SCHEDULER === "true",
    agreementRegion: process.env.FC_AGREEMENT_REGION?.trim() || "IN-DEFAULT",
    eSignRequirement:
      process.env.FC_ESIGN_REQUIREMENT?.trim() || "Electronic consent (configure for jurisdiction)",
    simulatedBuyerCount: SIMULATED_FC_BUYERS.length,
    realBuyerCount: db.buyerRequirements.length,
  });
});

// ---------------------------------------------------------------------------
// 2. FARMER AUTH (scrypt + timingSafeEqual — Zero Passwords in localStorage)
// ---------------------------------------------------------------------------
farmerConnectRouter.post("/api/fc/auth/register", (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = String(b.name || "").trim();
  const phone = normalizePhone(b.phone);
  const location = FC_LOCATIONS.includes(String(b.location))
    ? String(b.location)
    : "Pune, Maharashtra";
  const password = String(b.password || "");

  if (name.length < 2) {
    res.status(400).json({ error: "Enter your full name (at least 2 characters)." });
    return;
  }
  if (!/^[6-9]\d{9}$/.test(phone)) {
    res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: "Password must be at least 8 characters." });
    return;
  }
  if (db.farmers.some((f) => f.phone === phone && !f.isDemo)) {
    res.status(409).json({ error: "An account with this phone number already exists. Please log in." });
    return;
  }

  const { salt, hash } = hashPassword(password);
  const farmer: FarmerAccount = {
    id: `FRM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
    name: name.slice(0, 80),
    phone,
    location,
    salt,
    passwordHash: hash,
    isDemo: false,
    createdAtIso: new Date().toISOString(),
  };
  db.farmers.unshift(farmer);
  db.reminders.push(defaultReminders(farmer.id));
  const session = createSession(farmer.id);
  logEvent("farmer_registered", { farmerId: farmer.id, isDemo: false });
  res.status(201).json({ ok: true, token: session.token, farmer: sanitizeFarmer(farmer) });
});

farmerConnectRouter.post("/api/fc/auth/login", (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const phone = normalizePhone(b.phone);
  const password = String(b.password || "");

  const farmer = db.farmers.find((f) => f.phone === phone && !f.isDemo);
  if (!farmer || !verifyPassword(password, farmer.salt, farmer.passwordHash)) {
    res.status(401).json({ error: "Invalid phone number or password." });
    return;
  }

  const session = createSession(farmer.id);
  logEvent("farmer_login", { farmerId: farmer.id, isDemo: false });
  res.json({ ok: true, token: session.token, farmer: sanitizeFarmer(farmer) });
});

farmerConnectRouter.post("/api/fc/auth/demo-session", (_req: Request, res: Response) => {
  const demoId = "FRM-DEMO-01";
  let demoFarmer = db.farmers.find((f) => f.id === demoId);
  if (!demoFarmer) {
    const { salt, hash } = hashPassword(crypto.randomBytes(20).toString("hex"));
    demoFarmer = {
      id: demoId,
      name: "Demo Farmer (Simulated Account)",
      phone: "0000000000",
      location: "Pune, Maharashtra",
      salt,
      passwordHash: hash,
      isDemo: true,
      createdAtIso: new Date().toISOString(),
    };
    db.farmers.push(demoFarmer);
    db.reminders.push(defaultReminders(demoId));
  }

  // Ensure demo farmer has one active sample listing if none exist
  if (!db.listings.some((l) => l.farmerId === demoId && l.status !== "removed")) {
    const now = new Date().toISOString();
    db.listings.unshift({
      id: "LST-DEMO-SOY1",
      farmerId: demoId,
      farmerName: demoFarmer.name,
      crop: "Soybeans",
      varietyOrGrade: "Yellow JS-335 · Grade A",
      quantity: 40,
      unit: "quintal",
      location: "Pune, Maharashtra",
      harvestDate: "2026-12-30",
      notes: "Sample demo listing (sun-dried, ~11.5% moisture).",
      status: "active",
      isDemo: true,
      createdAtIso: now,
      updatedAtIso: now,
    });
  }

  const session = createSession(demoId);
  logEvent("demo_session_created", { farmerId: demoId });
  res.json({ ok: true, token: session.token, farmer: sanitizeFarmer(demoFarmer) });
});

farmerConnectRouter.get("/api/fc/auth/me", (req: Request, res: Response) => {
  const farmer = getFarmerFromReq(req);
  if (!farmer) {
    res.json({ farmer: null });
    return;
  }
  res.json({ farmer: sanitizeFarmer(farmer) });
});

farmerConnectRouter.post("/api/fc/auth/logout", (req: Request, res: Response) => {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (token) {
    db.sessions = db.sessions.filter((s) => s.token !== token);
    saveDb();
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 3. CROP LISTINGS CRUD (Strict Ownership Enforcement)
// ---------------------------------------------------------------------------
farmerConnectRouter.get("/api/fc/listings", (req: Request, res: Response) => {
  const crop = String(req.query.crop || "").trim();
  const location = String(req.query.location || "").trim();
  const minQty = Number(req.query.minQty) || 0;
  const includeDemo = req.query.includeDemo !== "0";

  const rows = db.listings.filter((l) => {
    if (l.status === "removed") return false;
    if (!includeDemo && l.isDemo) return false;
    if (crop && l.crop !== crop) return false;
    if (location && l.location !== location) return false;
    if (minQty > 0 && convertToQuintals(l.quantity, l.unit) < minQty) return false;
    return true;
  });
  res.json({ listings: rows });
});

farmerConnectRouter.post("/api/fc/listings", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const crop = FC_CROPS.includes(b.crop as FcCrop) ? (b.crop as FcCrop) : null;
  const unit: FcUnit = b.unit === "ton" || b.unit === "kg" ? b.unit : "quintal";
  const quantity = Number(b.quantity);
  const varietyOrGrade = String(b.varietyOrGrade || "").trim().slice(0, 80);
  const location = FC_LOCATIONS.includes(String(b.location))
    ? String(b.location)
    : farmer.location;
  const harvestDate = String(b.harvestDate || "").trim();

  if (!crop) {
    res.status(400).json({ error: "Select a supported crop." });
    return;
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 50_000) {
    res.status(400).json({ error: "Enter a valid positive quantity." });
    return;
  }
  if (!varietyOrGrade) {
    res.status(400).json({ error: "Enter variety or grade (e.g., Grade A / JS-335)." });
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(harvestDate)) {
    res.status(400).json({ error: "Enter a valid harvest date (YYYY-MM-DD)." });
    return;
  }

  let photoDataUrl: string | undefined;
  if (b.photoDataUrl) {
    if (!isValidImageDataUrl(b.photoDataUrl)) {
      res.status(400).json({ error: "Invalid image upload. Use PNG, JPEG, or WEBP under 600 KB." });
      return;
    }
    photoDataUrl = b.photoDataUrl;
  }

  const now = new Date().toISOString();
  const created: FcCropListing = {
    id: `LST-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
    farmerId: farmer.id,
    farmerName: farmer.name,
    crop,
    varietyOrGrade,
    quantity,
    unit,
    location,
    harvestDate,
    photoDataUrl,
    notes: typeof b.notes === "string" ? b.notes.trim().slice(0, 300) : undefined,
    status: "active",
    isDemo: farmer.isDemo,
    createdAtIso: now,
    updatedAtIso: now,
  };
  db.listings.unshift(created);
  saveDb();
  logEvent("listing_created", { listingId: created.id, crop, isDemo: created.isDemo });
  res.status(201).json({ ok: true, listing: created });
});

farmerConnectRouter.patch("/api/fc/listings/:id", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const listing = db.listings.find((l) => l.id === req.params.id && l.status !== "removed");
  if (!listing) {
    res.status(404).json({ error: "Listing not found." });
    return;
  }
  if (listing.farmerId !== farmer.id) {
    res.status(403).json({ error: "Forbidden: you can only edit your own listings." });
    return;
  }
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (typeof b.varietyOrGrade === "string" && b.varietyOrGrade.trim()) {
    listing.varietyOrGrade = b.varietyOrGrade.trim().slice(0, 80);
  }
  if (b.quantity !== undefined && Number.isFinite(Number(b.quantity)) && Number(b.quantity) > 0) {
    listing.quantity = Number(b.quantity);
  }
  if (b.unit === "quintal" || b.unit === "ton" || b.unit === "kg") listing.unit = b.unit;
  if (typeof b.location === "string" && FC_LOCATIONS.includes(b.location)) listing.location = b.location;
  if (typeof b.harvestDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.harvestDate)) {
    listing.harvestDate = b.harvestDate;
  }
  if (typeof b.notes === "string") listing.notes = b.notes.trim().slice(0, 300);
  if (b.photoDataUrl === "") {
    listing.photoDataUrl = undefined;
  } else if (b.photoDataUrl !== undefined) {
    if (!isValidImageDataUrl(b.photoDataUrl)) {
      res.status(400).json({ error: "Invalid image upload. Use PNG, JPEG, or WEBP under 600 KB." });
      return;
    }
    listing.photoDataUrl = b.photoDataUrl;
  }
  listing.updatedAtIso = new Date().toISOString();
  saveDb();
  res.json({ ok: true, listing });
});

farmerConnectRouter.delete("/api/fc/listings/:id", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const listing = db.listings.find((l) => l.id === req.params.id);
  if (!listing) {
    res.status(404).json({ error: "Listing not found." });
    return;
  }
  if (listing.farmerId !== farmer.id) {
    res.status(403).json({ error: "Forbidden: you can only remove your own listings." });
    return;
  }
  listing.status = "removed";
  listing.updatedAtIso = new Date().toISOString();
  saveDb();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 4. CONFIGURABLE MARKET PRICE PROVIDER (Honest — Never Fakes Live Feeds)
// ---------------------------------------------------------------------------
farmerConnectRouter.get("/api/fc/prices", async (req: Request, res: Response) => {
  const crop = FC_CROPS.includes(req.query.crop as FcCrop)
    ? (req.query.crop as FcCrop)
    : "Soybeans";
  const location = String(req.query.location || "Pune, Maharashtra");
  const apiUrl = process.env.MARKET_PRICE_API_URL?.trim();
  const apiKey = process.env.MARKET_PRICE_API_KEY?.trim();

  if (apiUrl && apiKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const sep = apiUrl.includes("?") ? "&" : "?";
      const fullUrl = `${apiUrl}${sep}api-key=${encodeURIComponent(apiKey)}&format=json&filters[commodity]=${encodeURIComponent(crop)}&limit=5`;
      const upstream = await fetch(fullUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (upstream.ok) {
        const json = (await upstream.json()) as {
          records?: Array<Record<string, unknown>>;
        };
        const rec = json.records?.[0];
        if (rec) {
          res.json({
            configured: true,
            status: "live",
            source: "Configured Market Price API",
            market: `${String(rec.market || location)}`,
            currency: "INR",
            unit: "quintal",
            pricePerQuintalInr: Number(rec.modal_price || rec.max_price || 0),
            observedAtIso: String(rec.arrival_date || new Date().toISOString()),
            note: "Live reading fetched server-side from configured provider.",
          });
          return;
        }
      }
      throw new Error("empty_or_upstream_error");
    } catch {
      const base = YIELD_BASELINES.find((b) => b.crop === crop) ?? YIELD_BASELINES[0];
      res.json({
        configured: true,
        status: "stale_fallback",
        source: `Fallback: Official 2024–25 ${base.priceSourceName} (API unreachable)`,
        market: location,
        currency: "INR",
        unit: "quintal",
        pricePerQuintalInr: base.mspPerQuintalInr,
        observedAtIso: base.lastUpdatedDate,
        note: "Configured provider did not respond — NOT a live mandi price.",
      });
      return;
    }
  }

  const base = YIELD_BASELINES.find((b) => b.crop === crop) ?? YIELD_BASELINES[0];
  res.json({
    configured: false,
    status: "not_configured",
    source: `Official 2024–25 ${base.priceSourceName} (Sample Reference — NOT live mandi)`,
    market: `${location} (national benchmark)`,
    currency: "INR",
    unit: "quintal",
    pricePerQuintalInr: base.mspPerQuintalInr,
    observedAtIso: base.lastUpdatedDate,
    setupRequired: "Set MARKET_PRICE_API_URL and MARKET_PRICE_API_KEY in .env to enable live mandi rates.",
    note: "No live market-price API is configured. Showing official 2024–25 MSP/FRP reference benchmark.",
  });
});

// ---------------------------------------------------------------------------
// 5. BUYER MARKETPLACE & REQUIREMENTS (Real vs Simulated Clearly Separated)
// ---------------------------------------------------------------------------
farmerConnectRouter.get("/api/fc/buyers", (req: Request, res: Response) => {
  const crop = String(req.query.crop || "").trim();
  const location = String(req.query.location || "").trim();
  const combined: FcBuyerRequirement[] = [
    ...db.buyerRequirements.map((b) => ({
      ...b,
      optedOut: b.phone ? db.optOutPhones.includes(b.phone) : false,
    })),
    ...SIMULATED_FC_BUYERS,
  ];
  const filtered = combined.filter((b) => {
    if (crop && b.crop !== crop) return false;
    if (location && b.deliveryLocation !== location) return false;
    return true;
  });
  res.json({
    buyers: filtered,
    realCount: db.buyerRequirements.length,
    simulatedCount: SIMULATED_FC_BUYERS.length,
  });
});

farmerConnectRouter.post("/api/fc/buyers/requirements", (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const buyerName = String(b.buyerName || "").trim();
  const companyName = String(b.companyName || buyerName).trim();
  const crop = FC_CROPS.includes(b.crop as FcCrop) ? (b.crop as FcCrop) : null;
  const grade = String(b.grade || "").trim().slice(0, 60);
  const quantity = Number(b.quantity);
  const unit: "quintal" | "ton" = b.unit === "quintal" ? "quintal" : "ton";
  const deliveryLocation = FC_LOCATIONS.includes(String(b.deliveryLocation))
    ? String(b.deliveryLocation)
    : "Pune, Maharashtra";
  const targetPrice = Math.round(Number(b.targetPricePerQuintalInr));
  const deductions = Math.max(0, Math.round(Number(b.deductionsPerQuintalInr) || 80));
  const timingWindow = String(b.timingWindow || "Within 14 days").trim().slice(0, 60);
  const phone = normalizePhone(b.phone);
  const smsConsent = Boolean(b.smsConsent);

  if (buyerName.length < 2) {
    res.status(400).json({ error: "Enter buyer contact name." });
    return;
  }
  if (!crop) {
    res.status(400).json({ error: "Select a valid crop." });
    return;
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 5000) {
    res.status(400).json({ error: "Enter a valid quantity (1–5,000)." });
    return;
  }
  if (!Number.isFinite(targetPrice) || targetPrice < 100 || targetPrice > 25000) {
    res.status(400).json({ error: "Enter a valid target price (₹100–₹25,000/q)." });
    return;
  }
  if (phone && !/^[6-9]\d{9}$/.test(phone)) {
    res.status(400).json({ error: "Enter a valid 10-digit mobile number or leave blank." });
    return;
  }

  const created: FcBuyerRequirement = {
    id: `REQ-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
    buyerName: buyerName.slice(0, 60),
    companyName: companyName.slice(0, 80),
    crop,
    grade: grade || "FAQ Grade",
    quantity,
    unit,
    deliveryLocation,
    targetPricePerQuintalInr: targetPrice,
    deductionsPerQuintalInr: deductions,
    deductionBreakdown: `Buyer-declared est. freight/grading ₹${deductions}/q`,
    timingWindow,
    expiryDays: Math.min(60, Math.max(1, Number(b.expiryDays) || 14)),
    verification: "unverified", // Never auto-mark unvetted postings as verified!
    phone: phone || undefined,
    smsConsent: Boolean(phone && smsConsent),
    optedOut: false,
    isDemo: false,
    createdAtIso: new Date().toISOString(),
  };
  db.buyerRequirements.unshift(created);
  saveDb();
  logEvent("buyer_requirement_posted", { id: created.id, crop, smsConsent: created.smsConsent });
  res.status(201).json({ ok: true, requirement: created });
});

// ---------------------------------------------------------------------------
// 6. AI-ASSISTED MATCHING (Validated Against Real Records — Never Invents Offers)
// ---------------------------------------------------------------------------
farmerConnectRouter.post("/api/fc/match", requireFarmer, async (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const listingId = String(req.body?.listingId || "");
  const listing = db.listings.find((l) => l.id === listingId && l.status !== "removed");
  if (!listing) {
    res.status(404).json({ error: "Crop listing not found." });
    return;
  }
  if (listing.farmerId !== farmer.id) {
    res.status(403).json({ error: "Forbidden: you can only match your own listing." });
    return;
  }

  const allBuyers: FcBuyerRequirement[] = [
    ...db.buyerRequirements.map((b) => ({
      ...b,
      optedOut: b.phone ? db.optOutPhones.includes(b.phone) : false,
    })),
    ...SIMULATED_FC_BUYERS,
  ];
  const matches = matchListingToBuyers(listing, allBuyers);

  const ai = getAiConfig();
  let method: "ai-assisted-validated" | "deterministic-demo" = "deterministic-demo";
  let label = "Demo recommendation";
  let summary = `Ranked ${matches.length} ${listing.crop} requirements by estimated farmer net proceeds after listed deductions. Always confirm grading & payment terms before dispatch.`;

  if ((ai.openAiReady || ai.geminiReady) && matches.length > 0) {
    const allowedIds = matches.slice(0, 4).map((m) => m.buyerId);
    const sys =
      "You summarize validated crop-buyer matches for a farmer. Do NOT invent buyers, prices, verification status, or IDs. " +
      `Only reference buyerIds from: ${allowedIds.join(", ")}. Return JSON only: { "topBuyerId": string, "summary": "2 concise sentences noting net proceeds & tradeoffs" }.`;
    const usr = JSON.stringify({
      listing: {
        crop: listing.crop,
        grade: listing.varietyOrGrade,
        quantity: `${listing.quantity} ${listing.unit}`,
        location: listing.location,
      },
      topOffers: matches.slice(0, 4).map((m) => ({
        buyerId: m.buyerId,
        buyerName: m.companyName,
        verification: m.verification,
        netPerQ: m.netPricePerQuintalInr,
        netProceeds: m.estimatedNetProceedsInr,
        tradeoff: m.tradeoffs[0] ?? null,
      })),
    });

    let aiRaw: string | null = null;
    if (ai.openAiReady) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 9000);
        const r = await fetch(getCleanChatUrl(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.OPENAI_API_KEY!.trim()}`,
          },
          body: JSON.stringify({
            model: ai.model,
            messages: [
              { role: "system", content: sys },
              { role: "user", content: usr },
            ],
            temperature: 0.2,
            max_completion_tokens: 420,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (r.ok) {
          const data = (await r.json()) as {
            choices?: Array<{ message?: { content?: string | null } }>;
          };
          aiRaw = stripReasoning(data.choices?.[0]?.message?.content ?? "");
        }
      } catch {
        aiRaw = null;
      }
    }

    if (!aiRaw && ai.geminiReady) {
      try {
        const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY!.trim() });
        const interaction = await client.interactions.create({
          model: "gemini-helium",
          input: usr,
          system_instruction: sys,
          response_format: { type: "text", mime_type: "application/json" },
          generation_config: { thinking_level: "low" },
          store: false,
        });
        aiRaw = stripReasoning(interaction.output_text ?? "");
      } catch {
        aiRaw = null;
      }
    }

    const parsed = aiRaw ? extractJsonObject(aiRaw) : null;
    if (
      parsed &&
      typeof parsed.topBuyerId === "string" &&
      allowedIds.includes(parsed.topBuyerId) &&
      typeof parsed.summary === "string" &&
      parsed.summary.trim().length > 10
    ) {
      method = "ai-assisted-validated";
      label = "AI-assisted recommendation (validated against real records)";
      summary = parsed.summary.trim().slice(0, 400);
    }
  }

  res.json({
    method,
    label,
    summary,
    requiresFarmerApproval: true,
    matches,
  });
});

// ---------------------------------------------------------------------------
// 7. SMS OUTREACH (Consent, Opt-Out, Preview, Idempotency, Rate Limit, Retries)
// ---------------------------------------------------------------------------
farmerConnectRouter.post("/api/fc/sms/preview", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const templateId: SmsTemplateId =
    b.templateId === "farmer_confirmation" ||
    b.templateId === "buyer_response" ||
    b.templateId === "sale_status_update"
      ? b.templateId
      : "matching_offer";
  const text = renderSmsTemplate(templateId, {
    farmerName: farmer.name,
    buyerName: String(b.buyerName || "Buyer"),
    crop: String(b.crop || "Soybeans"),
    quantityLabel: String(b.quantityLabel || "40 quintals"),
    pricePerQuintalInr: Number(b.pricePerQuintalInr) || 5000,
    location: String(b.location || farmer.location),
    status: typeof b.status === "string" ? b.status : undefined,
    saleId: typeof b.saleId === "string" ? b.saleId : undefined,
  });
  res.json({ templateId, preview: text, smsConfigured: getSmsConfig().configured });
});

farmerConnectRouter.post("/api/fc/sms/opt-out", (req: Request, res: Response) => {
  const phone = normalizePhone(req.body?.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) {
    res.status(400).json({ error: "Provide a valid 10-digit mobile number to opt out." });
    return;
  }
  if (!db.optOutPhones.includes(phone)) {
    db.optOutPhones.push(phone);
    saveDb();
  }
  logEvent("sms_opt_out", { count: db.optOutPhones.length });
  res.json({ ok: true, optedOut: true });
});

farmerConnectRouter.post("/api/fc/sms/send", requireFarmer, async (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const approved = Boolean(b.approved);
  const idempotencyKey = String(b.idempotencyKey || "").trim();
  const buyerId = String(b.buyerId || "").trim();
  const templateId: SmsTemplateId =
    b.templateId === "farmer_confirmation" ||
    b.templateId === "buyer_response" ||
    b.templateId === "sale_status_update"
      ? b.templateId
      : "matching_offer";

  if (!approved) {
    res.status(400).json({ error: "Explicit farmer approval is required before sending SMS." });
    return;
  }
  if (!idempotencyKey || idempotencyKey.length < 6) {
    res.status(400).json({ error: "Missing idempotencyKey (prevents duplicate sends)." });
    return;
  }
  // Duplicate-send guard
  const existing = db.smsLogs.find((s) => s.idempotencyKey === idempotencyKey);
  if (existing) {
    res.json({ ok: true, duplicatePrevented: true, log: existing });
    return;
  }
  if (isSmsRateLimited(farmer.id)) {
    res.status(429).json({ error: "SMS rate limit reached (max 6 per 5 minutes)." });
    return;
  }

  const allBuyers = [...db.buyerRequirements, ...SIMULATED_FC_BUYERS];
  const buyer = allBuyers.find((x) => x.id === buyerId);
  if (!buyer) {
    res.status(404).json({ error: "Buyer not found." });
    return;
  }

  const message = renderSmsTemplate(templateId, {
    farmerName: farmer.name,
    buyerName: buyer.companyName,
    crop: String(b.crop || buyer.crop),
    quantityLabel: String(b.quantityLabel || `${buyer.quantity} ${buyer.unit}`),
    pricePerQuintalInr: Number(b.pricePerQuintalInr) || buyer.targetPricePerQuintalInr,
    location: buyer.deliveryLocation,
    status: typeof b.status === "string" ? b.status : undefined,
    saleId: typeof b.saleId === "string" ? b.saleId : undefined,
  });

  const sms = getSmsConfig();

  // Check consent & opt-out strictly
  if (buyer.phone && db.optOutPhones.includes(buyer.phone)) {
    const blocked: SmsLogRecord = {
      id: `SMS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      idempotencyKey,
      farmerId: farmer.id,
      buyerId: buyer.id,
      buyerName: buyer.companyName,
      templateId,
      message,
      provider: sms.provider,
      status: "blocked_opt_out",
      attempts: 0,
      error: "Buyer has opted out of SMS outreach.",
      createdAtIso: new Date().toISOString(),
    };
    db.smsLogs.unshift(blocked);
    saveDb();
    res.status(403).json({ error: blocked.error, log: blocked });
    return;
  }

  if (!buyer.isDemo && !buyer.smsConsent) {
    const blocked: SmsLogRecord = {
      id: `SMS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      idempotencyKey,
      farmerId: farmer.id,
      buyerId: buyer.id,
      buyerName: buyer.companyName,
      templateId,
      message,
      provider: sms.provider,
      status: "blocked_no_consent",
      attempts: 0,
      error: "Buyer has not consented to receive SMS.",
      createdAtIso: new Date().toISOString(),
    };
    db.smsLogs.unshift(blocked);
    saveDb();
    res.status(403).json({ error: blocked.error, log: blocked });
    return;
  }

  // Without provider credentials OR for simulated buyer, NEVER claim SMS was sent!
  if (!sms.configured || buyer.isDemo || !buyer.phone) {
    const demoLog: SmsLogRecord = {
      id: `SMS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      idempotencyKey,
      farmerId: farmer.id,
      buyerId: buyer.id,
      buyerName: buyer.companyName,
      templateId,
      message,
      provider: sms.configured ? sms.provider : "not_configured",
      status: "demo_not_sent",
      attempts: 0,
      error: buyer.isDemo
        ? "Simulated buyer — SMS not dispatched."
        : "SMS provider credentials not configured — message queued in demo log only (NOT sent).",
      createdAtIso: new Date().toISOString(),
    };
    db.smsLogs.unshift(demoLog);
    saveDb();
    logEvent("sms_demo_logged", { smsId: demoLog.id, status: demoLog.status });
    res.json({ ok: true, sentLive: false, log: demoLog });
    return;
  }

  // Real provider send with 2 retries (Twilio or MSG91)
  let attempts = 0;
  let lastErr = "";
  let sentOk = false;
  for (let i = 0; i < 2; i++) {
    attempts++;
    try {
      if (sms.provider === "twilio") {
        const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
        const tok = process.env.TWILIO_AUTH_TOKEN!.trim();
        const from = process.env.TWILIO_FROM_NUMBER!.trim();
        const params = new URLSearchParams({ To: `+91${buyer.phone}`, From: from, Body: message });
        const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${tok}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        });
        if (!resp.ok) throw new Error(`Twilio HTTP ${resp.status}`);
        sentOk = true;
        break;
      } else if (sms.provider === "msg91") {
        const resp = await fetch("https://control.msg91.com/api/v5/flow/", {
          method: "POST",
          headers: {
            authkey: process.env.MSG91_AUTH_KEY!.trim(),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            sender: process.env.MSG91_SENDER_ID!.trim(),
            template_id: process.env.MSG91_TEMPLATE_ID?.trim() || undefined,
            short_url: "0",
            recipients: [{ mobiles: `91${buyer.phone}`, message }],
          }),
        });
        if (!resp.ok) throw new Error(`MSG91 HTTP ${resp.status}`);
        sentOk = true;
        break;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  const finalLog: SmsLogRecord = {
    id: `SMS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
    idempotencyKey,
    farmerId: farmer.id,
    buyerId: buyer.id,
    buyerName: buyer.companyName,
    templateId,
    message,
    provider: sms.provider,
    status: sentOk ? "sent" : "failed",
    attempts,
    error: sentOk ? undefined : lastErr || "SMS provider error",
    createdAtIso: new Date().toISOString(),
  };
  db.smsLogs.unshift(finalLog);
  saveDb();
  logEvent("sms_dispatch_attempt", { smsId: finalLog.id, status: finalLog.status, attempts });
  res.status(sentOk ? 200 : 502).json({ ok: sentOk, sentLive: sentOk, log: finalLog });
});

farmerConnectRouter.get("/api/fc/sms/history", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  res.json({ logs: db.smsLogs.filter((s) => s.farmerId === farmer.id).slice(0, 30) });
});

// ---------------------------------------------------------------------------
// 8. SALE RECORDS, IMMUTABLE VERSIONED AGREEMENTS & PAYMENT QR
// ---------------------------------------------------------------------------
farmerConnectRouter.post("/api/fc/sales", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const listing = db.listings.find((l) => l.id === b.listingId && l.status !== "removed");
  if (!listing || listing.farmerId !== farmer.id) {
    res.status(404).json({ error: "Listing not found for this farmer." });
    return;
  }
  const allBuyers = [...db.buyerRequirements, ...SIMULATED_FC_BUYERS];
  const buyer = allBuyers.find((x) => x.id === b.buyerId);
  if (!buyer) {
    res.status(404).json({ error: "Buyer requirement not found." });
    return;
  }

  const matched = matchListingToBuyers(listing, [buyer])[0];
  if (!matched) {
    res.status(400).json({ error: "Crop mismatch between listing and buyer requirement." });
    return;
  }

  const now = new Date();
  const saleId = `SAL-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const agreementId = `AGR-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const isDemo = Boolean(farmer.isDemo || buyer.isDemo);
  const regionCode = process.env.FC_AGREEMENT_REGION?.trim() || "IN-DEFAULT";
  const eSignRequirement =
    process.env.FC_ESIGN_REQUIREMENT?.trim() || "Electronic consent (configure for jurisdiction)";
  const qtyLabel = `${matched.matchedQuintals.toFixed(1)} quintals`;
  const deliveryTerms = `${buyer.timingWindow} to ${buyer.deliveryLocation}. Grade: ${buyer.grade}.`;

  const termsText = buildAgreementTermsText({
    agreementVersion: "v1.0",
    regionCode,
    eSignRequirement,
    farmerName: farmer.name,
    buyerName: buyer.companyName,
    crop: matched.crop,
    grade: matched.grade,
    quantityLabel: qtyLabel,
    pricePerQuintalInr: matched.offerPricePerQuintalInr,
    deductionsPerQuintalInr: matched.deductionsPerQuintalInr,
    estimatedNetProceedsInr: matched.estimatedNetProceedsInr,
    deliveryTerms,
    isDemo,
  });

  const agreement: AgreementRecord = {
    id: agreementId,
    saleId,
    version: "v1.0",
    regionCode,
    eSignRequirement,
    termsText,
    termsSha256: sha256(termsText),
    locked: false,
    isDemo,
    legallyReviewed: false,
    createdAtIso: now.toISOString(),
  };

  const sale: SaleRecord = {
    id: saleId,
    farmerId: farmer.id,
    farmerName: farmer.name,
    listingId: listing.id,
    buyerId: buyer.id,
    buyerName: buyer.companyName,
    buyerVerification: buyer.verification,
    crop: matched.crop,
    grade: matched.grade,
    quantity: matched.matchedQuintals,
    unit: "quintal",
    pricePerQuintalInr: matched.offerPricePerQuintalInr,
    currency: "INR",
    deductionsPerQuintalInr: matched.deductionsPerQuintalInr,
    deductionBreakdown: matched.deductionBreakdown,
    grossProceedsInr: matched.grossProceedsInr,
    estimatedNetProceedsInr: matched.estimatedNetProceedsInr,
    deliveryTerms,
    expiryAtIso: new Date(now.getTime() + buyer.expiryDays * 86400_000).toISOString(),
    status: "awaiting_farmer_approval", // NEVER auto-accepted!
    paymentStatus: isDemo ? "demo_only" : "not_connected",
    agreementId,
    isDemo,
    createdAtIso: now.toISOString(),
    updatedAtIso: now.toISOString(),
  };

  db.agreements.unshift(agreement);
  db.sales.unshift(sale);
  saveDb();
  logEvent("sale_draft_created", { saleId, isDemo });
  res.status(201).json({ ok: true, sale, agreement });
});

farmerConnectRouter.post("/api/fc/sales/:id/accept", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const sale = db.sales.find((s) => s.id === req.params.id);
  if (!sale || sale.farmerId !== farmer.id) {
    res.status(404).json({ error: "Sale record not found." });
    return;
  }
  if (req.body?.explicitConfirm !== true) {
    res.status(400).json({ error: "Explicit farmer confirmation checkbox/flag is required." });
    return;
  }
  if (sale.status === "accepted" || sale.status === "completed") {
    const agreement = db.agreements.find((a) => a.id === sale.agreementId);
    res.json({ ok: true, alreadyAccepted: true, sale, agreement });
    return;
  }
  if (sale.status === "cancelled") {
    res.status(409).json({ error: "Cannot accept a cancelled sale." });
    return;
  }
  const now = new Date().toISOString();
  sale.status = "accepted";
  sale.updatedAtIso = now;
  const agreement = db.agreements.find((a) => a.id === sale.agreementId);
  if (agreement) {
    agreement.farmerAcceptedAtIso = now;
    agreement.buyerAcceptedAtIso = sale.isDemo ? now : agreement.buyerAcceptedAtIso;
    agreement.locked = true; // Immutable after acceptance!
  }
  const listing = db.listings.find((l) => l.id === sale.listingId);
  if (listing) listing.status = "reserved";
  saveDb();
  logEvent("sale_accepted", { saleId: sale.id, isDemo: sale.isDemo });
  res.json({ ok: true, sale, agreement });
});

farmerConnectRouter.post("/api/fc/sales/:id/status", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const sale = db.sales.find((s) => s.id === req.params.id);
  if (!sale || sale.farmerId !== farmer.id) {
    res.status(404).json({ error: "Sale record not found." });
    return;
  }
  const nextStatus = String(req.body?.status || "") as SaleStatus;
  if (!["cancelled", "completed", "disputed"].includes(nextStatus)) {
    res.status(400).json({ error: "Invalid status transition." });
    return;
  }
  if (
    (nextStatus === "completed" || nextStatus === "disputed") &&
    sale.status !== "accepted" &&
    sale.status !== "disputed"
  ) {
    res.status(409).json({
      error: "A sale must be explicitly accepted before marking it completed or disputed.",
    });
    return;
  }
  if (sale.status === "completed" && nextStatus === "cancelled") {
    res.status(409).json({ error: "Cannot cancel an already completed sale." });
    return;
  }
  sale.status = nextStatus;
  sale.updatedAtIso = new Date().toISOString();
  saveDb();
  logEvent("sale_status_changed", { saleId: sale.id, status: nextStatus });
  res.json({ ok: true, sale });
});

farmerConnectRouter.post("/api/fc/sales/:id/qr", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const sale = db.sales.find((s) => s.id === req.params.id);
  if (!sale || sale.farmerId !== farmer.id) {
    res.status(404).json({ error: "Sale record not found." });
    return;
  }
  const dataUrl = req.body?.qrImageDataUrl;
  if (!isValidImageDataUrl(dataUrl)) {
    res.status(400).json({ error: "Upload a valid PNG, JPEG, or WEBP QR image under 600 KB." });
    return;
  }
  sale.qrImageDataUrl = dataUrl;
  sale.qrUpdatedAtIso = new Date().toISOString();
  // Never falsely mark payment as paid/verified from a QR upload!
  sale.paymentStatus = sale.isDemo ? "demo_only" : "pending";
  sale.updatedAtIso = sale.qrUpdatedAtIso;
  saveDb();
  res.json({ ok: true, sale });
});

farmerConnectRouter.get("/api/fc/sales", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const sales = db.sales.filter((s) => s.farmerId === farmer.id);
  const agreements = db.agreements.filter((a) => sales.some((s) => s.agreementId === a.id));
  res.json({ sales, agreements });
});

// ---------------------------------------------------------------------------
// 9. RECURRING TASKS & NOTIFICATION SETTINGS (Honest Scheduler Label)
// ---------------------------------------------------------------------------
farmerConnectRouter.get("/api/fc/settings/reminders", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  let prefs = db.reminders.find((r) => r.farmerId === farmer.id);
  if (!prefs) {
    prefs = defaultReminders(farmer.id);
    db.reminders.push(prefs);
    saveDb();
  }
  res.json({
    schedulerMode:
      process.env.ENABLE_SERVER_SCHEDULER === "true" ? "server_configured" : "demo_simulated",
    settings: prefs,
  });
});

farmerConnectRouter.put("/api/fc/settings/reminders", requireFarmer, (req: AuthedRequest, res: Response) => {
  const farmer = req.farmer!;
  const b = (req.body ?? {}) as Partial<FarmerReminderSettings>;
  let prefs = db.reminders.find((r) => r.farmerId === farmer.id);
  if (!prefs) {
    prefs = defaultReminders(farmer.id);
    db.reminders.push(prefs);
  }
  const updatePref = (cur: ReminderPreference, raw: unknown): ReminderPreference => {
    if (!raw || typeof raw !== "object") return cur;
    const obj = raw as Record<string, unknown>;
    const cadence = Math.min(30, Math.max(1, Math.round(Number(obj.cadenceDays) || cur.cadenceDays)));
    return {
      ...cur,
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : cur.enabled,
      cadenceDays: cadence,
      nextRunAtIso: new Date(Date.now() + cadence * 86400_000).toISOString(),
    };
  };
  prefs.listingExpiry = updatePref(prefs.listingExpiry, b.listingExpiry);
  prefs.offerUpdates = updatePref(prefs.offerUpdates, b.offerUpdates);
  prefs.harvestFollowUp = updatePref(prefs.harvestFollowUp, b.harvestFollowUp);
  prefs.paymentFollowUp = updatePref(prefs.paymentFollowUp, b.paymentFollowUp);
  prefs.updatedAtIso = new Date().toISOString();
  saveDb();
  res.json({
    ok: true,
    schedulerMode:
      process.env.ENABLE_SERVER_SCHEDULER === "true" ? "server_configured" : "demo_simulated",
    settings: prefs,
  });
});
