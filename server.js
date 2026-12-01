import express from "express";
import * as cheerio from "cheerio";
import cors from "cors";
import axios from "axios";
import { safeHttp, parsePublicUrl, resolvePublicUrl } from "./lib/outbound.js";
import { fileURLToPath } from "node:url";
import path from "path";
import crypto from "crypto";
import dotenv from "dotenv";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { parseRobots, robotsAllows } from "./lib/robots.js";
import { analyzePageEvidence } from "./lib/evidence.js";
import { observeTrustEvidence } from "./lib/trust-evidence.js";
import { analyzeContentEvidence, keywordEvidence, lexicalSignals, languageProfile, words, includesTerm } from "./lib/content-intelligence.js";
import { installPremiumRoutes, installPremiumWebhook, effectivePremiumPlan } from "./lib/premium.js";
import { pageActions, contextualizeAudit, buildTopFixes } from "./lib/page-actions.js";
import { installAccountRoutes, deletingAccountIds } from "./lib/accounts.js";
import { createDatabaseLifecycle, databaseFailureCategory } from "./lib/database.js";
import { createReportSnapshot, restoreReportSnapshot } from "./lib/report-storage.js";
import { installFreeWorkflows } from "./lib/free-workflows.js";
import { installSearchConsoleRoutes } from "./lib/google-search-console.js";

dotenv.config();

// =========================================================================
// ========== SECTION 0: GLOBAL CONSTANTS, CONFIGS & REGEXES ==============
// =========================================================================

export const PORT = process.env.PORT || 10000;
export const CACHE_TTL_MS = 10 * 60 * 1000;
export const MAX_CACHE_ENTRIES = 500;
export const MAX_SCAN_HISTORY = 50;
export const MAX_TREND_POINTS_PER_URL = 30;
export const MAX_TREND_URLS = 300;
export const ANON_USER_TTL_MS = 48 * 60 * 60 * 1000;
export const MAX_ANON_USERS = 5000;
export const CRAWL_HARD_TIMEOUT_MS = 30000;
export const MAX_URL_LENGTH = 2048;

export const ALLOWED_RECOMMENDED_TYPES = [
  "FAQPage", "Organization", "LocalBusiness", "WebSite", "Article",
  "HowTo", "BreadcrumbList", "Product", "Review", "Person",
  "Service", "BlogPosting", "WebPage", "VideoObject"
];

export const PLAN_LIMITS = {
  free: 5,
  starter: 25,
  pro: 100,
  agency: 500
};

export const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
];

export const scanHistory = [];
export const trendDB = {};
export const activeScans = new Map();
export const scanCache = new Map();

export const saasUsers = Object.create(null);

export const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
export const PHONE_REGEX = /[\+]?[(]?[0-9]{3}[)]?[-\s.]?[0-9]{3}[-\s.]?[0-9]{4,6}/;

export const BAD_PATTERNS = [
  /I\s*n\/a\s*L\s*0\s*LD\s*0\s*I\s*n\/a\s*whois\s*source/gi,
  /Summary\s*report\s*Diagnosis\s*Density/gi,
  /LD\s*0\s*I\s*n\/a/gi,
  /In\/a/gi,
  /0LD0/gi,
  /whoissource/gi,
  /Density00/gi,
  /Diagnosis/gi,
  /Summary report/gi,
  /L0LD/gi
];

export const STOP_WORDS = [
  'about', 'would', 'their', 'there', 'other', 'which', 'these', 'first', 'under', 'from', 'with', 'your',
  'this', 'that', 'were', 'been', 'have', 'more', 'some', 'them', 'then', 'also', 'here', 'homepage',
  'navigation', 'contact', 'search'
];

export const SERVICE_PATTERNS = [
  'SEO', 'Search Engine Optimization', 'Web Design', 'Digital Marketing', 'Web Development',
  'Content Writing', 'Copywriting', 'Social Media Marketing', 'E-commerce', 'Shopify',
  'Branding', 'Analytics', 'Enterprise Software', 'AI Integration', 'Consulting',
  'Software Development', 'Product Strategy', 'UI/UX Design', 'Cloud Hosting', 'Cybersecurity'
];

export const CITY_PATTERNS = [
  'New York', 'London', 'Toronto', 'Sydney', 'Berlin', 'Paris', 'Dubai', 'Singapore', 'Tokyo',
  'Chicago', 'San Francisco', 'Karachi', 'Lahore', 'Islamabad'
];

export const GENERIC_SERVICE_KEYWORDS = [
  "seo", "search engine optimization", "web design", "digital marketing", "web development",
  "content writing", "copywriting", "social media marketing", "ecommerce", "shopify",
  "branding", "analytics", "enterprise software", "ai integration", "consulting",
  "software development", "product strategy", "ui/ux design", "cloud hosting", "cybersecurity",
  "expert digital systems", "home", "homepage", "services", "contact", "about", "about us", "privacy policy"
];

export const TOPICAL_CLUSTERS = [
  { name: "Informational", queries: ["what", "how", "guide", "tutorial", "learn", "definition"] },
  { name: "Commercial", queries: ["best", "pricing", "reviews", "cost", "features", "compare"] },
  { name: "Authority", queries: ["examples", "comparison", "benefits", "case study", "portfolio"] },
  { name: "Transactional", queries: ["buy", "order", "purchase", "get started", "pricing", "sign up"] },
  { name: "Trust", queries: ["security", "about", "contact", "support", "guarantee", "compliance"] }
];

// Blocked hostnames / private IP ranges to prevent SSRF via the crawler.
export const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\.0\.0\.0$/,
  /^10\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^::1$/,
  /^fc00:/i,
  /^fe80:/i,
  /\.local$/i,
  /^0x/i,
  /^\[?::ffff:/i
];

// =========================================================================
// ========== SECTION 0.5: STRUCTURED LOGGING ==============================
// =========================================================================

const LOG_LEVELS = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
const CURRENT_LOG_LEVEL = (() => {
  const configured = safeTextFallback(process.env.LOG_LEVEL).toUpperCase();
  return Object.prototype.hasOwnProperty.call(LOG_LEVELS, configured) ? LOG_LEVELS[configured] : LOG_LEVELS.INFO;
})();

// Local helper used only during logger bootstrap, before safeText is defined below.
function safeTextFallback(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

function logMessage(level, context, message, meta) {
  if (LOG_LEVELS[level] > CURRENT_LOG_LEVEL) return;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    context,
    message,
    ...(meta && typeof meta === "object" ? meta : {})
  };
  let serialized;
  try {
    serialized = JSON.stringify(entry, (key, value) => {
      if (/password|secret|token|apiKey|authorization|cookie|email|stack|host|name/i.test(key)) return undefined;
      if (typeof value === "string") return value.replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, "[redacted]").replace(/(https?:\/\/[^?\s]+)\?[^\s]+/g, "$1?[redacted]");
      return value;
    });
  } catch {
    serialized = `${entry.timestamp} [${level}] [${context}] ${message}`;
  }
  if (level === "ERROR") console.error(serialized);
  else if (level === "WARN") console.warn(serialized);
  else console.log(serialized);
}

export const logger = {
  error: (context, message, meta) => logMessage("ERROR", context, message, meta),
  warn: (context, message, meta) => logMessage("WARN", context, message, meta),
  info: (context, message, meta) => logMessage("INFO", context, message, meta),
  debug: (context, message, meta) => logMessage("DEBUG", context, message, meta)
};

// =========================================================================
// ========== SECTION 0.7: MONGODB CONNECTION & PERSISTENCE ================
// =========================================================================
//
// Account routes require MongoDB; liveness stays available during an outage.
// Completed scans report persistence failures explicitly. Initial connection
// failures retry; the driver owns recovery after an established connection.

const databaseLifecycle = createDatabaseLifecycle({
  connect: async () => {
    const conn = await mongoose.connect(process.env.MONGODB_URI, {
      autoIndex: process.env.NODE_ENV !== "production",
      autoCreate: process.env.NODE_ENV !== "production",
      maxPoolSize: 10,
      minPoolSize: 1,
      serverSelectionTimeoutMS: 8000,
      socketTimeoutMS: 45000
    });
    logger.info("DB", "mongodb_connected", {});
    return conn.connection;
  },
  onFailure: (error, retryInMs) => logger.error("DB", "mongodb_connection_failed", {
    category: databaseFailureCategory(error), retryInMs
  })
});

/**
 * Reusable, idempotent MongoDB connection function. Safe to call multiple
 * times (e.g. on repeated cold starts or accidental re-invocation) without
 * opening duplicate connections: if already connected, returns the existing
 * connection; if a connection attempt is already in flight, returns that
 * same in-flight promise instead of starting a second one.
 */
export async function connectToDatabase() {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  const uri = safeText(process.env.MONGODB_URI);
  if (!uri) {
    logger.warn("DB", "mongodb_uri_missing", { message: "MONGODB_URI is not set; accounts and persistent reports are unavailable." });
    return null;
  }

  return databaseLifecycle.start();
}

mongoose.connection.on("disconnected", () => {
  logger.warn("DB", "mongodb_disconnected", {});
});

mongoose.connection.on("error", (err) => {
  logger.error("DB", "mongodb_runtime_error", { category: databaseFailureCategory(err) });
});

// --- Report model ---------------------------------------------------------
// Guarded against duplicate registration: on platforms/tools that can
// re-evaluate this module (hot-reload, repeated imports in tests, etc.),
// calling mongoose.model() twice with the same name throws. Re-using an
// already-registered model instead of redefining it avoids that entirely,
// and also means if a Report model already existed in this codebase, this
// picks it up rather than duplicating it.
const reportSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", default: null, index: true },
    url: { type: String, required: true, index: true },
    finalUrl: { type: String },
    title: { type: String, default: "" },
    overallScore: { type: Number, default: null },
    scanDate: { type: Date, default: Date.now, index: true },
    crawlResult: {
      method: String,
      status: Number,
      contentSize: Number,
      duration: Number,
      retryCount: Number
    },
    seoScore: Number,
    geoScore: Number,
    aeoScore: Number,
    eeatScore: Number,
    trustScore: Number,
    authorityScore: Number,
    citationScore: Number,
    coreWebVitals: {
      available: { type: Boolean, default: false },
      score: { type: Number, default: null },
      dataSource: { type: String, default: null },
      lcpMs: { type: Number, default: null },
      inpMs: { type: Number, default: null },
      cls: { type: Number, default: null }
    },
    schemaSummary: {
      detectedTypes: [String],
      schemaCount: Number,
      recommendedSchemas: [String]
    },
    entitySummary: {
      totalEntities: Number,
      brands: [String],
      organizations: [String]
    },
    recommendations: [mongoose.Schema.Types.Mixed],
    pdfPath: { type: String, default: null },
    snapshotJSON: { type: String, select: false },
    snapshotStatus: { type: String, enum: ["complete", "too_large"] }
  },
  { timestamps: true }
);

export const Report = mongoose.models.Report || mongoose.model("Report", reportSchema);

// --- Project model -----------------------------------------------------
// Groups multiple tracked URLs under a named project belonging to a user.
// Reports can optionally be tagged with a projectId (see reportSchema
// above) so a project's report history can be queried directly.
const projectSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    name: { type: String, required: true, trim: true },
    urls: { type: [String], default: [] },
    description: { type: String, default: "" },
    performanceBaseline: { type: String, select: false },
    performanceCurrent: { type: String, select: false }
  },
  { timestamps: true }
);

export const Project = mongoose.models.Project || mongoose.model("Project", projectSchema);

// --- Site-wide crawl job model ------------------------------------------
// Tracks a background multi-page crawl job. Each page discovered is
// analyzed via the existing analyzeSingleUrl pipeline (no duplicate
// scoring logic) — this model only stores job progress and the site-wide
// aggregate findings that emerge from combining multiple pages' results.
const siteCrawlJobSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    rootUrl: { type: String, required: true },
    maxPages: { type: Number, default: 10 },
    status: { type: String, enum: ["pending", "running", "completed", "failed", "interrupted"], default: "pending", index: true },
    discoveryMethod: { type: String, default: null },
    discoveredUrls: { type: [String], default: [] },
    pages: [
      {
        url: String,
        status: { type: String, enum: ["pending", "success", "blocked", "error"], default: "pending" },
        title: String,
        overallScore: Number,
        seoScore: Number,
        geoScore: Number,
        aeoScore: Number,
        eeatScore: Number,
        trustScore: Number,
        authorityScore: Number,
        citationScore: Number,
        wordCount: Number,
        reportId: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
        error: { type: String, default: null }
      }
    ],
    siteWideFindings: {
      pagesCrawled: { type: Number, default: 0 },
      pagesFailed: { type: Number, default: 0 },
      averages: {
        seoScore: Number, geoScore: Number, aeoScore: Number,
        eeatScore: Number, trustScore: Number, authorityScore: Number, citationScore: Number
      },
      duplicateTitleGroups: [{ title: String, urls: [String] }],
      duplicateMetaGroups: [{ metaDescription: String, urls: [String] }],
      orphanPages: [String],
      thinContentPages: [{ url: String, wordCount: Number }]
    },
    errorMessage: { type: String, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

export const SiteCrawlJob = mongoose.models.SiteCrawlJob || mongoose.model("SiteCrawlJob", siteCrawlJobSchema);

// In-memory tracker of jobs currently executing in THIS process, so a
// graceful shutdown can mark them "interrupted" in MongoDB rather than
// leaving them stuck at "running" forever if the process exits mid-job
// (e.g. during a Render rolling deploy).
export const activeSiteCrawlJobIds = new Set();

/**
 * Persists a completed scan payload as a Report document. Never throws and
 * never delays or fails the scan response on error — any failure (including
 * "not connected") is logged and swallowed, per the requirement that a
 * database problem must never break a working scan.
 */
export async function saveReportToDatabase(payload, crawl, ownerContext = {}) {
  try {
    if (mongoose.connection.readyState !== 1) {
      logger.warn("DB", "report_save_skipped", { reason: "MongoDB not connected", url: payload?.resolvedUrl });
      return null;
    }

    const doc = await Report.create({
      ...createReportSnapshot(payload),
      userId: ownerContext.userId || null,
      projectId: ownerContext.projectId || null,
      url: payload.resolvedUrl,
      finalUrl: crawl?.finalUrl || payload.resolvedUrl,
      title: safeText(payload.title, ""),
      overallScore: payload.overallAIVisibilityScore != null ? payload.overallAIVisibilityScore : null,
      crawlResult: {
        method: crawl?.crawlMethod || crawl?.method,
        status: crawl?.status,
        contentSize: crawl?.contentLength || crawl?.contentSize,
        duration: safeGetProperty(payload, "crawl.duration"),
        retryCount: crawl?.retryCount
      },
      seoScore: payload.seoScore,
      geoScore: payload.geoScore,
      aeoScore: payload.aeoScore,
      eeatScore: payload.eeatScore,
      trustScore: payload.trustScore,
      authorityScore: payload.authorityScore,
      citationScore: payload.citationScore,
      coreWebVitals: {
        available: Boolean(payload.coreWebVitals?.available),
        score: payload.coreWebVitals?.score ?? null,
        dataSource: payload.coreWebVitals?.dataSource ?? null,
        lcpMs: payload.coreWebVitals?.raw?.field?.lcp ?? payload.coreWebVitals?.raw?.lab?.lcp ?? null,
        inpMs: payload.coreWebVitals?.raw?.field?.inp ?? payload.coreWebVitals?.raw?.lab?.inp ?? null,
        cls: payload.coreWebVitals?.raw?.field?.cls ?? payload.coreWebVitals?.raw?.lab?.cls ?? null
      },
      schemaSummary: {
        detectedTypes: safeArray(payload.schema?.detectedTypes),
        schemaCount: payload.schemaCount,
        recommendedSchemas: safeArray(payload.recommendedSchemas)
      },
      entitySummary: {
        totalEntities: safeNumber(payload.entityDetails?.totalEntityCount),
        brands: safeArray(payload.entityDetails?.brands),
        organizations: safeArray(payload.entityDetails?.organizations)
      },
      recommendations: safeArray(payload.roadmap),
      pdfPath: payload.pdfPath || null
    });

    logger.info("DB", "report_saved", { id: doc._id.toString(), url: payload.resolvedUrl });
    return doc;
  } catch (err) {
    logger.error("DB", "report_save_failed", { error: err.message, url: payload?.resolvedUrl });
    return null;
  }
}

/**
 * Minimal safe nested-property getter, scoped to this section so it has no
 * dependency ordering requirement on safeGet-style helpers defined later.
 */
function safeGetProperty(obj, path) {
  try {
    return path.split(".").reduce((acc, key) => (acc !== undefined && acc !== null ? acc[key] : undefined), obj);
  } catch {
    return undefined;
  }
}

// --- User accounts ---------------------------------------------------------
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || Buffer.byteLength(JWT_SECRET) < 32) {
  // Fatal, by design: authentication must never sign tokens with a
  // hardcoded or generated fallback secret. Fail loudly at startup rather
  // than silently running with an insecure key.
  console.error("FATAL: JWT_SECRET environment variable is required and was not set. Refusing to start.");
  logger.error("AUTH", "jwt_secret_missing_fatal", { message: "JWT_SECRET environment variable is required and was not set." });
  process.exit(1);
}

// --- Login brute-force protection (per IP and per email) ------------------
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const loginAttemptsByIp = new Map();
const loginAttemptsByEmail = new Map();

function getLoginAttemptRecord(map, key) {
  let record = map.get(key);
  if (!record) {
    record = { count: 0, lockedUntil: 0, firstAttemptAt: Date.now() };
    map.set(key, record);
  }
  return record;
}

function isLoginLocked(ip, email) {
  const now = Date.now();
  const ipLockedUntil = loginAttemptsByIp.get(ip)?.lockedUntil || 0;
  const emailLockedUntil = loginAttemptsByEmail.get(email)?.lockedUntil || 0;
  const lockedUntil = Math.max(ipLockedUntil, emailLockedUntil);
  return lockedUntil > now ? lockedUntil : 0;
}

function recordFailedLogin(ip, email) {
  const now = Date.now();
  const ipRecord = getLoginAttemptRecord(loginAttemptsByIp, ip);
  const emailRecord = getLoginAttemptRecord(loginAttemptsByEmail, email);
  ipRecord.count += 1;
  emailRecord.count += 1;
  if (ipRecord.count >= LOGIN_MAX_ATTEMPTS) ipRecord.lockedUntil = now + LOGIN_LOCKOUT_MS;
  if (emailRecord.count >= LOGIN_MAX_ATTEMPTS) emailRecord.lockedUntil = now + LOGIN_LOCKOUT_MS;
}

function resetLoginAttempts(ip, email) {
  loginAttemptsByIp.delete(ip);
  loginAttemptsByEmail.delete(email);
}

// Periodic cleanup of stale, non-locked entries to prevent unbounded
// memory growth from one-off failed attempts that never escalate.
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of loginAttemptsByIp.entries()) {
    if (record.lockedUntil < now && now - record.firstAttemptAt > LOGIN_LOCKOUT_MS) loginAttemptsByIp.delete(key);
  }
  for (const [key, record] of loginAttemptsByEmail.entries()) {
    if (record.lockedUntil < now && now - record.firstAttemptAt > LOGIN_LOCKOUT_MS) loginAttemptsByEmail.delete(key);
  }
}, 5 * 60 * 1000).unref();

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    apiKey: { type: String, required: true, unique: true },
    plan: { type: String, enum: Object.keys(PLAN_LIMITS), default: "free" },
    scansToday: { type: Number, default: 0 },
    lastScanReset: { type: Date, default: Date.now },
    sessionVersion: { type: Number, default: 0 },
    billingCheckoutNonce:String, billingMode:String, billingPlan:String, billingState:String, billingSubscriptionId:String, billingCustomerId:String, paidThrough:Date, lastBillingAt:Date,
    gscGrant: { type: String, select: false },
    gscPending: { type: String, select: false }
  },
  { timestamps: true }
);

export const User = mongoose.models.User || mongoose.model("User", userSchema);

export function generateApiKey() {
  return crypto.randomBytes(24).toString("hex");
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

export async function verifyPasswordHash(password, hash) {
  return bcrypt.compare(password, hash);
}

export function authStamp(user) {
  return crypto.createHmac("sha256", JWT_SECRET).update(`${user.passwordHash}:${user.apiKey}:${user.sessionVersion || 0}`).digest("hex");
}
export function requestToken(req) {
  if (req.headers.authorization) return safeText(req.headers.authorization).replace(/^Bearer\s+/i, "");
  const cookie = safeText(req.headers.cookie).split(";").find(x => x.trim().startsWith("aegis_session="));
  return cookie ? cookie.trim().slice("aegis_session=".length) : "";
}
function setSession(res, token) {
  res.cookie("aegis_session", token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: 8 * 3600000 });
  res.setHeader("Cache-Control", "no-store");
}
function sessionMatches(user, decoded) {
  return decoded?.stamp === authStamp(user);
}
export function signAuthToken(user) {
  return jwt.sign({ sub: user._id.toString(), stamp: authStamp(user) }, JWT_SECRET, { expiresIn: "8h", algorithm: "HS256" });
}

export function verifyAuthToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return null;
  }
}

// =========================================================================
// ========== SECTION 1: EXPRESS MIDDLEWARE SETUP =========================
// =========================================================================

export const app = express();
const publicDir = fileURLToPath(new URL("./public", import.meta.url));

// Required for correct req.ip resolution behind reverse proxies (Render, etc.)
app.set("trust proxy", process.env.TRUST_PROXY_HOPS === "1" ? 1 : false);
app.disable("x-powered-by");

app.use(cors({ origin: process.env.APP_ORIGIN || false }));
installPremiumWebhook(app, express, { User });
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  const expected = process.env.APP_ORIGIN || `${req.protocol}://${req.get('host')}`;
  if (!['GET','HEAD','OPTIONS'].includes(req.method) && req.get('origin') && req.get('origin') !== expected) {
    return res.status(403).json({ success: false, message: "Request origin rejected." });
  }
  if (!['GET','HEAD','OPTIONS'].includes(req.method) && req.headers.cookie && !req.headers.authorization) {
    if (req.get('origin') !== expected) return res.status(403).json({ success: false, message: "Request origin rejected." });
  }
  res.setHeader("Cache-Control", "no-store");
  next();
});


// Manual security headers (avoids introducing new npm dependencies while
// still shipping the standard hardening headers a production API needs).
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});

// Lightweight structured request logging + request-id correlation.
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  const startedAt = Date.now();
  res.setHeader("X-Request-Id", req.requestId);
  res.on("finish", () => {
    logger.info("HTTP", "request_completed", {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      responseBytes: Number(res.getHeader("Content-Length")) || 0,
      responseType: String(res.getHeader("Content-Type") || "")
    });
  });
  next();
});

app.get("/welcome.html", (req, res) => res.redirect(301, "/welcome"));
app.get("/welcome", (req, res) => res.sendFile(path.join(publicDir, "welcome.html")));
app.use((req, res, next) => {
  if (req.path === "/" || req.path === "/index.html") res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});
app.use(express.static(publicDir, { maxAge: "1h", dotfiles: "deny" }));

// =========================================================================
// ========== SECTION 1.5: MIDDLEWARE SECURITY & LIMITS ===================
// =========================================================================

/**
 * Evicts stale/excess anonymous rate-limit entries so the in-memory
 * saasUsers map can't grow without bound under sustained anonymous traffic.
 */
function pruneAnonymousUsers() {
  const now = Date.now();
  const anonKeys = [];

  for (const key of Object.keys(saasUsers)) {
    if (!key.startsWith("anon-")) continue;
    const user = saasUsers[key];
    if (now - safeNumber(user.lastSeenAt, user.lastScanReset) > ANON_USER_TTL_MS) {
      delete saasUsers[key];
    } else {
      anonKeys.push(key);
    }
  }

  if (anonKeys.length > MAX_ANON_USERS) {
    anonKeys
      .sort((a, b) => safeNumber(saasUsers[a]?.lastSeenAt) - safeNumber(saasUsers[b]?.lastSeenAt))
      .slice(0, anonKeys.length - MAX_ANON_USERS)
      .forEach(key => delete saasUsers[key]);
  }
}

setInterval(pruneAnonymousUsers, 30 * 60 * 1000).unref();

export async function reserveAccountUsage(user, units) {
  if (!Number.isSafeInteger(units) || units < 0 || units > 50) throw new Error("Invalid quota reservation");
  const plan = user.billingSubscriptionId ? effectivePremiumPlan(user) : user.plan;
  const limit = PLAN_LIMITS[plan] || PLAN_LIMITS.free;
  const cutoff = new Date(Date.now() - 86400000);
  await User.updateOne({ _id: user._id, lastScanReset: { $lte: cutoff } },
    { $set: { scansToday: 0, lastScanReset: new Date() } });
  return User.findOneAndUpdate({ _id: user._id, scansToday: { $lte: limit - units }, plan: user.plan, ...(user.billingSubscriptionId && plan !== "free" ? {billingState:"active",paidThrough:{$gt:new Date()},lastBillingAt:user.lastBillingAt} : {}) },
    { $inc: { scansToday: units } }, { new: true });
}

export async function authenticateAndRateLimit(req, res, next) {
  try {
    if (req.query.apiKey) return res.status(400).json({ success: false, message: "Send credentials in the Authorization header." });
    const rawToken = requestToken(req);
    let user;
    if (rawToken) {
      const decoded = rawToken.split(".").length === 3 ? verifyAuthToken(rawToken) : null;
      if (rawToken.includes(".") && !decoded?.sub) return res.status(401).json({ success: false, message: "Invalid authentication token." });
      if (mongoose.connection.readyState !== 1) return res.status(503).json({ success: false, message: "Account services temporarily unavailable." });
      user = decoded?.sub ? await User.findById(decoded.sub) : await User.findOne({ apiKey: rawToken });
      if (!user || decoded && !sessionMatches(user, decoded)) return res.status(401).json({ success: false, message: "Invalid credentials." });
    } else {
      if (process.env.ENABLE_ANONYMOUS_SCANS !== "true") return res.status(401).json({ success: false, message: "Please log in to scan websites." });
      pruneAnonymousUsers();
      const key = `anon-${req.ip}`;
      user = saasUsers[key] ||= { plan: "free", scansToday: 0, lastScanReset: Date.now(), apiKey: key };
      user.lastSeenAt = Date.now();
      if (Date.now() - user.lastScanReset >= 86400000) { user.scansToday = 0; user.lastScanReset = Date.now(); }
    }
    if (user._id && deletingAccountIds.has(String(user._id))) return res.status(409).json({success:false,message:"Account deletion in progress."});
    const urls = req.path === "/compare-multi" ? safeText(req.query.urls).split(",").filter(Boolean) :
      [req.query.url, ...(["/compare", "/content-gap", "/gap-analysis", "/keyword-theft"].includes(req.path) ? [req.query.competitor] : [])];
    if (urls.length < 1 || urls.length > 5 || urls.some(u => !enforceSecureUrl(u))) return res.status(400).json({ success: false, message: "Provide valid public website URLs." });
    if (req.query.projectId) {
      if (!user._id || !mongoose.Types.ObjectId.isValid(req.query.projectId)) return res.status(400).json({ success: false, message: "Invalid project." });
      const project = await Project.findOne({ _id: req.query.projectId, userId: user._id });
      if (!project) return res.status(404).json({ success: false, message: "Project not found." });
      req.scanProjectId = project._id;
    }
    // Alias only redirects and must not consume quota twice.
    const units = req.path === "/gap-analysis" ? 0 : urls.length;
    if (user._id) {
      const reserved = await reserveAccountUsage(user, units);
      if (!reserved) return res.status(429).json({ success: false, status: "LIMIT_EXCEEDED", message: "Insufficient daily scan quota." });
      req.user = { _id: reserved._id, plan: reserved.plan, scansToday: reserved.scansToday, apiKey: reserved.apiKey };
    } else {
      if (user.scansToday + units > PLAN_LIMITS.free) return res.status(429).json({ success: false, status: "LIMIT_EXCEEDED", message: "Daily scan quota exceeded." });
      user.scansToday += units;
      req.user = user;
    }
    next();
  } catch (err) { next(err); }
}

/**
 * Strict account-authentication middleware for endpoints that represent a
 * user's own data (dashboard stats, reports, projects) rather than a
 * scan-triggering action. Unlike authenticateAndRateLimit, this never falls
 * back to anonymous/API-key access and never touches scan quotas — it
 * simply requires a valid, currently-issued JWT for a real Mongo account.
 */
export async function requireAuth(req, res, next) {
  const token = requestToken(req);
  const decoded = token ? verifyAuthToken(token) : null;

  if (!decoded?.sub || !mongoose.Types.ObjectId.isValid(decoded.sub)) {
    return res.status(401).json({ success: false, message: "Authentication required. Please log in." });
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ success: false, message: "This feature is temporarily unavailable (database not connected)." });
  }

  try {
    const dbUser = await User.findById(decoded.sub);
    if (!dbUser || !sessionMatches(dbUser, decoded)) {
      return res.status(401).json({ success: false, message: "Account not found." });
    }
    req.authUser = dbUser;
    next();
  } catch (err) {
    logger.error("AUTH", "require_auth_failed", { error: err.message });
    res.status(500).json({ success: false, message: "Authentication check failed." });
  }
}

/**
 * Wraps an async Express handler so rejected promises are always forwarded
 * to Express's error pipeline instead of crashing the process or hanging
 * the request.
 */
export function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// =========================================================================
// ========== SECTION 2: SANITIZERS & STABILITY HARDENING ==================
// =========================================================================

export const safeText = (input, fallback = "") => {
  if (input === undefined || input === null) return fallback;
  return String(input).trim();
};

export const safeNumber = (v, fallback = 0) => {
  const num = Number(v);
  return Number.isFinite(num) ? num : fallback;
};

export const safeArray = (v) => (Array.isArray(v) ? v : []);

export const safeObject = (v, fallback = {}) => {
  return (v && typeof v === "object" && !Array.isArray(v)) ? v : fallback;
};

export const safeBoolean = (v) => Boolean(v);

export const safeArraySlice = (arr, start, end) => {
  return Array.isArray(arr) ? arr.slice(start, end) : [];
};

export const clamp = (num, min = 0, max = 100) => {
  const val = Number(num);
  return Math.min(max, Math.max(min, isNaN(val) ? 0 : val));
};
export function buildMetric({ name, raw, max, weight, reason, evidence, recommendation, available = raw != null }) {
  if (!available) return { metric: name, rawValue: null, maxValue: max, weight: 0, contribution: 0, passed: null, reason: "Not measured or unavailable.", evidence: evidence || "No supporting evidence available.", recommendation: null, expectedImprovement: 0 };
  const safeMax = max > 0 ? max : 1;
  const clampedRaw = clamp(raw, 0, safeMax);
  const ratio = clampedRaw / safeMax;
  const contribution = Math.round(ratio * weight * 100) / 100;
  const passed = ratio >= 1;

  return {
    metric: name,
    rawValue: clampedRaw,
    maxValue: safeMax,
    weight,
    contribution,
    passed,
    reason,
    evidence: safeText(evidence, "No supporting evidence captured for this metric."),
    recommendation: passed ? null : safeText(recommendation, `Improve ${name.toLowerCase()} to recover lost points.`),
    expectedImprovement: passed ? 0 : Math.round((weight - contribution) * 100) / 100
  };
}
export function aggregateMetrics(metrics) {
  const totalWeight = metrics.reduce((sum, m) => sum + m.weight, 0);
  const totalContribution = metrics.reduce((sum, m) => sum + m.contribution, 0);
  const score = totalWeight > 0 ? clamp(Math.round((totalContribution / totalWeight) * 100)) : null;

  return {
    score,
    status: score === null ? "No Data Available" : score >= 80 ? "Optimized" : score >= 50 ? "Satisfactory" : "Critical Improvements Needed",
    auditPassed: score >= 80,
    metrics,
    passedMetrics: metrics.filter(m => m.passed).map(m => m.metric),
    failedMetrics: metrics.filter(m => m.passed === false).map(m => m.metric),
    totalExpectedImprovement: Math.round(metrics.reduce((s, m) => s + m.expectedImprovement, 0) * 100) / 100
  };
}
/**
 * Classifies a failed metric into a Priority/Impact/Difficulty recommendation
 * object purely from its own weight/expectedImprovement — no static or
 * guessed values, no randomness.
 */
export function classifyRecommendation(metric) {
  const impact = metric.expectedImprovement;
  const priority = impact >= 10 ? "HIGH" : impact >= 5 ? "MEDIUM" : "LOW";
  const difficulty = /schema|https|canonical|meta|alt|viewport/i.test(metric.metric) ? "EASY"
    : /content|depth|readab|entity|link/i.test(metric.metric) ? "MODERATE"
    : "MODERATE";
  return {
    metric: metric.metric,
    priority,
    impact: priority,
    difficulty,
    recommendation: metric.recommendation,
    estimatedGain: impact
  };
}

/**
 * Wraps an aggregateMetrics() result into the enterprise-standard score
 * object shape required across every scoring category. Purely additive —
 * every existing field the aggregateMetrics result already carries (score,
 * status, metrics, etc.) is preserved unchanged; this only appends the new
 * standardized keys on top so existing frontend/API consumers are unaffected.
 */
export function buildStandardizedScoreOutput(aggregateResult, categoryWeight = 100) {
  const failed = aggregateResult.metrics.filter(m => m.passed === false);
  return {
    ...aggregateResult,
    score: aggregateResult.score ?? aggregateResult.aeoScore ?? aggregateResult.authorityScore ?? aggregateResult.trustScore,
    maxScore: 100,
    weight: categoryWeight,
    evidence: aggregateResult.metrics.map(m => `${m.metric}: ${m.evidence}`),
    penalties: failed.map(m => ({ metric: m.metric, penalty: m.expectedImprovement, reason: m.reason })),
    recommendations: failed.filter(m => m.recommendation).map(classifyRecommendation),
    expectedGain: aggregateResult.totalExpectedImprovement
  };
}

export const cleanText = (input) => {
  let text = safeText(input);
  for (const pattern of BAD_PATTERNS) {
    text = text.replace(pattern, "");
  }
  return text.replace(/\s+/g, " ").trim();
};

export const cleanDomainBrand = (url) => {
  try {
    const u = safeText(url);
    if (!u) return "Brand Authority";
    const parsed = new URL(u.match(/^https?:\/\//i) ? u : 'https://' + u);
    const host = parsed.hostname.replace("www.", "");
    const brand = host.split('.')[0] || 'Brand Authority';
    return brand.charAt(0).toUpperCase() + brand.slice(1);
  } catch {
    return "Brand Authority";
  }
};

export const tokenizeKeywords = (text = "", language = "") => keywordEvidence(text, language).terms.map(x => x.term);

export const normalizeUrl = (value) => {
  try { const url = new URL(value); url.hash = ""; return url.href; }
  catch { return safeText(value); }
};

// Real keyword demand/ranking data is unavailable without a connected data source.
export const getKeywordDifficulty = () => null;
export const getKeywordOpportunity = () => null;
export const getDeterministicSearchVolume = () => null;

/**
 * Returns true if a hostname resolves to a private/loopback/link-local
 * address space or is otherwise an internal-network target. Used to block
 * SSRF attempts through the crawl engine (e.g. scanning http://localhost or
 * internal cloud metadata endpoints).
 */
export function isPrivateOrReservedHost(hostname) {
  const host = safeText(hostname).toLowerCase();
  if (!host) return true;
  return PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(host));
}

export const enforceSecureUrl = (inputUrl) => {
  let cleaned = safeText(inputUrl).trim();
  if (!cleaned || cleaned.length > MAX_URL_LENGTH) return null;

  if (!cleaned.match(/^https?:\/\//i)) {
    cleaned = "https://" + cleaned;
  }

  try {
    const parsed = parsePublicUrl(cleaned);
    if (!/^https?:$/i.test(parsed.protocol)) return null;

    const hostParts = parsed.hostname.split('.');
    if (hostParts.length < 2) {
      // Allow single-label hosts only if they're not reserved (still reject).
      if (isPrivateOrReservedHost(parsed.hostname)) return null;
      return null;
    }
    const tld = hostParts[hostParts.length - 1];
    if (tld.length < 2 || /\d/.test(tld)) return null;
    if (isPrivateOrReservedHost(parsed.hostname)) return null;

    return parsed.href;
  } catch (e) {
    return null;
  }
};

export const countWords = (text) => {
  const clean = safeText(text);
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
};
/**
 * Heuristic syllable counter (vowel-group based) used for real Flesch
 * Reading Ease calculation — no external NLP dependency required.
 */
export function countSyllables(word) {
  const w = String(word).toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return 0;
  const matches = w.match(/[aeiouy]+/g);
  let count = matches ? matches.length : 1;
  if (w.endsWith("e") && count > 1) count--;
  return Math.max(1, count);
}

/**
 * Real Flesch Reading Ease score computed from actual word/sentence/
 * syllable counts in the supplied text — not a static estimate.
 */
export function calculateReadability(text, language = "") {
  const clean = safeText(text);
  const letters = clean.match(/\p{L}/gu) || [];
  const latinShare = letters.length ? letters.filter(c => /[a-z]/i.test(c)).length / letters.length : 0;
  // Flesch uses English syllable patterns. Never reward or penalize unsupported languages.
  const english = /^en(?:-|$)/i.test(language);
  if (!letters.length || (language && !english) || latinShare < 0.95) {
    return {available: false, fleschScore: null, label: "English readability unavailable for this text", avgWordsPerSentence: null, avgSyllablesPerWord: null};
  }
  const sentences = clean.split(/[.!?]+/).filter(s => s.trim().length > 0);
  const words = clean.split(/\s+/).filter(Boolean);
  const sentenceCount = sentences.length || 1;
  const wordCount = words.length || 1;
  const syllableCount = words.reduce((sum, w) => sum + countSyllables(w), 0);

  const fleschScore = 206.835 - (1.015 * (wordCount / sentenceCount)) - (84.6 * (syllableCount / wordCount));
  const clampedScore = clamp(Math.round(fleschScore), 0, 100);

  let label;
  if (clampedScore >= 70) label = "Easy to read";
  else if (clampedScore >= 50) label = "Standard readability";
  else if (clampedScore >= 30) label = "Fairly difficult";
  else label = "Very difficult to read";

  return { available: true, languageAssumed: !language, fleschScore: clampedScore, label, avgWordsPerSentence: parseFloat((wordCount / sentenceCount).toFixed(1)), avgSyllablesPerWord: parseFloat((syllableCount / wordCount).toFixed(2)) };
}

/**
 * Detects internally-duplicated paragraph blocks (the same or near-identical
 * paragraph repeated within the page). This is a single-page duplication
 * check only — it cannot detect duplication against other pages/domains
 * without a full-site or web-wide index, which this architecture doesn't
 * have. That limitation is stated explicitly in the returned evidence
 * rather than silently implying broader duplicate-content coverage.
 */
export function detectInternalDuplication($) {
  const paragraphs = $("p").map((_, el) => safeText($(el).text())).get().filter(p => p.length > 40);
  const normalized = paragraphs.map(p => p.toLowerCase().replace(/\s+/g, " ").trim());
  const counts = {};
  normalized.forEach(p => { counts[p] = (counts[p] || 0) + 1; });
  const duplicates = Object.entries(counts).filter(([, count]) => count > 1);

  return {
    totalParagraphs: paragraphs.length,
    duplicateBlockCount: duplicates.length,
    duplicateInstances: duplicates.reduce((sum, [, count]) => sum + (count - 1), 0),
    scopeNote: "Checked for repeated paragraph blocks within this single page only. Cross-page or cross-domain duplicate content requires a full-site or web index, which was not performed."
  };
}

/**
 * Computes keyword density for the page's own top extracted keywords and
 * flags stuffing if any single keyword exceeds a natural density threshold.
 */
export function detectKeywordStuffing(text, topKeywords) {
  const words = safeText(text).toLowerCase().split(/\s+/).filter(Boolean);
  const totalWords = words.length || 1;

  const densities = safeArray(topKeywords).map(kw => {
    const occurrences = words.filter(w => w.replace(/[^\w]/g, "") === kw).length;
    const density = (occurrences / totalWords) * 100;
    return { keyword: kw, occurrences, density: parseFloat(density.toFixed(2)) };
  });

  const stuffed = densities.filter(d => d.density > 3.5);

  return {
    densities,
    stuffingDetected: stuffed.length > 0,
    stuffedKeywords: stuffed.map(d => d.keyword)
  };
}
export const unique = (arr) => {
  return [...new Set(safeArray(arr))];
};

export const slugify = (text) => {
  return safeText(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "");
};

/**
 * Deterministic content hash used to de-duplicate structurally identical
 * JSON-LD blocks (e.g. the same Organization schema declared twice).
 */
export function hashJsonLdItem(item) {
  try {
    return crypto.createHash("sha1").update(JSON.stringify(item)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Minimal structural validation for a parsed JSON-LD node. Rejects anything
 * that isn't a plausible schema.org object before it's trusted downstream.
 */
export function isValidJsonLdNode(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (!item['@type'] && !item['@graph']) return false;
  return true;
}

export function detectBlockedReason(html, status, redirectCount = 0) {
  const text = safeText(html).toLowerCase();
  const signals = [];

  if (status === 403 || status === 401) {
    return { blocked: true, system: "Cloudflare/CDN Forbidden", reason: "Server returned a security response status of 403/401.", signals: ["http_403_401"] };
  }
  if (status === 404) {
    return { blocked: true, system: "Not Found", reason: "Target document could not be located (404).", signals: ["http_404"] };
  }
  if (status === 429) {
    return { blocked: true, system: "Rate Limiter Block", reason: "Target endpoint rate-limited the crawler.", signals: ["http_429"] };
  }
  if (status >= 500) {
    return { blocked: true, system: "Origin Server Error", reason: `Target returned a server-side error status (${status}).`, signals: ["http_5xx"] };
  }

  if (text.includes("cloudflare") || text.includes("cf-browser-verification") || text.includes("ray id:") || text.includes("cf-chl-bypass") || text.includes("__cf_chl")) {
    return { blocked: true, system: "Cloudflare Turnstile", reason: "Cloudflare challenge page detected.", signals: ["cloudflare_challenge"] };
  }
  if (text.includes("captcha") || text.includes("recaptcha") || text.includes("hcaptcha") || text.includes("verify you are human") || text.includes("are you a robot")) {
    return { blocked: true, system: "CAPTCHA Block", reason: "Page validation challenge triggered.", signals: ["captcha"] };
  }
  if (text.includes("just a moment") && text.includes("checking your browser")) {
    return { blocked: true, system: "DDoS Mitigation Screen", reason: "Active browser checking screen encountered.", signals: ["js_challenge"] };
  }
  if (text.includes("access denied") || text.includes("you don't have permission")) {
    return { blocked: true, system: "Access Denied", reason: "Server explicitly denied access to the requested resource.", signals: ["access_denied"] };
  }
  if (text.includes("pardon our interruption") || text.includes("unusual traffic")) {
    return { blocked: true, system: "Bot Mitigation Interstitial", reason: "Target displayed a bot-mitigation interstitial page.", signals: ["bot_interstitial"] };
  }

  // WAF signatures — generic vendor fingerprints beyond Cloudflare.
  const wafSignatures = [
    "web application firewall", "blocked by security policy", "incapsula incident",
    "sucuri website firewall", "mod_security", "akamai reference number",
    "request blocked by imperva", "the requested url was rejected"
  ];
  const matchedWaf = wafSignatures.find(sig => text.includes(sig));
  if (matchedWaf) {
    return { blocked: true, system: "Web Application Firewall", reason: `WAF signature detected: "${matchedWaf}".`, signals: ["waf_signature"] };
  }

  // Login-wall detection — content is gated behind authentication rather
  // than genuinely blocked, but downstream SEO analysis would be equally
  // meaningless since we're not seeing the real page.
  const loginPhrases = [
    "please sign in to continue", "please log in to continue", "you must log in",
    "login required to view this page", "sign in to view this content", "you need to be logged in"
  ];
  const matchedLogin = loginPhrases.find(p => text.includes(p));
  const hasPasswordField = /<input[^>]+type=["']password["']/i.test(html);
  if (matchedLogin || (hasPasswordField && text.length < 2500)) {
    return { blocked: true, system: "Authentication Wall", reason: matchedLogin ? `Login-gated content detected: "${matchedLogin}".` : "Password field detected on a very short page, indicating a login gate rather than real content.", signals: ["login_wall"] };
  }

  // Soft-404: HTTP 200 but the page body indicates the resource doesn't
  // exist. Requires BOTH a not-found phrase AND thin content, to avoid
  // false-positives on pages that merely mention "404" in passing (e.g. a
  // blog post about HTTP status codes).
  const notFoundPhrases = [
    "page not found", "404 error", "content not available", "this page doesn't exist",
    "the page you are looking for", "we couldn't find that page", "oops! that page can't be found"
  ];
  const matchedNotFound = notFoundPhrases.find(p => text.includes(p));
  const visibleTextLength = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;
  if (matchedNotFound && visibleTextLength < 1200) {
    return { blocked: true, system: "Soft 404", reason: `Page returned HTTP 200 but content indicates a not-found state: "${matchedNotFound}".`, signals: ["soft_404"] };
  }

  if (redirectCount > 5) {
    signals.push("excessive_redirects");
  }

  return { blocked: false, system: null, reason: null, signals };
}
/**
 * Supplementary block/error signatures beyond what detectBlockedReason
 * already covers: JavaScript-required walls, bot-verification challenges,
 * maintenance pages, generic error templates, custom 404s, and empty HTML.
 * Kept separate so detectBlockedReason's existing, already-proven signal
 * set is never touched.
 */
export function detectAdditionalPageSignatures(html, title) {
  const text = safeText(html).toLowerCase();
  const titleLower = safeText(title).toLowerCase();
  const visibleTextLength = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;

  if (visibleTextLength < 40 || safeText(html).trim().length < 200) {
    return { matched: true, category: "EMPTY_PAGE", system: "Empty HTML", reason: `Document contains only ${visibleTextLength} character(s) of visible text and ${safeText(html).length} total byte(s) — effectively empty.` };
  }

  const jsRequiredPhrases = ["please enable javascript", "javascript is required", "enable javascript to continue", "this site requires javascript"];
  const matchedJsRequired = jsRequiredPhrases.find(p => text.includes(p));
  if (matchedJsRequired) {
    return { matched: true, category: "BLOCKED_PAGE", system: "JavaScript Required", reason: `Page requires JavaScript to render real content: "${matchedJsRequired}".` };
  }

  const botVerificationPhrases = ["verify you are a human", "bot verification", "automated access detected", "unusual activity from your browser"];
  const matchedBotVerification = botVerificationPhrases.find(p => text.includes(p));
  if (matchedBotVerification) {
    return { matched: true, category: "BLOCKED_PAGE", system: "Bot Verification Challenge", reason: `Bot verification phrase detected: "${matchedBotVerification}".` };
  }

  const maintenancePhrases = ["site is under maintenance", "temporarily unavailable", "scheduled maintenance", "back soon", "we'll be back", "down for maintenance"];
  const matchedMaintenance = maintenancePhrases.find(p => text.includes(p));
  if (matchedMaintenance) {
    return { matched: true, category: "ERROR_PAGE", system: "Maintenance Page", reason: `Maintenance page phrase detected: "${matchedMaintenance}".` };
  }

  const errorTemplatePhrases = ["something went wrong", "an unexpected error has occurred", "internal server error", "application error", "we're sorry, something broke", "an error occurred while processing your request"];
  const matchedErrorTemplate = errorTemplatePhrases.find(p => text.includes(p));
  if (matchedErrorTemplate) {
    return { matched: true, category: "ERROR_PAGE", system: "Generic Error Template", reason: `Error template phrase detected: "${matchedErrorTemplate}".` };
  }

  const looksLike404 = /\b404\b/.test(titleLower) && visibleTextLength < 800;
  if (looksLike404) {
    return { matched: true, category: "ERROR_PAGE", system: "Custom 404 Page", reason: `Title references "404" alongside thin content (${visibleTextLength} chars).` };
  }

  return { matched: false, category: null, system: null, reason: null };
}

/**
 * Page Integrity Score (0-100): evidence-based check across all 13
 * required signals — never a static or guessed number.
 */
export function calculatePageIntegrityScore($, html) {
  const metrics = [];

  const title = safeText($("title").text());
  metrics.push(buildMetric({ name: "Document Title", raw: title.length > 0 ? 8 : 0, max: 8, weight: 8, reason: title ? "Title element present." : "No <title> element found.", evidence: title ? `Title: "${title}".` : "Missing <title>.", recommendation: "Ensure the page serves a real <title> element." }));

  const metaDesc = safeText($('meta[name="description"]').attr("content"));
  metrics.push(buildMetric({ name: "Meta Description", raw: metaDesc.length > 0 ? 7 : 0, max: 7, weight: 7, reason: metaDesc ? "Meta description present." : "No meta description found.", evidence: metaDesc ? `Description present (${metaDesc.length} chars).` : "Missing meta description.", recommendation: "Ensure the page serves a real meta description." }));

  const bodyText = safeText($("body").text()).replace(/\s+/g, " ").trim();
  const bodyTextLength = bodyText.length;
  metrics.push(buildMetric({ name: "Body Text Length", raw: bodyTextLength >= 500 ? 12 : bodyTextLength >= 150 ? 6 : 0, max: 12, weight: 12, reason: bodyTextLength >= 500 ? "Substantial visible body text." : bodyTextLength >= 150 ? "Minimal visible body text." : "Body text is too short to represent real content.", evidence: `${bodyTextLength} character(s) of visible body text.`, recommendation: "Verify the server returned complete page content, not a stub or partial render." }));

  const htmlSize = safeText(html).length;
  const tagCount = (safeText(html).match(/<[a-z][a-z0-9]*(\s|>)/gi) || []).length;
  metrics.push(buildMetric({ name: "DOM Completeness", raw: tagCount >= 40 ? 10 : tagCount >= 15 ? 5 : 0, max: 10, weight: 10, reason: tagCount >= 40 ? "Rich DOM tag structure detected." : tagCount >= 15 ? "Sparse DOM tag structure." : "Extremely thin DOM, unlikely to be a real rendered page.", evidence: `${tagCount} HTML tag(s) across ${htmlSize} byte(s) of markup.`, recommendation: "Confirm the crawler captured the fully rendered page." }));

  const hasNav = $("nav, [role='navigation'], header nav, .navbar, .nav-menu, .site-nav").length > 0;
  metrics.push(buildMetric({ name: "Navigation Exists", raw: hasNav ? 8 : 0, max: 8, weight: 8, reason: hasNav ? "Navigation landmark detected." : "No navigation element detected.", evidence: `Nav landmark match: ${hasNav}.`, recommendation: "Verify navigation rendered." }));

  const hasFooter = $("footer, [role='contentinfo'], .site-footer, .footer").length > 0;
  metrics.push(buildMetric({ name: "Footer Exists", raw: hasFooter ? 7 : 0, max: 7, weight: 7, reason: hasFooter ? "Footer landmark detected." : "No footer element detected.", evidence: `Footer landmark match: ${hasFooter}.`, recommendation: "Verify the footer region rendered." }));

  const hasMain = $("main, [role='main'], article, .main-content, #main, #content").length > 0;
  metrics.push(buildMetric({ name: "Main Content Exists", raw: hasMain ? 10 : 0, max: 10, weight: 10, reason: hasMain ? "Main content landmark detected." : "No main/article content landmark detected.", evidence: `Main content landmark match: ${hasMain}.`, recommendation: "Verify the primary content region rendered." }));

  const h1Count = $("h1").length;
  const h2Count = $("h2").length;
  metrics.push(buildMetric({ name: "Heading Structure", raw: (h1Count > 0 ? 5 : 0) + (h2Count > 0 ? 5 : 0), max: 10, weight: 10, reason: h1Count === 0 ? "No H1 heading found." : h2Count === 0 ? "H1 present but no H2 subheadings." : "H1/H2 hierarchy present.", evidence: `H1 count: ${h1Count}. H2 count: ${h2Count}.`, recommendation: "Verify heading structure rendered." }));

  const canonical = safeText($('link[rel="canonical"]').attr("href"));
  metrics.push(buildMetric({ name: "Canonical Tag", raw: canonical ? 5 : 0, max: 5, weight: 5, reason: canonical ? "Canonical tag present." : "No canonical tag found.", evidence: canonical ? `Canonical: ${canonical}` : "Missing canonical link.", recommendation: "Verify canonical tag rendered." }));

  const visibleContentRatio = htmlSize > 0 ? bodyTextLength / htmlSize : 0;
  metrics.push(buildMetric({ name: "Visible Content Ratio", raw: visibleContentRatio >= 0.08 ? 8 : visibleContentRatio >= 0.03 ? 4 : 0, max: 8, weight: 8, reason: visibleContentRatio >= 0.08 ? "Healthy visible-text-to-markup ratio." : visibleContentRatio >= 0.03 ? "Low but plausible ratio." : "Visible text negligible relative to markup — common on challenge/loading pages.", evidence: `Visible text ratio: ${(visibleContentRatio * 100).toFixed(1)}%.`, recommendation: "Investigate whether this page requires JavaScript to render real content." }));

  metrics.push(buildMetric({ name: "HTML Size", raw: htmlSize >= 3000 ? 5 : htmlSize >= 1000 ? 2 : 0, max: 5, weight: 5, reason: htmlSize >= 3000 ? "Document size consistent with a real page." : htmlSize >= 1000 ? "Document size is on the small side." : "Document size too small to be genuine.", evidence: `Total document size: ${htmlSize} byte(s).`, recommendation: "Verify the full page payload was captured." }));

  const internalLinkCount = $("a[href]").length;
  metrics.push(buildMetric({ name: "Internal Links Present", raw: internalLinkCount >= 5 ? 5 : internalLinkCount > 0 ? 2 : 0, max: 5, weight: 5, reason: internalLinkCount >= 5 ? "Healthy number of links detected." : internalLinkCount > 0 ? "Few links detected." : "No links detected anywhere on the page.", evidence: `${internalLinkCount} <a href> element(s) detected.`, recommendation: "Real pages almost always contain multiple links." }));

  const imageCount = $("img").length;
  metrics.push(buildMetric({ name: "Images Present", raw: imageCount > 0 ? 5 : 0, max: 5, weight: 5, reason: imageCount > 0 ? `${imageCount} image(s) detected.` : "No images detected.", evidence: `${imageCount} <img> element(s) detected.`, recommendation: "Absence of images is normal for text-only pages but also common on stub pages." }));

  const result = aggregateMetrics(metrics);
  return {
    integrityScore: result.score,
    metrics: result.metrics,
    raw: { title, metaDesc, bodyTextLength, htmlSize, tagCount, hasNav, hasFooter, hasMain, h1Count, h2Count, canonical, visibleContentRatio, internalLinkCount, imageCount }
  };
}

/**
 * Validation Confidence (0-100): a narrower composite, differently
 * weighted from Page Integrity Score, focused specifically on how
 * trustworthy this content is for downstream scoring.
 */
export function calculateValidationConfidence(integrityRaw, blockSignalCount) {
  const metrics = [
    buildMetric({ name: "DOM Completeness", raw: integrityRaw.tagCount >= 40 ? 20 : integrityRaw.tagCount >= 15 ? 10 : 0, max: 20, weight: 20, reason: `${integrityRaw.tagCount} tag(s) detected.`, evidence: `Tag density: ${integrityRaw.tagCount}.`, recommendation: "Investigate incomplete rendering." }),
    buildMetric({ name: "Visible Text", raw: integrityRaw.bodyTextLength >= 500 ? 20 : integrityRaw.bodyTextLength >= 150 ? 10 : 0, max: 20, weight: 20, reason: `${integrityRaw.bodyTextLength} visible character(s).`, evidence: `Body text length: ${integrityRaw.bodyTextLength}.`, recommendation: "Investigate thin visible content." }),
    buildMetric({ name: "Main Content", raw: integrityRaw.hasMain ? 15 : 0, max: 15, weight: 15, reason: integrityRaw.hasMain ? "Main content region found." : "No main content region found.", evidence: `hasMain: ${integrityRaw.hasMain}.`, recommendation: "Verify primary content container rendered." }),
    buildMetric({ name: "Navigation", raw: integrityRaw.hasNav ? 10 : 0, max: 10, weight: 10, reason: integrityRaw.hasNav ? "Navigation found." : "No navigation found.", evidence: `hasNav: ${integrityRaw.hasNav}.`, recommendation: "Verify navigation rendered." }),
    buildMetric({ name: "Footer", raw: integrityRaw.hasFooter ? 10 : 0, max: 10, weight: 10, reason: integrityRaw.hasFooter ? "Footer found." : "No footer found.", evidence: `hasFooter: ${integrityRaw.hasFooter}.`, recommendation: "Verify footer rendered." }),
    buildMetric({ name: "Metadata", raw: (integrityRaw.title ? 7.5 : 0) + (integrityRaw.metaDesc ? 7.5 : 0), max: 15, weight: 15, reason: `Title present: ${Boolean(integrityRaw.title)}. Description present: ${Boolean(integrityRaw.metaDesc)}.`, evidence: `Title: "${integrityRaw.title || 'none'}".`, recommendation: "Verify metadata rendered." }),
    buildMetric({ name: "Challenge Indicators", raw: blockSignalCount === 0 ? 10 : 0, max: 10, weight: 10, reason: blockSignalCount === 0 ? "No challenge/block signatures detected." : `${blockSignalCount} challenge/block signature(s) detected.`, evidence: `Block signal count: ${blockSignalCount}.`, recommendation: "Resolve bot-mitigation or challenge screens." })
  ];
  return aggregateMetrics(metrics);
}

/**
 * Enterprise Page Validation Engine — the sole authority for whether
 * extracted HTML represents a real website page. HTTP status is never
 * used in isolation to make this decision.
 */
export function runPageValidationEngine(html, status, redirectCount = 0) {
  const $ = cheerio.load(safeText(html) || "<html><body></body></html>");
  const title = safeText($("title").text());

  const primaryBlockCheck = detectBlockedReason(html, status, redirectCount);
  const additionalSignature = detectAdditionalPageSignatures(html, title);

  const integrity = calculatePageIntegrityScore($, html);
  const blockSignalCount = (primaryBlockCheck.blocked ? 1 : 0) + (additionalSignature.matched ? 1 : 0);
  const confidence = calculateValidationConfidence(integrity.raw, blockSignalCount);

  let state, protectionType, evidence, retryRecommendation;

  if (primaryBlockCheck.blocked) {
    const isAuthOrChallenge = ["Cloudflare Turnstile", "CAPTCHA Block", "DDoS Mitigation Screen", "Bot Mitigation Interstitial", "Web Application Firewall", "Authentication Wall", "Cloudflare/CDN Forbidden", "Rate Limiter Block"].includes(primaryBlockCheck.system);
    state = isAuthOrChallenge ? "BLOCKED_PAGE" : "ERROR_PAGE";
    protectionType = primaryBlockCheck.system;
    evidence = primaryBlockCheck.reason;
    retryRecommendation = state === "BLOCKED_PAGE"
      ? "Access protection detected. Ask the site owner to permit the crawler; no challenge bypass is attempted."
      : "Retry with standard rendering after confirming the URL is correct.";
  } else if (additionalSignature.matched) {
    state = additionalSignature.category;
    protectionType = additionalSignature.system;
    evidence = additionalSignature.reason;
    retryRecommendation = state === "EMPTY_PAGE"
      ? "Retry with Playwright rendering; the standard GET likely returned before JavaScript populated the page."
      : "Verify the URL points to a live, published page rather than a placeholder or removed resource.";
  } else if (integrity.integrityScore >= 70) {
    state = "VALID_PAGE"; protectionType = null;
    evidence = "Document passed page-integrity checks with no block/challenge signatures detected.";
    retryRecommendation = null;
  } else if (integrity.integrityScore >= 40) {
    state = "PARTIAL_PAGE"; protectionType = null;
    evidence = `Document is missing some expected elements (integrity score ${integrity.integrityScore}/100) but shows no block signatures; treated as real, analyzable content.`;
    retryRecommendation = "Analysis will proceed; consider re-crawling with Playwright to confirm full page completeness.";
  } else {
    state = "ERROR_PAGE"; protectionType = "Unclassified Low-Integrity Page";
    evidence = `Document scored only ${integrity.integrityScore}/100 on integrity checks with no specific signature matched.`;
    retryRecommendation = "Verify the page is public and accessible to standard crawlers.";
  }

  const analyzable = state === "VALID_PAGE" || state === "PARTIAL_PAGE";

  return {
    state, analyzable,
    integrityScore: integrity.integrityScore,
    confidenceScore: confidence.score,
    protectionType, evidence, retryRecommendation,
    integrityMetrics: integrity.metrics,
    confidenceMetrics: confidence.metrics,
    blockCheck: primaryBlockCheck.blocked
      ? primaryBlockCheck
      : (additionalSignature.matched
        ? { blocked: true, system: additionalSignature.system, reason: additionalSignature.reason, signals: [additionalSignature.category.toLowerCase()] }
        : { blocked: false, system: null, reason: null, signals: [] })
  };
}
/**
 * Stage 4: DOM validation. Confirms the response is a structurally real
 * HTML document (complete <html>/<body> tags, sufficient tag density) —
 * not a truncated response, a JSON error blob, or a near-empty stub.
 */
export function validateDomStructure(html) {
  const raw = safeText(html);
  const lower = raw.toLowerCase();
  const hasHtmlTag = lower.includes("<html") && lower.includes("</html>");
  const hasBody = lower.includes("<body") && lower.includes("</body>");
  const tagMatches = raw.match(/<[a-z][a-z0-9]*(\s|>)/gi) || [];
  const tagCount = tagMatches.length;
  const valid = hasHtmlTag && hasBody && tagCount >= 10;

  return {
    valid,
    hasHtmlTag,
    hasBody,
    tagCount,
    reason: valid
      ? "Document contains a well-formed HTML structure with a body and sufficient tag density."
      : !hasHtmlTag
        ? "Response is missing complete <html>...</html> structure."
        : !hasBody
          ? "Response is missing a <body>...</body> element."
          : `Document contains only ${tagCount} HTML tag(s), too sparse to be real page markup.`
  };
}

/**
 * Stage 5: Content validation. Confirms the captured HTML is genuine
 * website content and not an error/interstitial/challenge page, by
 * checking for known block signatures AND a minimum real visible-text
 * threshold. This is the explicit "is this a real page, not an error page"
 * gate that must pass before any scoring is allowed to run.
 */
export function validateContentAuthenticity(html, status, blockCheck) {
  const raw = safeText(html);
  const visibleText = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const visibleTextLength = visibleText.length;

  if (blockCheck?.blocked) {
    return { valid: false, visibleTextLength, reason: blockCheck.reason || "Content matched a known block/challenge signature." };
  }
  if (visibleTextLength < 150) {
    return { valid: false, visibleTextLength, reason: `Visible text content is only ${visibleTextLength} characters — too thin to represent a real page.` };
  }
  return { valid: true, visibleTextLength, reason: "Visible content passed authenticity checks (no block signatures, sufficient text density)." };
}
// =========================================================================
// ========== SECTION 3: ROBOTS.TXT & SITEMAP DETECTION ====================
// =========================================================================

/**
 * Fetches and parses robots.txt for the target origin, extracting disallow
 * rules and any declared sitemap locations.
 */
export async function fetchRobotsTxt(baseUrl) {
  try {
    const origin = new URL(baseUrl).origin;
    const robotsUrl = `${origin}/robots.txt`;
    const response = await safeHttp.get(robotsUrl, {
      timeout: 8000,
      validateStatus: () => true,
      headers: { "User-Agent": USER_AGENTS[0] },
      maxContentLength: 2 * 1024 * 1024
    });

    if (response.status >= 400) {
      return { found: false, available: [404,410].includes(response.status), status: response.status, disallowedPaths: [], rules: [], sitemaps: [], raw: "" };
    }

    const raw = typeof response.data === "string" ? response.data : "";
    const parsed = parseRobots(raw);
    return { found: true, available: true, status: response.status, ...parsed, raw };

  } catch (err) {
    logger.debug("ROBOTS", "robots_txt_fetch_failed", { baseUrl, error: err.message });
    return { found: false, available: false, status: null, disallowedPaths: [], rules: [], sitemaps: [], raw: "" };
  }
}

/**
 * Detects presence of a sitemap.xml either via robots.txt declaration or the
 * conventional root path fallback.
 */
export async function detectSitemap(baseUrl, robotsData) {
  const origin = new URL(baseUrl).origin;
  const candidates = [...safeArray(robotsData?.sitemaps).slice(0, 1), `${origin}/sitemap.xml`];
  let available = true;
  for (const candidate of [...new Set(candidates)]) {
    try {
      const response = await safeHttp.get(candidate, { timeout: 8000, maxContentLength: 5 * 1024 * 1024 });
      if ([401,403,429].includes(response.status) || response.status >= 500) { available = false; continue; }
      if (response.status >= 200 && response.status < 300 && typeof response.data === "string" &&
          !/<!doctype/i.test(response.data) && /<(urlset|sitemapindex)(?:\s|>)/i.test(response.data)) {
        return { found: true, available: true, source: candidate === `${origin}/sitemap.xml` ? "conventional-path" : "robots.txt", urls: [candidate] };
      }
    } catch { available = false; }
  }
  return { found: false, available, source: null, urls: [] };
}

/**
 * Fetches one sitemap XML document and extracts every <loc> URL. Follows a
 * single level of sitemap-index nesting (a <sitemapindex> pointing to child
 * sitemaps) — deliberately bounded to one level to keep discovery fast and
 * predictable rather than recursively crawling an unbounded sitemap tree.
 */
export async function fetchSitemapUrls(sitemapUrl, maxUrls = 50) {
  try {
    const response = await safeHttp.get(sitemapUrl, {
      timeout: 8000,
      validateStatus: () => true,
      headers: { "User-Agent": USER_AGENTS[0] },
      maxContentLength: 5 * 1024 * 1024
    });
    if (response.status >= 400 || typeof response.data !== "string") return [];

    const xml = response.data;
    const locMatches = xml.match(/<loc>([^<]+)<\/loc>/gi) || [];
    const locs = locMatches.map(m => m.replace(/<\/?loc>/gi, "").trim()).filter(Boolean);

    const isSitemapIndex = /<sitemapindex/i.test(xml);
    if (isSitemapIndex && locs.length > 0) {
      // One level of child-sitemap expansion only.
      const childSitemapUrl = locs[0];
      const childResponse = await safeHttp.get(childSitemapUrl, {
        timeout: 8000,
        validateStatus: () => true,
        headers: { "User-Agent": USER_AGENTS[0] },
        maxContentLength: 5 * 1024 * 1024
      });
      if (childResponse.status < 400 && typeof childResponse.data === "string") {
        const childLocs = (childResponse.data.match(/<loc>([^<]+)<\/loc>/gi) || [])
          .map(m => m.replace(/<\/?loc>/gi, "").trim())
          .filter(Boolean);
        return childLocs.slice(0, maxUrls);
      }
      return [];
    }

    return locs.slice(0, maxUrls);
  } catch (err) {
    logger.debug("SITEMAP", "sitemap_urls_fetch_failed", { sitemapUrl, error: err.message });
    return [];
  }
}

/**
 * Discovers up to maxPages URLs to crawl for a site-wide audit. Prefers the
 * sitemap (authoritative, explicitly published by the site owner); falls
 * back to internal links extracted from the homepage's own link analysis
 * when no usable sitemap is found. Always includes the root URL itself as
 * the first page.
 */
export async function discoverSitePages(rootUrl, maxPages, homepageLinkMap) {
  const seen = new Set([normalizeUrl(rootUrl)]);
  const discovered = [rootUrl];
  let method = "root-only";

  try {
    const robotsData = await fetchRobotsTxt(rootUrl);
    const sitemapData = await detectSitemap(rootUrl, robotsData);
    if (sitemapData.found && sitemapData.urls.length > 0) {
      const sitemapUrls = await fetchSitemapUrls(sitemapData.urls[0], maxPages * 2);
      for (const u of sitemapUrls) {
        if (discovered.length >= maxPages) break;
        const candidate = enforceSecureUrl(u);
        if (!candidate || new URL(candidate).origin !== new URL(rootUrl).origin) continue;
        const norm = normalizeUrl(candidate);
        if (!seen.has(norm)) {
          seen.add(norm);
          discovered.push(u);
        }
      }
      if (discovered.length > 1) method = "sitemap";
    }
  } catch (err) {
    logger.warn("SITE_CRAWL", "sitemap_discovery_failed", { rootUrl, error: err.message });
  }

  // Supplement with internal links from the homepage's own crawl if the
  // sitemap didn't yield enough pages (or wasn't found at all).
  if (discovered.length < maxPages && homepageLinkMap) {
    let origin = "https://";
    try { origin = new URL(rootUrl).protocol + "//"; } catch {}

    for (const normalizedPath of Object.keys(homepageLinkMap)) {
      if (discovered.length >= maxPages) break;
      const fullUrl = normalizedPath.startsWith("http") ? normalizedPath : origin + normalizedPath;
      if (!enforceSecureUrl(fullUrl) || new URL(fullUrl).origin !== new URL(rootUrl).origin) continue;
      const norm = normalizeUrl(fullUrl);
      if (!seen.has(norm)) {
        seen.add(norm);
        discovered.push(fullUrl);
      }
    }
    if (discovered.length > 1 && method === "root-only") method = "internal-links";
  }

  return { urls: discovered.slice(0, maxPages), method };
}

// =========================================================================
// ========== SECTION 4: HIGH-PERFORMANCE BRIDGED CRAWLER ==================
// =========================================================================

let globalBrowser = null;
let browserLaunchPromise = null;
let browserLastUsedAt = Date.now();
const BROWSER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export async function getBrowserInstance() {
  browserLastUsedAt = Date.now();

  if (globalBrowser) {
    try {
      if (globalBrowser.isConnected()) return globalBrowser;
    } catch {
      globalBrowser = null;
    }
  }

  if (browserLaunchPromise) return browserLaunchPromise;
  browserLaunchPromise = (async () => {
  try {
    const { chromium } = await import("playwright");
    globalBrowser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-accelerated-2d-canvas",
        "--disable-gpu",
        "--blink-settings=imagesEnabled=false"
      ]
    });
    return globalBrowser;
  } catch (err) {
    logger.error("CRAWL", "playwright_launch_failed", { error: err.message });
    return null;
  }
  })();
  try { return await browserLaunchPromise; } finally { browserLaunchPromise = null; }
}

/**
 * Closes the shared headless browser instance. Safe to call even if no
 * browser is currently open.
 */
export async function closeBrowserInstance() {
  if (!globalBrowser) return;
  try {
    await globalBrowser.close();
  } catch (err) {
    logger.warn("CRAWL", "browser_close_failed", { error: err.message });
  } finally {
    globalBrowser = null;
  }
}

// Periodically release the headless browser process when idle, to keep
// memory usage flat between bursts of crawl traffic.
setInterval(() => {
  if (globalBrowser && Date.now() - browserLastUsedAt > BROWSER_IDLE_TIMEOUT_MS) {
    closeBrowserInstance().catch(() => {});
  }
}, 60 * 1000).unref();

export async function fetchAxios(url) {
  const response = await safeHttp.get(url, { timeout: 12000, maxRedirects: 6, decompress: true });

  return {
    html: typeof response.data === "string" ? response.data : JSON.stringify(response.data),
    status: response.status,
    headers: response.headers || {},
    finalUrl: response.safeFinalUrl || url,
    redirectChain: response.safeRedirectChain || [],
    redirectCount: response.safeRedirectChain?.length || 0,
    httpVersion: response.request?.res?.httpVersion || null
  };
}
let renderingContexts = 0;
export async function fetchPlaywright(url) {
  if (renderingContexts >= 2) return null;
  renderingContexts++;
  try { return await fetchPlaywrightInternal(url); }
  finally { renderingContexts--; }
}
async function fetchPlaywrightInternal(url) {
  if (process.env.CRAWLER_EGRESS_ISOLATED !== "true") return null;
  await resolvePublicUrl(url);
  const browser = await getBrowserInstance();
  if (!browser) return null;

  const context = await browser.newContext({
    userAgent: USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    acceptDownloads: false
  });

  let requestCount = 0;
  await context.route("**/*", async route => {
    try {
      if (++requestCount > 80 || ["image", "font", "media"].includes(route.request().resourceType())) return await route.abort();
      await resolvePublicUrl(route.request().url());
      return await route.continue();
    } catch { return route.abort().catch(() => {}); }
  });
  await context.routeWebSocket("**/*", socket => socket.close());
  const contextDeadline = setTimeout(() => context.close().catch(() => {}), 25000);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);

  try {
    const response = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 20000
    });

    try {
      await page.waitForLoadState("networkidle", { timeout: 3000 });
    } catch {}

    // Trigger lazy-loaded / infinite-scroll content by scrolling to bottom.
    let infiniteScrollDetected = false;
    try {
      const initialHeight = await page.evaluate(() => document.body.scrollHeight);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
      const newHeight = await page.evaluate(() => document.body.scrollHeight);
      if (newHeight > initialHeight + 200) infiniteScrollDetected = true;
    } catch {}

    const content = await page.content();
    if (Buffer.byteLength(content) > 5 * 1024 * 1024) throw new Error("Rendered page exceeds size limit");
    const status = response ? response.status() : 200;
    const finalUrl = page.url() || url;

    return { html: content, status, finalUrl, infiniteScrollDetected };
  } finally {
    clearTimeout(contextDeadline);
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    browserLastUsedAt = Date.now();
  }
}

export async function withRetry(fn, retries = 2, delay = 1000) {
  let lastError = null;
  let attempts = 0;
  for (let i = 0; i <= retries; i++) {
    attempts++;
    try {
      const result = await fn();
      return { result, attempts };
    } catch (err) {
      lastError = err;
      if (i === retries) throw Object.assign(lastError, { attempts });
      const jitter = Math.floor(Math.random() * 250);
      await new Promise(resolve => setTimeout(resolve, delay + jitter));
      delay *= 2;
    }
  }
  throw Object.assign(lastError || new Error("Unknown retry failure"), { attempts });
}
export async function sampleBrokenLinks(baseUrl, linkMap, sampleSize = 8) {
  const paths = Object.keys(safeObject(linkMap)).slice(0, sampleSize);
  if (paths.length === 0) {
    return { checked: 0, broken: 0, brokenUrls: [], sampleRate: 0 };
  }

  let origin;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return { checked: 0, broken: 0, brokenUrls: [], sampleRate: 0 };
  }

  const checks = paths.map(async (p) => {
    const target = p.startsWith("http") ? p : new URL(p, baseUrl).href;
    try {
      const res = await safeHttp.head(target, {
        timeout: 5000,
        maxRedirects: 4,
        validateStatus: () => true,
      });
      return { url: target, ok: res.status < 400, status: res.status };
    } catch (err) {
      return { url: target, ok: false, status: 0 };
    }
  });

  const results = await Promise.allSettled(checks);
  const resolved = results.map(r => r.status === "fulfilled" ? r.value : { ok: false, status: 0, url: "unknown" });
  const broken = resolved.filter(r => [404,410].includes(r.status));

  return {
    attempted: resolved.length,
    unknown: resolved.filter(r => r.status === 0 || [401,403,405,429].includes(r.status) || r.status >= 500).length,
    checked: resolved.filter(r => r.status >= 200 && r.status < 400 || [404,410].includes(r.status)).length,
    broken: broken.length,
    observations: resolved.map(r => ({url:r.url,status:r.status})),
    brokenUrls: broken.map(b => ({ url: b.url, status: b.status })),
    sampleRate: paths.length > 0 ? Math.round((resolved.length / Object.keys(linkMap).length) * 100) : 0
  };
}

/**
 * Companion to sampleBrokenLinks, for EXTERNAL links — a genuine gap in the
 * prior implementation, which only ever sampled internal links. Extracts
 * external <a href> targets directly from the page and HEAD-checks a
 * bounded sample, using the identical timeout/validation approach.
 */
export async function sampleBrokenExternalLinks($, baseUrl, sampleSize = 8) {
  let baseHostname = "";
  try { baseHostname = new URL(baseUrl).hostname.replace("www.", ""); } catch { return { checked: 0, broken: 0, brokenUrls: [], sampleRate: 0 }; }

  const externalUrls = new Set();
  $("a[href^='http']").each((_, el) => {
    const href = safeText($(el).attr("href"));
    if (!href) return;
    try {
      const hostname = new URL(href).hostname.replace("www.", "");
      if (hostname && hostname !== baseHostname) externalUrls.add(href);
    } catch {}
  });

  const targets = [...externalUrls].slice(0, sampleSize);
  if (targets.length === 0) {
    return { checked: 0, broken: 0, brokenUrls: [], sampleRate: 0, totalExternalLinks: 0 };
  }

  const checks = targets.map(async (target) => {
    try {
      const res = await safeHttp.head(target, {
        timeout: 5000,
        maxRedirects: 4,
        validateStatus: () => true,
      });
      return { url: target, ok: res.status < 400, status: res.status };
    } catch (err) {
      return { url: target, ok: false, status: 0 };
    }
  });

  const results = await Promise.allSettled(checks);
  const resolved = results.map(r => r.status === "fulfilled" ? r.value : { ok: false, status: 0, url: "unknown" });
  const broken = resolved.filter(r => [404,410].includes(r.status));

  return {
    attempted: resolved.length,
    unknown: resolved.filter(r => r.status === 0 || [401,403,405,429].includes(r.status) || r.status >= 500).length,
    checked: resolved.filter(r => r.status >= 200 && r.status < 400 || [404,410].includes(r.status)).length,
    broken: broken.length,
    observations: resolved.map(r => ({url:r.url,status:r.status})),
    brokenUrls: broken.map(b => ({ url: b.url, status: b.status })),
    sampleRate: externalUrls.size > 0 ? Math.round((resolved.length / externalUrls.size) * 100) : 0,
    totalExternalLinks: externalUrls.size
  };
}
/**
 * Samples a small set of asset URLs (CSS/JS/images) referenced in the page
 * to detect broken assets, using the same bounded HEAD-request approach as
 * sampleBrokenLinks — never crawls the whole site, just spot-checks.
 */
export async function sampleBrokenAssets($, baseUrl, sampleSize = 6) {
  const assetUrls = new Set();
  $('link[rel="stylesheet"][href], script[src], img[src]').each((_, el) => {
    const src = safeText($(el).attr("href") || $(el).attr("src"));
    if (src) assetUrls.add(src);
  });

  const sampled = Array.from(assetUrls).slice(0, sampleSize);
  if (sampled.length === 0) return { checked: 0, broken: 0, brokenAssets: [] };

  let origin;
  try { origin = new URL(baseUrl).origin; } catch { return { checked: 0, broken: 0, brokenAssets: [] }; }

  const checks = sampled.map(async (src) => {
    let target;
    try { target = new URL(src, baseUrl).href; } catch { return { url: src, ok: false, status: 0 }; }
    try {
      const res = await safeHttp.head(target, {
        timeout: 5000, maxRedirects: 4, validateStatus: () => true,
      });
      return { url: target, ok: res.status < 400, status: res.status };
    } catch {
      return { url: target, ok: false, status: 0 };
    }
  });

  const results = (await Promise.allSettled(checks)).map(r => r.status === "fulfilled" ? r.value : { ok: false, status: 0, url: "unknown" });
  const broken = results.filter(r => [404,410].includes(r.status));

  return { observations: results.map(r => ({url:r.url,status:r.status})), attempted: results.length, unknown: results.filter(r => !r.ok && ![404,410].includes(r.status)).length, checked: results.filter(r => r.ok || [404,410].includes(r.status)).length, broken: broken.length, brokenAssets: broken.map(b => ({ url: b.url, status: b.status })) };
}

/**
 * Detects HTTP resources referenced from an HTTPS page (mixed content),
 * which browsers actively block or flag and search engines penalize.
 */
export function detectMixedContent($, resolvedUrl) {
  if (!safeText(resolvedUrl).startsWith("https://")) {
    return { applicable: false, mixedContentCount: 0, examples: [] };
  }

  const insecureRefs = [];
  $('img[src^="http://"], script[src^="http://"], link[href^="http://"], iframe[src^="http://"]').each((_, el) => {
    const src = safeText($(el).attr("src") || $(el).attr("href"));
    if (src) insecureRefs.push(src);
  });

  return {
    applicable: true,
    mixedContentCount: insecureRefs.length,
    examples: insecureRefs.slice(0, 5)
  };
}

/**
 * Evaluates the presence of modern security response headers. Feeds the
 * "Security Headers" metric in scanDynamicTrustSignals (Phase 2).
 */
export function analyzeSecurityHeaders(headers) {
  const h = safeObject(headers);
  const checks = {
    "Strict-Transport-Security": Boolean(h["strict-transport-security"]),
    "Content-Security-Policy": Boolean(h["content-security-policy"]),
    "X-Frame-Options": Boolean(h["x-frame-options"]),
    "X-Content-Type-Options": Boolean(h["x-content-type-options"]),
    "Referrer-Policy": Boolean(h["referrer-policy"])
  };
  const present = Object.entries(checks).filter(([, v]) => v).map(([k]) => k);
  return {
    present,
    missing: Object.keys(checks).filter(k => !checks[k]),
    score: present.length * 2 // out of 10, matches the weight/max used in Trust scoring
  };
}

/**
 * Composite Technical SEO score: canonical, robots, sitemap, HTTPS,
 * redirects, compression, HTTP version, mixed content, and broken assets —
 * each backed by real evidence captured during the crawl.
 */
export function calculateTechnicalSeoScore({ pageData, headers, robotsData, sitemapData, redirectCount, httpVersion, mixedContent, brokenAssetData }) {
  const metrics = [];

  const canonical = safeText(pageData?.canonical);
  metrics.push(buildMetric({
    name: "Canonical Tag", raw: canonical ? 15 : 0, max: 15, weight: 15,
    reason: canonical ? "Canonical URL configured." : "No canonical tag found.",
    evidence: canonical ? `Canonical resolves to: ${canonical}` : "No <link rel=\"canonical\"> found.",
    recommendation: "Add a self-referencing canonical tag."
  }));

  const robotsMeta = safeText(pageData?.robots).toLowerCase();
  const blockedByMeta = robotsMeta.includes("noindex");
  metrics.push(buildMetric({
    name: "Robots Directive", raw: blockedByMeta ? 0 : 10, max: 10, weight: 10,
    reason: blockedByMeta ? "Page blocks indexing via meta robots." : "No indexing block detected.",
    evidence: robotsMeta ? `content="${robotsMeta}"` : "No robots meta tag (defaults to indexable).",
    recommendation: "Remove noindex if this page should be indexed."
  }));

  metrics.push(buildMetric({
    name: "Sitemap Availability", available: sitemapData?.available === true, raw: sitemapData?.found ? 10 : 0, max: 10, weight: 10,
    reason: sitemapData?.found ? `Sitemap found via ${sitemapData.source}.` : "No sitemap.xml found.",
    evidence: sitemapData?.found ? safeArray(sitemapData.urls).join(", ") : "Checked robots.txt and /sitemap.xml.",
    recommendation: "Publish and reference an XML sitemap."
  }));

  metrics.push(buildMetric({
    name: "Robots.txt Availability", available: robotsData?.available === true, raw: robotsData?.found ? 8 : 0, max: 8, weight: 8,
    reason: robotsData?.found ? "robots.txt is published." : "No robots.txt found.",
    evidence: robotsData?.found ? `${safeArray(robotsData.disallowedPaths).length} disallow rule(s) declared.` : "GET /robots.txt did not resolve.",
    recommendation: "Publish a robots.txt at the domain root."
  }));

  const isHttps = safeText(pageData?.resolvedUrl).startsWith("https://");
  metrics.push(buildMetric({
    name: "HTTPS", raw: isHttps ? 15 : 0, max: 15, weight: 15,
    reason: isHttps ? "Secure HTTPS connection." : "Insecure HTTP connection.",
    evidence: `Scheme: ${safeText(pageData?.resolvedUrl).split("://")[0] || "unknown"}.`,
    recommendation: "Migrate to HTTPS with a valid TLS certificate."
  }));

  metrics.push(buildMetric({
    name: "Redirect Chain", raw: redirectCount === 0 ? 10 : redirectCount <= 2 ? 6 : 0, max: 10, weight: 10,
    reason: redirectCount === 0 ? "Direct 200 response, no redirects." : redirectCount <= 2 ? "Minimal redirect chain." : "Excessive redirect chain.",
    evidence: `${redirectCount} redirect hop(s) followed.`,
    recommendation: "Minimize redirect chains to a single hop or none."
  }));

  const contentEncoding = safeText(headers?.["content-encoding"]).toLowerCase();
  const isCompressed = ["gzip", "br", "deflate"].includes(contentEncoding);
  metrics.push(buildMetric({
    name: "Compression", available: Boolean(headers?.["content-encoding"]), raw: isCompressed ? 10 : 0, max: 10, weight: 10,
    reason: isCompressed ? `Response compressed via ${contentEncoding}.` : "No compression detected on the response.",
    evidence: `Content-Encoding header: ${contentEncoding || "none"}.`,
    recommendation: "Enable gzip or Brotli compression on the web server."
  }));

  const httpVersionNum = parseFloat(httpVersion) || 1.1;
  metrics.push(buildMetric({
    name: "Modern Protocol (HTTP/2+)", available: false, raw: httpVersionNum >= 2 ? 8 : 0, max: 8, weight: 8,
    reason: httpVersionNum >= 2 ? `Served over HTTP/${httpVersion}.` : `Served over HTTP/${httpVersion || "1.1"}, not HTTP/2 or HTTP/3.`,
    evidence: "The HTTP client does not test HTTP/2 or HTTP/3 capability. No protocol capability judgement was made.",
    recommendation: "Enable HTTP/2 or HTTP/3 on the server/CDN for reduced latency and multiplexing."
  }));

  metrics.push(buildMetric({
    name: "Mixed Content", available: mixedContent?.applicable === true, raw: mixedContent?.mixedContentCount === 0 ? 8 : 0, max: 8, weight: 8,
    reason: !mixedContent?.applicable ? "Page is not served over HTTPS; mixed-content check not applicable." : mixedContent.mixedContentCount === 0 ? "No insecure HTTP resources referenced from this HTTPS page." : `${mixedContent.mixedContentCount} insecure HTTP resource(s) referenced from an HTTPS page.`,
    evidence: mixedContent?.examples?.length > 0 ? `Examples: ${mixedContent.examples.join(", ")}` : "No mixed-content resources detected.",
    recommendation: "Update all asset references (img/script/link/iframe) to use HTTPS URLs."
  }));

  metrics.push(buildMetric({
    name: "Broken Assets", available: brokenAssetData?.checked > 0 && !brokenAssetData?.unknown, raw: clamp(6 - safeNumber(brokenAssetData?.broken), 0, 6), max: 6, weight: 6,
    reason: brokenAssetData?.checked === 0 ? "No assets available to sample." : brokenAssetData.broken === 0 ? "All sampled CSS/JS/image assets resolved successfully." : `${brokenAssetData.broken} of ${brokenAssetData.checked} sampled assets returned an error.`,
    evidence: brokenAssetData?.brokenAssets?.length > 0 ? brokenAssetData.brokenAssets.map(a => `${a.url} (${a.status || "no response"})`).join(", ") : `Sampled ${brokenAssetData?.checked || 0} asset(s).`,
    recommendation: "Fix or remove broken CSS, JS, or image references."
  }));

  return aggregateMetrics(metrics);
}

// =========================================================================
// ========== SECTION 6.4: ENTERPRISE TECHNICAL SEO MONITOR ================
// =========================================================================
// PHASE 16C.1. Produces a structured, per-issue technical SEO report on top
// of data already gathered by the existing crawler and scoring pipeline —
// broken-link sampling, redirect chain, canonical extraction, robots/
// sitemap detection, and mixed-content detection are all reused as-is.
// The two genuine gaps this closes are external-link checking (previously
// internal-only) and true redirect-loop / duplicate-canonical detection
// (previously only counted, never structurally analyzed).

function buildTechnicalIssue({ issueName, severity, affectedUrl, technicalExplanation, seoImpact, recommendedFix, priority }) {
  return { issueName, severity, affectedUrl, technicalExplanation, seoImpact, recommendedFix, priority };
}

/** Detects a genuine redirect loop: any URL appearing more than once in the actual redirect chain. */
function detectRedirectLoop(redirectChain) {
  const seen = new Set();
  for (const hop of safeArray(redirectChain)) {
    const target = safeText(hop?.location || hop?.from);
    if (!target) continue;
    const norm = normalizeUrl(target);
    if (seen.has(norm)) return { looped: true, repeatedUrl: target };
    seen.add(norm);
  }
  return { looped: false, repeatedUrl: null };
}

/**
 * Builds the full Enterprise Technical SEO Monitor report: one structured
 * issue entry per detected problem (Issue Name / Severity / Affected URL /
 * Technical Explanation / SEO Impact / Recommended Fix / Priority), plus
 * aggregate counts and a reused Technical SEO Score. Every issue is backed
 * by real, already-gathered evidence — nothing here is estimated.
 */
export function generateTechnicalSeoMonitorReport(ctx) {
  const {
    pageData, resolvedUrl, robotsData, sitemapData, redirectCount, redirectChain,
    mixedContent, brokenAssetData, brokenLinkData, brokenExternalLinkData,
    httpStatus, technicalSeoAudit
  } = ctx;

  const issues = [];

  // 1. Broken Internal Links
  if (safeNumber(brokenLinkData?.broken) > 0) {
    issues.push(buildTechnicalIssue({
      issueName: "Broken Internal Links",
      severity: "Critical",
      affectedUrl: resolvedUrl,
      technicalExplanation: `${brokenLinkData.broken} of ${brokenLinkData.checked} sampled internal link(s) returned an error response: ${safeArray(brokenLinkData.brokenUrls).map(b => `${b.url} (${b.status || "no response"})`).join(", ")}.`,
      seoImpact: "Broken internal links waste crawl budget, break internal link equity flow, and directly harm user experience and bounce rate.",
      recommendedFix: "Fix or remove each broken internal link; redirect to the correct destination if the target page moved.",
      priority: "Critical"
    }));
  }

  // 2. Broken External Links
  if (safeNumber(brokenExternalLinkData?.broken) > 0) {
    issues.push(buildTechnicalIssue({
      issueName: "Broken External Links",
      severity: "Warning",
      affectedUrl: resolvedUrl,
      technicalExplanation: `${brokenExternalLinkData.broken} of ${brokenExternalLinkData.checked} sampled external link(s) returned an error response: ${safeArray(brokenExternalLinkData.brokenUrls).map(b => `${b.url} (${b.status || "no response"})`).join(", ")}.`,
      seoImpact: "Broken outbound links reduce perceived content quality and trustworthiness for both users and search engines.",
      recommendedFix: "Update or remove broken external links; verify the destination still exists before linking.",
      priority: "Medium"
    }));
  }

  // 3. Redirect Chains
  if (safeNumber(redirectCount) > 0) {
    const severity = redirectCount > 3 ? "Warning" : "Info";
    issues.push(buildTechnicalIssue({
      issueName: "Redirect Chain Detected",
      severity,
      affectedUrl: resolvedUrl,
      technicalExplanation: `${redirectCount} redirect hop(s) were followed before reaching final content.`,
      seoImpact: "Each redirect hop adds latency, dilutes link equity, and can cause crawlers to abandon the chain before reaching the final page.",
      recommendedFix: "Update internal/external links to point directly at the final destination URL, collapsing the chain to zero or one hop.",
      priority: redirectCount > 3 ? "High" : "Low"
    }));
  }

  // 4. Redirect Loops
  const loopCheck = detectRedirectLoop(redirectChain);
  if (loopCheck.looped) {
    issues.push(buildTechnicalIssue({
      issueName: "Redirect Loop Detected",
      severity: "Critical",
      affectedUrl: loopCheck.repeatedUrl,
      technicalExplanation: `The redirect chain revisits a URL it already passed through (${loopCheck.repeatedUrl}), forming a loop.`,
      seoImpact: "Redirect loops make a page completely inaccessible to both users and search engine crawlers, resulting in total loss of that page's ranking ability.",
      recommendedFix: "Trace and break the redirect loop at the server/CMS configuration level immediately.",
      priority: "Critical"
    }));
  }

  // 5. HTTP Status Analysis
  if (safeNumber(httpStatus) >= 400 || safeNumber(httpStatus) === 0) {
    issues.push(buildTechnicalIssue({
      issueName: "Non-Success HTTP Status",
      severity: "Critical",
      affectedUrl: resolvedUrl,
      technicalExplanation: `Final response status was ${httpStatus || "unknown"}.`,
      seoImpact: "Search engines cannot index a page that doesn't return a successful (2xx) status code.",
      recommendedFix: "Investigate server logs to determine why this page isn't returning a 200 status.",
      priority: "Critical"
    }));
  }

  // 6. HTTPS Validation
  const isHttps = safeText(resolvedUrl).startsWith("https://");
  if (!isHttps) {
    issues.push(buildTechnicalIssue({
      issueName: "Missing HTTPS",
      severity: "Critical",
      affectedUrl: resolvedUrl,
      technicalExplanation: "Page is served over unencrypted HTTP rather than HTTPS.",
      seoImpact: "HTTPS is a confirmed Google ranking signal; browsers also actively flag HTTP pages as \"Not Secure,\" harming trust and conversion.",
      recommendedFix: "Install a valid TLS certificate and migrate the site to HTTPS, with permanent redirects from HTTP.",
      priority: "Critical"
    }));
  }

  // 7. Mixed Content Detection
  if (mixedContent?.applicable && safeNumber(mixedContent.mixedContentCount) > 0) {
    issues.push(buildTechnicalIssue({
      issueName: "Mixed Content",
      severity: "Warning",
      affectedUrl: resolvedUrl,
      technicalExplanation: `${mixedContent.mixedContentCount} insecure HTTP resource(s) referenced from this HTTPS page: ${safeArray(mixedContent.examples).join(", ")}.`,
      seoImpact: "Mixed content can cause browsers to block resources or show security warnings, degrading both UX and trust signals.",
      recommendedFix: "Update all asset references (img/script/link/iframe) to use HTTPS URLs.",
      priority: "Medium"
    }));
  }

  // 8 & 9. Canonical Validation / Missing Canonical
  if (!pageData?.canonical) {
    issues.push(buildTechnicalIssue({
      issueName: "Missing Canonical Tag",
      severity: "Warning",
      affectedUrl: resolvedUrl,
      technicalExplanation: "No <link rel=\"canonical\"> element was found on this page.",
      seoImpact: "Without a canonical tag, search engines must guess the preferred URL version, risking duplicate-content dilution across parameterized or duplicate URLs.",
      recommendedFix: "Add a self-referencing canonical tag pointing to this page's preferred URL.",
      priority: "Medium"
    }));
  }

  // 10. Duplicate Canonical Detection
  if (safeNumber(pageData?.canonicalTagCount) > 1) {
    issues.push(buildTechnicalIssue({
      issueName: "Duplicate Canonical Tags",
      severity: "Critical",
      affectedUrl: resolvedUrl,
      technicalExplanation: `${pageData.canonicalTagCount} <link rel="canonical"> tags were found on this page (values: ${safeArray(pageData.allCanonicalValues).join(", ")}).`,
      seoImpact: "Multiple canonical tags create ambiguity that search engines may resolve unpredictably, potentially ignoring canonicalization entirely.",
      recommendedFix: "Remove all but one canonical tag, keeping only the single correct self-referencing (or cross-domain, if intentional) canonical URL.",
      priority: "Critical"
    }));
  }

  // 11. Robots.txt Validation
  if (!robotsData?.found && robotsData?.available === true) {
    issues.push(buildTechnicalIssue({
      issueName: "Missing robots.txt",
      severity: "Info",
      affectedUrl: resolvedUrl,
      technicalExplanation: "No robots.txt file was found at the site root.",
      seoImpact: "Without robots.txt, there's no explicit crawl-permission declaration or sitemap pointer for search engine crawlers.",
      recommendedFix: "Publish a robots.txt file at the domain root declaring crawl rules and the sitemap location.",
      priority: "Low"
    }));
  }

  // 12. Sitemap.xml Validation
  if (!sitemapData?.found && sitemapData?.available === true) {
    issues.push(buildTechnicalIssue({
      issueName: "Missing XML Sitemap",
      severity: "Warning",
      affectedUrl: resolvedUrl,
      technicalExplanation: "No sitemap.xml was found via robots.txt declaration or the conventional /sitemap.xml path.",
      seoImpact: "Sitemaps help search engines discover and prioritize pages efficiently, especially on larger sites.",
      recommendedFix: "Generate an XML sitemap and reference it in robots.txt.",
      priority: "Medium"
    }));
  }

  const criticalCount = issues.filter(i => i.severity === "Critical").length;
  const warningCount = issues.filter(i => i.severity === "Warning").length;
  const infoCount = issues.filter(i => i.severity === "Info").length;
  const sampledLinks = sample => sample?.broken > 0 ? false : sample?.checked > 0 && !sample?.unknown ? true : null;
  const checks = [
    { code: "internalLinks", passed: sampledLinks(brokenLinkData) },
    { code: "externalLinks", passed: sampledLinks(brokenExternalLinkData) },
    { code: "redirectChain", passed: Number.isFinite(redirectCount) ? redirectCount === 0 : null },
    { code: "redirectLoop", passed: Array.isArray(redirectChain) ? !loopCheck.looped : null },
    { code: "httpStatus", passed: httpStatus > 0 ? httpStatus >= 200 && httpStatus < 300 : null },
    { code: "https", passed: isHttps },
    { code: "mixedContent", passed: mixedContent?.applicable ? mixedContent.mixedContentCount === 0 : null },
    { code: "canonical", passed: Boolean(pageData?.canonical) },
    { code: "duplicateCanonical", passed: Number.isFinite(pageData?.canonicalTagCount) ? pageData.canonicalTagCount <= 1 : null },
    { code: "robots", passed: robotsData?.available === true ? Boolean(robotsData.found) : null },
    { code: "sitemap", passed: sitemapData?.available === true ? Boolean(sitemapData.found) : null }
  ];
  checks.push({code:"brokenAssets",passed:sampledLinks(brokenAssetData)});
  for (const check of checks) {
    check.method="technical-checks-v2";
    check.available=check.passed!==null;
    check.complete=true;
    check.elements={page:check.passed};
    const sample=check.code==="internalLinks"?brokenLinkData:check.code==="externalLinks"?brokenExternalLinkData:check.code==="brokenAssets"?brokenAssetData:null;
    if (["internalLinks","externalLinks","brokenAssets"].includes(check.code)) {
      check.available=Array.isArray(sample?.observations)&&sample.observations.some(r=>r.status>=200&&r.status<400||[404,410].includes(r.status));
      check.complete=sample?.sampleRate===100&&!sample?.unknown;
      check.elements=Object.fromEntries((sample?.observations||[]).map(r=>[r.url,[404,410].includes(r.status)?false:r.status>=200&&r.status<400?true:null]));
    }
    if (check.code==="mixedContent") {
      check.elements=Object.fromEntries((mixedContent?.examples||[]).map(url=>[url,false]));
      check.complete=mixedContent?.applicable===true&&mixedContent.mixedContentCount===(mixedContent.examples||[]).length;
    }
    check.evidence=check.code+": "+(check.passed===null?"unavailable":check.passed?"passed":"issue observed");
  }
  const passedChecks = checks.filter(check => check.passed === true).length;

  // Estimated SEO Impact: a plain-language rollup derived directly from
  // the real counts above — not a separately fabricated number.
  const estimatedSeoImpact = criticalCount > 0
    ? `High — ${criticalCount} critical issue(s) detected that can materially block indexing or crawling.`
    : warningCount > 0
      ? `Moderate — ${warningCount} warning-level issue(s) detected that degrade but don't block search visibility.`
      : "Low — no critical or warning-level technical SEO issues detected in this scan.";

  return {
    technicalSeoScore: technicalSeoAudit?.score ?? null,
    totalChecks: checks.length,
    passedChecks,
    unknownChecks: checks.filter(check => check.passed === null).length,
    checks,
    scopeNote: "Observed HTML and bounded URL samples. Unavailable or inapplicable checks are excluded from pass counts; no live rankings or AI citations are measured.",
    criticalIssueCount: criticalCount,
    warningCount,
    infoCount,
    estimatedSeoImpact,
    issues
  };
}



const PSI_ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const PSI_TIMEOUT_MS = 12000;

// Official Google thresholds (web.dev / Search Central), stable since INP
// replaced FID as a Core Web Vital in March 2024. Verified current as of
// this build — see calculateCoreWebVitalsScore's evidence text for the
// distinction between field (ranking-relevant) and lab (diagnostic-only)
// data, which is the single most common misunderstanding about this metric.
const CWV_THRESHOLDS = {
  lcp: { good: 2500, poor: 4000, unit: "ms", label: "Largest Contentful Paint" },
  inp: { good: 200, poor: 500, unit: "ms", label: "Interaction to Next Paint" },
  cls: { good: 0.1, poor: 0.25, unit: "", label: "Cumulative Layout Shift" },
  fcp: { good: 1800, poor: 3000, unit: "ms", label: "First Contentful Paint" },
  ttfb: { good: 800, poor: 1800, unit: "ms", label: "Time to First Byte" }
};

function cwvRating(metricKey, value) {
  if (value === null || value === undefined) return null;
  const t = CWV_THRESHOLDS[metricKey];
  if (!t) return null;
  if (value <= t.good) return "GOOD";
  if (value <= t.poor) return "NEEDS_IMPROVEMENT";
  return "POOR";
}

/**
 * Fetches real Core Web Vitals from Google's PageSpeed Insights API, which
 * combines field data (real Chrome users, via CrUX — this is what actually
 * affects search rankings) with lab data (a single simulated Lighthouse
 * run — diagnostic only, does not directly affect rankings). Works without
 * an API key (low, shared quota); set PAGESPEED_API_KEY to raise the quota.
 * Bounded by PSI_TIMEOUT_MS and never throws — returns null on any failure
 * so callers can degrade gracefully instead of blocking on a slow/failed
 * PSI request.
 */
export async function fetchCoreWebVitals(url, strategy = "mobile") {
  try {
    const apiKey = safeText(process.env.PAGESPEED_API_KEY);
    const params = new URLSearchParams({ url, strategy, category: "performance" });
    if (apiKey) params.set("key", apiKey);

    const response = await axios.get(`${PSI_ENDPOINT}?${params.toString()}`, {
      timeout: PSI_TIMEOUT_MS,
      validateStatus: () => true
    });

    if (response.status !== 200 || !response.data) {
      logger.warn("CWV", "psi_request_failed", { url, status: response.status });
      return null;
    }

    const data = response.data;
    const lighthouse = data.lighthouseResult;
    const fieldData = data.loadingExperience?.metrics || null;
    const originFieldData = data.originLoadingExperience?.metrics || null;
    const hasPageFieldData = data.loadingExperience?.overall_category !== undefined && fieldData;
    const hasOriginFieldData = data.originLoadingExperience?.overall_category !== undefined && originFieldData;

    const chosenField = hasPageFieldData ? fieldData : hasOriginFieldData ? originFieldData : null;
    const readField = (metrics, key) => metrics?.[key]?.percentile ?? null;
    const readLab = (auditKey) => lighthouse?.audits?.[auditKey]?.numericValue ?? null;

    return {
      strategy,
      fetchedAt: new Date().toISOString(),
      hasFieldData: Boolean(hasPageFieldData || hasOriginFieldData),
      fieldDataScope: hasPageFieldData ? "url" : hasOriginFieldData ? "origin" : null,
      field: {
        lcp: readField(chosenField, "LARGEST_CONTENTFUL_PAINT_MS"),
        inp: readField(chosenField, "INTERACTION_TO_NEXT_PAINT"),
        cls: (() => {
          const raw = readField(chosenField, "CUMULATIVE_LAYOUT_SHIFT_SCORE");
          return raw !== null ? raw / 100 : null; // CrUX reports CLS * 100 as an integer percentile
        })(),
        fcp: readField(chosenField, "FIRST_CONTENTFUL_PAINT_MS")
      },
      lab: {
        lcp: readLab("largest-contentful-paint"),
        inp: readLab("interaction-to-next-paint") ?? readLab("experimental-interaction-to-next-paint"),
        cls: readLab("cumulative-layout-shift"),
        fcp: readLab("first-contentful-paint"),
        ttfb: readLab("server-response-time") ?? readLab("time-to-first-byte"),
        performanceScore: lighthouse?.categories?.performance?.score != null ? Math.round(lighthouse.categories.performance.score * 100) : null
      }
    };
  } catch (err) {
    logger.warn("CWV", "psi_fetch_error", { url, error: err.message });
    return null;
  }
}

/**
 * Scores Core Web Vitals using real evidence only. Prioritizes field data
 * (real users, ranking-relevant) whenever available; explicitly labels lab
 * data as diagnostic-only when field data is absent, rather than silently
 * presenting a lab estimate as if it were the ranking-relevant number —
 * that distinction is the single most common misunderstanding of this
 * metric and this scorer refuses to blur it.
 */
export function calculateCoreWebVitalsScore(psiData) {
  if (!psiData) {
    return {
      available: false,
      reason: "PageSpeed Insights data could not be retrieved for this page (request failed, timed out, or the page could not be reached by Google's crawler).",
      score: null,
      metrics: []
    };
  }

  const source = psiData.hasFieldData ? psiData.field : psiData.lab;
  const sourceLabel = psiData.hasFieldData
    ? `real Chrome user data (field data, ${psiData.fieldDataScope === "url" ? "this exact URL" : "site-wide origin average"}) — this is what Google actually uses for ranking`
    : "Lighthouse lab simulation (single synthetic run) — diagnostic only; no CrUX field data exists yet for this URL, likely due to low traffic volume";

  // Metrics actually scored (have real data) vs. informational-only entries
  // (no data available). Unavailable metrics must NEVER be scored as if
  // they failed — that would conflate "we have no evidence" with "this
  // measured poorly," and must never receive a fabricated "improve this"
  // recommendation when there's nothing to base one on.
  const scorableMetrics = [];
  const displayMetrics = [];

  const buildCwvMetric = (key, weight) => {
    const t = CWV_THRESHOLDS[key];
    const value = source[key];

    if (value == null) {
      // Informational-only entry: excluded from scoring/weighting entirely,
      // shown to the user honestly as "no data," never scored or advised on.
      displayMetrics.push({
        metric: t.label,
        rawValue: null,
        maxValue: weight,
        weight: 0,
        contribution: 0,
        passed: null,
        reason: `${t.label} data unavailable from PageSpeed Insights.`,
        evidence: key === "inp"
          ? "Interaction to Next Paint can only be measured from real user interactions over time (field/CrUX data) — it is never available from a single synthetic lab run, regardless of the page."
          : "No data returned for this metric.",
        recommendation: null,
        expectedImprovement: 0
      });
      return;
    }

    const rating = cwvRating(key, value);
    const raw = rating === "GOOD" ? weight : rating === "NEEDS_IMPROVEMENT" ? weight * 0.5 : 0;

    const built = buildMetric({
      name: t.label,
      raw,
      max: weight,
      weight,
      reason: `${t.label}: ${value}${t.unit} — rated ${rating.replace("_", " ")} (source: ${psiData.hasFieldData ? "field" : "lab"} data).`,
      evidence: `Measured ${value}${t.unit}, based on ${sourceLabel}. Google's thresholds: good ≤${t.good}${t.unit}, poor >${t.poor}${t.unit}.`,
      recommendation: rating === "GOOD" ? null : `Improve ${t.label} to under ${t.good}${t.unit} to reach Google's "good" threshold.`
    });
    scorableMetrics.push(built);
    displayMetrics.push(built);
  };

  buildCwvMetric("lcp", 35);
  buildCwvMetric("inp", 35);
  buildCwvMetric("cls", 30);

  // Score is computed only from metrics with real data, re-weighted among
  // themselves — a missing metric no longer silently drags the score down.
  const result = scorableMetrics.length > 0
    ? aggregateMetrics(scorableMetrics)
    : { score: null, status: "No Data Available", totalExpectedImprovement: 0 };

  return {
    available: scorableMetrics.length > 0,
    dataSource: psiData.hasFieldData ? "field" : "lab",
    fieldDataScope: psiData.fieldDataScope,
    sourceExplanation: sourceLabel,
    score: result.score,
    status: result.status,
    metrics: displayMetrics,
    passesAllThresholds: psiData.hasFieldData && scorableMetrics.length === 3 ? scorableMetrics.every(m => m.passed) : null,
    unavailableMetricCount: displayMetrics.length - scorableMetrics.length,
    raw: {
      field: psiData.field,
      lab: psiData.lab
    },
    strategy: psiData.strategy,
    fetchedAt: psiData.fetchedAt
  };
}


function withHardTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded hard timeout of ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
/**
 * Produces a confidence score (how sure we are this crawl reflects the real
 * page) and a quality score (how complete/parseable the captured content
 * is). Both are evidence-based composites, not static guesses — this is
 * what downstream code checks before trusting a crawl enough to score it.
 */
export function assessCrawlReliability({ html, status, blockCheck, redirectCount, crawlMethod, contentLength }) {
  const metrics = [];

  metrics.push(buildMetric({
    name: "HTTP Status Validity",
    raw: (status >= 200 && status < 400) ? 25 : 0,
    max: 25, weight: 25,
    reason: (status >= 200 && status < 400) ? "Server returned a successful status code." : `Server returned a non-success status code (${status}).`,
    evidence: `Final HTTP status: ${status}.`,
    recommendation: "Investigate why the server is not returning a 2xx/3xx status for this URL."
  }));

  metrics.push(buildMetric({
    name: "Unblocked Access",
    raw: blockCheck?.blocked ? 0 : 30,
    max: 30, weight: 30,
    reason: blockCheck?.blocked ? `Access was blocked: ${blockCheck.system}.` : "No bot-mitigation, WAF, login-wall, or soft-404 signals detected.",
    evidence: blockCheck?.blocked ? safeText(blockCheck.reason) : "Crawl completed without triggering any known block signature.",
    recommendation: "Consider IP allowlisting the crawler or reviewing this domain's bot-protection configuration."
  }));

  const isValidHtml = html && html.toLowerCase().includes("<html") && html.toLowerCase().includes("</html>");
  metrics.push(buildMetric({
    name: "Document Structural Validity",
    raw: isValidHtml ? 20 : 0,
    max: 20, weight: 20,
    reason: isValidHtml ? "Response contains a well-formed HTML document." : "Response does not contain a complete/valid HTML document.",
    evidence: `Content length: ${contentLength || 0} bytes. Contains <html>/</html>: ${isValidHtml}.`,
    recommendation: "Verify the target serves valid server-rendered or client-rendered HTML to standard crawlers."
  }));

  metrics.push(buildMetric({
    name: "Redirect Chain Health",
    raw: redirectCount <= 2 ? 15 : redirectCount <= 5 ? 8 : 0,
    max: 15, weight: 15,
    reason: redirectCount === 0 ? "No redirects encountered." : redirectCount <= 2 ? "Minimal, healthy redirect chain." : redirectCount <= 5 ? "Moderate redirect chain length." : "Excessive redirect chain detected.",
    evidence: `${redirectCount} redirect hop(s) followed before reaching final content.`,
    recommendation: "Reduce redirect chain length; each hop adds latency and dilutes link equity."
  }));

  metrics.push(buildMetric({
    name: "Content Substantiality",
    raw: (contentLength || 0) >= 1500 ? 10 : 0,
    max: 10, weight: 10,
    reason: (contentLength || 0) >= 1500 ? "Response body is substantial enough for reliable analysis." : "Response body is too small to reliably represent real page content.",
    evidence: `Captured content length: ${contentLength || 0} bytes.`,
    recommendation: "If this persists, the page may require JavaScript rendering or is serving a stub/error page."
  }));

  const result = aggregateMetrics(metrics);

  return {
    confidenceScore: result.score,
    qualityScore: clamp(Math.round((result.score * 0.7) + (crawlMethod === "PLAYWRIGHT_RENDERED" ? 30 : 20))),
    status: result.status,
    metrics: result.metrics,
    reliable: result.score >= 60
  };
}
/** Backward-compatible export; no browser fingerprint evasion is performed. */
export async function fetchPlaywrightStealth(url) {
  return fetchPlaywright(url);
}

// --- Internal stage runners (not exported; used only by smartCrawl) ---

async function attemptStandardGet(url) {
  let result = null;
  let status = 0;
  let retryCount = 0;
  let redirectCount = 0;
  let redirectChain = [];
  let httpVersion = null;
  let headers = {};

  try {
    const outcome = { result: await fetchAxios(url), attempts: 1 };
    result = outcome.result;
    retryCount = outcome.attempts - 1;
    status = result?.status || 0;
    redirectCount = safeNumber(result?.redirectCount, 0);
    redirectChain = safeArray(result?.redirectChain);
    httpVersion = result?.httpVersion || null;
    headers = result?.headers || {};
  } catch (err) {
    retryCount = safeNumber(err?.attempts, 1) - 1;
    logger.warn("CRAWL", "standard_fetch_failed", { url, error: err.message, retryCount });
  }

  const html = result?.html || "";
  const finalUrl = result?.finalUrl || url;
  const pageValidation = runPageValidationEngine(html, status, redirectCount);

  return {
    stageName: "STANDARD_GET", crawlMethod: "STANDARD_GET",
    html, status, finalUrl, retryCount, redirectCount, redirectChain, httpVersion, headers,
    infiniteScrollDetected: false,
    pageValidation,
    blockCheck: pageValidation.blockCheck,
    success: pageValidation.analyzable
  };
}

async function attemptPlaywrightRender(url, label, fetchFn) {
  let pwResult = null;
  try {
    pwResult = await withHardTimeout(fetchFn(url), CRAWL_HARD_TIMEOUT_MS, `${label} render`);
  } catch (err) {
    logger.error("CRAWL", `${label.toLowerCase()}_render_failed`, { url, error: err.message });
  }

  if (!pwResult || !pwResult.html) {
    const pageValidation = {
      state: "EMPTY_PAGE", analyzable: false, integrityScore: 0, confidenceScore: 0,
      protectionType: `${label} Unavailable`,
      evidence: `${label} attempt failed to produce content (browser unavailable or navigation failed).`,
      retryRecommendation: "Retry crawling later or verify the target allows headless browser access.",
      integrityMetrics: [], confidenceMetrics: [],
      blockCheck: { blocked: true, system: `${label} Unavailable`, reason: `${label} attempt failed to produce content.`, signals: ["render_failed"] }
    };
    return {
      stageName: label, crawlMethod: label,
      html: "", status: 0, finalUrl: url, retryCount: 0, redirectCount: 0, httpVersion: null, headers: {},
      infiniteScrollDetected: false,
      pageValidation, blockCheck: pageValidation.blockCheck,
      success: false
    };
  }

  const { html, status, finalUrl, infiniteScrollDetected } = pwResult;
  const pageValidation = runPageValidationEngine(html, status, 0);

  return {
    stageName: label, crawlMethod: label,
    html, status, finalUrl, retryCount: 0, redirectCount: 0, httpVersion: null, headers: {},
    infiniteScrollDetected: Boolean(infiniteScrollDetected),
    pageValidation, blockCheck: pageValidation.blockCheck,
    success: pageValidation.analyzable
  };
}

function finalizeCrawlResult(winningStage, allStages) {
  const stagesAttempted = allStages.map(s => ({
    stage: s.stageName, status: s.status, success: s.success,
    validationState: s.pageValidation?.state,
    integrityScore: s.pageValidation?.integrityScore,
    confidenceScore: s.pageValidation?.confidenceScore,
    protectionType: s.pageValidation?.protectionType
  }));

  if (!winningStage) {
    const lastStage = allStages[allStages.length - 1];
    return {
      html: lastStage.html, finalUrl: lastStage.finalUrl, status: lastStage.status,
      crawlMethod: lastStage.crawlMethod, blockCheck: lastStage.blockCheck,
      retryCount: lastStage.retryCount, redirectCount: lastStage.redirectCount,
      redirectChain: safeArray(lastStage.redirectChain),
      httpVersion: lastStage.httpVersion, headers: lastStage.headers,
      infiniteScrollDetected: lastStage.infiniteScrollDetected,
      contentLength: lastStage.html ? lastStage.html.length : 0,
      stagesAttempted,
      pageValidation: lastStage.pageValidation,
      reliability: { confidenceScore: lastStage.pageValidation?.confidenceScore || 0, qualityScore: 0, status: "Critical Improvements Needed", metrics: [], reliable: false }
    };
  }

  const reliability = assessCrawlReliability({
    html: winningStage.html, status: winningStage.status, blockCheck: winningStage.blockCheck,
    redirectCount: winningStage.redirectCount, crawlMethod: winningStage.crawlMethod,
    contentLength: winningStage.html ? winningStage.html.length : 0
  });

  return {
    html: winningStage.html, finalUrl: winningStage.finalUrl, status: winningStage.status,
    crawlMethod: winningStage.crawlMethod, blockCheck: winningStage.blockCheck,
    retryCount: winningStage.retryCount, redirectCount: winningStage.redirectCount,
    redirectChain: safeArray(winningStage.redirectChain),
    httpVersion: winningStage.httpVersion, headers: winningStage.headers,
    infiniteScrollDetected: winningStage.infiniteScrollDetected,
    contentLength: winningStage.html ? winningStage.html.length : 0,
    stagesAttempted, pageValidation: winningStage.pageValidation, reliability
  };
}

/** Standard public HTTP fetch with ordinary browser fallback for incomplete content.
 * Robots restrictions and security/CAPTCHA/rate-limit responses stop the crawl.
 */
export async function smartCrawl(url) {
  await resolvePublicUrl(url);
  const robotsData = await fetchRobotsTxt(url);
  if (robotsData.available === false || !robotsAllows(url, robotsData.rules || [])) {
    return { finalUrl: url, status: robotsData.status || 0, crawlMethod: "STANDARD_GET", blockCheck: { blocked: true, system: "Robots policy", reason: robotsData.available === false ? "robots.txt could not be verified. Retry later." : "robots.txt disallows this crawler for this path." }, pageValidation: { state: "BLOCKED_PAGE", analyzable: false } };
  }
  const stages = [];

  const stage1 = await attemptStandardGet(url);
  stages.push(stage1);
  logger.info("CRAWL", "stage_completed", { url, stage: stage1.stageName, success: stage1.success, status: stage1.status });
  if (stage1.success) return finalizeCrawlResult(stage1, stages);
  if (stage1.pageValidation?.state === "BLOCKED_PAGE" || [401,403,429].includes(stage1.status)) return finalizeCrawlResult(null, stages);
  if (process.env.CRAWLER_EGRESS_ISOLATED !== "true" || stage1.status >= 400) {
    return { ...finalizeCrawlResult(null, stages), browserRendering: {
      enabled: false,
      reason: stage1.status >= 400 ? "HTTP error response; browser fallback was not attempted." : "Browser rendering is disabled until worker egress isolation is verified."
    } };
  }

  logger.info("CRAWL", "escalating_to_playwright", { url, priorStatus: stage1.status, priorBlockSystem: stage1.blockCheck?.system });
  const stage2 = await attemptPlaywrightRender(url, "PLAYWRIGHT_RENDERED", fetchPlaywright);
  stages.push(stage2);
  logger.info("CRAWL", "stage_completed", { url, stage: stage2.stageName, success: stage2.success, status: stage2.status });
  if (stage2.success) return finalizeCrawlResult(stage2, stages);

  return finalizeCrawlResult(null, stages);
}
// =========================================================================
// ========== SECTION 5: STRUCTURAL ANALYSIS & HTML EXTRACTION ENGINE ======
// =========================================================================

export function detectAllSchemas($, html) {
  const schemas = {
    FAQPage: { present: false, data: [] },
    HowTo: { present: false, data: [] },
    Article: { present: false, data: [] },
    BlogPosting: { present: false, data: [] },
    Organization: { present: false, data: [] },
    LocalBusiness: { present: false, data: [] },
    BreadcrumbList: { present: false, data: [] },
    WebSite: { present: false, data: [] },
    WebPage: { present: false, data: [] },
    Product: { present: false, data: [] },
    Review: { present: false, data: [] },
    Person: { present: false, data: [] },
    Service: { present: false, data: [] },
    VideoObject: { present: false, data: [] }
  };

  const seenHashesByType = {};

  try {
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const raw = $(el).html();
        if (!raw) return;
        const json = JSON.parse(raw);
        const items = Array.isArray(json) ? json : [json];
        const parseItem = (item) => {
          if (!isValidJsonLdNode(item)) return;
          if (item['@graph'] && Array.isArray(item['@graph'])) {
            item['@graph'].forEach(parseItem);
            return;
          }
          const rawType = item['@type'];
          const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType || '')];
          types.forEach(type => {
            if (schemas[type]) {
              const hash = hashJsonLdItem(item);
              if (!seenHashesByType[type]) seenHashesByType[type] = new Set();
              // Duplicate-schema removal: skip structurally identical blocks
              // already recorded for this type.
              if (hash && seenHashesByType[type].has(hash)) return;
              if (hash) seenHashesByType[type].add(hash);

              schemas[type].present = true;
              schemas[type].data.push(item);
            }
          });
        };
        items.forEach(parseItem);
      } catch (e) {
        logger.debug("SCHEMA", "json_ld_parse_failed", { error: e.message });
      }
    });
  } catch (err) {
    logger.debug("SCHEMA", "schema_detection_failed", { error: err.message });
  }

  return schemas;
}

export function regexFallbackParser(html, url) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const metaDescMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([\s\S]*?)["'][^>]*>/i) || html.match(/<meta[^>]*content=["']([\s\S]*?)["'][^>]*name=["']description["'][^>]*>/i);
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);

  return {
    title: titleMatch ? cleanText(titleMatch[1]) : "",
    metaDescription: metaDescMatch ? cleanText(metaDescMatch[1]) : "",
    h1: h1Match ? cleanText(h1Match[1]) : ""
  };
}

export function getBrandNameEnhanced(url, $, title, schemas) {
  let brand = "";

  const isGeneric = (name) => {
    if (!name) return true;
    const lower = name.toLowerCase().trim();
    if (lower.length <= 1 || lower.length > 60) return true;
    return GENERIC_SERVICE_KEYWORDS.some(kw => lower === kw || lower.includes("expert digital systems") || lower === "brand authority" || lower === "unknown");
  };

  if (schemas?.Organization?.present && schemas?.Organization?.data?.length > 0) {
    const orgName = schemas.Organization.data[0]?.name;
    if (orgName && typeof orgName === 'string' && !isGeneric(orgName)) {
      brand = cleanText(orgName);
    }
  }

  if (!brand) {
    const ogSiteName = $('meta[property="og:site_name"]').attr("content") || $('meta[name="application-name"]').attr("content");
    if (ogSiteName && typeof ogSiteName === 'string' && !isGeneric(ogSiteName)) {
      brand = cleanText(ogSiteName);
    }
  }

  if (!brand) {
    const logoAlt = $('img[src*="logo" i]').attr('alt') || $('img[class*="logo" i]').attr('alt') || $('img[id*="logo" i]').attr('alt');
    if (logoAlt && typeof logoAlt === 'string' && !isGeneric(logoAlt)) {
      brand = cleanText(logoAlt);
    }
  }

  if (!brand && title && !isGeneric(title)) {
    const parts = title.split(/[|\-\u2013\u2014]/);
    const possibleBrand = parts[parts.length - 1]?.trim() || parts[0]?.trim();
    if (possibleBrand && !isGeneric(possibleBrand)) {
      brand = cleanText(possibleBrand);
    }
  }

  if (!brand) {
    try {
      const domain = new URL(url).hostname.replace("www.", "");
      const hostBrand = domain.split('.')[0];
      if (hostBrand && hostBrand !== 'localhost') {
        brand = hostBrand.charAt(0).toUpperCase() + hostBrand.slice(1);
      }
    } catch {
      brand = "Brand Authority";
    }
  }

  return brand || "Brand Authority";
}

/**
 * Extracts author, published date, and modified date from meta tags,
 * JSON-LD, and <time> elements.
 */
export function extractDatesAndAuthor($, schemas) {
  let publishedDate = "";
  let modifiedDate = "";
  let author = "";

  publishedDate = safeText($('meta[property="article:published_time"]').attr("content"))
    || safeText($('meta[name="publish-date"]').attr("content"))
    || safeText($('time[itemprop="datePublished"]').attr("datetime"))
    || safeText($('time').first().attr("datetime"));

  modifiedDate = safeText($('meta[property="article:modified_time"]').attr("content"))
    || safeText($('meta[name="last-modified"]').attr("content"))
    || safeText($('time[itemprop="dateModified"]').attr("datetime"));

  author = safeText($('meta[name="author"]').attr("content"))
    || safeText($('[rel="author"]').first().text())
    || safeText($('[itemprop="author"]').first().text());

  const articleData = schemas?.Article?.data?.[0] || schemas?.BlogPosting?.data?.[0];
  if (articleData) {
    if (!publishedDate && articleData.datePublished) publishedDate = safeText(articleData.datePublished);
    if (!modifiedDate && articleData.dateModified) modifiedDate = safeText(articleData.dateModified);
    if (!author && articleData.author) {
      author = typeof articleData.author === 'string' ? articleData.author : safeText(articleData.author?.name);
    }
  }

  return { publishedDate, modifiedDate, author };
}

export function extractEntitiesV2($, html, title, h1, h2s, h3s, metaDescription, bodyText, url, schemas) {
  const verified = {
    brands: [], organizations: [], people: [], products: [],
    software: [], locations: []
  };
  const candidates = {
    services: [], locations: []
  };

  // Verified entities: only from structured data the page itself declares.
  try {
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const raw = $(el).html();
        if (!raw) return;
        const json = JSON.parse(raw);
        const items = Array.isArray(json) ? json : [json];
        const traverse = (item) => {
          if (!isValidJsonLdNode(item)) return;
          if (item['@graph'] && Array.isArray(item['@graph'])) {
            item['@graph'].forEach(traverse);
            return;
          }
          const type = String(item['@type'] || '').toLowerCase();
          const name = String(item.name || '').trim();
          if (!name) return;

          if (type.includes('organization') || type.includes('localbusiness')) {
            verified.organizations.push({ name, source: "json-ld", schemaType: item['@type'] });
            verified.brands.push({ name, source: "json-ld", schemaType: item['@type'] });
          }
          if (type.includes('person')) {
            verified.people.push({ name, source: "json-ld", schemaType: item['@type'], jobTitle: safeText(item.jobTitle) || null });
          }
          if (type.includes('product')) {
            verified.products.push({ name, source: "json-ld", schemaType: item['@type'] });
          }
          if (type.includes('softwareapplication') || type.includes('webapplication')) {
            verified.software.push({ name, source: "json-ld", schemaType: item['@type'] });
          }
          if (type.includes('postaladdress')) {
            const locality = safeText(item.addressLocality);
            const country = safeText(item.addressCountry);
            if (locality) verified.locations.push({ name: locality, source: "json-ld", type: "locality" });
            if (country) verified.locations.push({ name: country, source: "json-ld", type: "country" });
          }
        };
        items.forEach(traverse);
      } catch (e) {}
    });
  } catch (err) {}

  // Verified via microdata (itemtype/itemprop) as a second structured-data source.
  try {
    $('[itemscope][itemtype*="schema.org"]').each((_, el) => {
      const itemType = safeText($(el).attr('itemtype'));
      const nameEl = $(el).find('[itemprop="name"]').first();
      const name = safeText(nameEl.text());
      if (!name) return;
      const typeLower = itemType.toLowerCase();
      if (typeLower.includes('organization')) verified.organizations.push({ name, source: "microdata", schemaType: itemType });
      if (typeLower.includes('person')) verified.people.push({ name, source: "microdata", schemaType: itemType });
      if (typeLower.includes('product')) verified.products.push({ name, source: "microdata", schemaType: itemType });
    });
  } catch (err) {}

  // Candidate entities: pattern-matched against known service/city lists.
  // Explicitly NOT presented as "verified" — the page never declared these,
  // we're inferring them from keyword co-occurrence in visible text only.
  const combinedText = [title, h1, ...safeArray(h2s), ...safeArray(h3s), metaDescription, bodyText].join(" ");

  SERVICE_PATTERNS.forEach(srv => {
    if (new RegExp(`\\b${srv}\\b`, 'i').test(combinedText)) {
      candidates.services.push({ name: srv, source: "keyword-match", confidence: "unverified" });
    }
  });

  CITY_PATTERNS.forEach(city => {
    if (new RegExp(`\\b${city}\\b`, 'i').test(combinedText)) {
      candidates.locations.push({ name: city, source: "keyword-match", confidence: "unverified" });
    }
  });

  const dedupeByName = (arr) => {
    const seen = new Set();
    return arr.filter(item => {
      const key = item.name.toLowerCase().trim();
      if (!key || key.length <= 1 || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 10);
  };

  const finalVerified = {
    brands: dedupeByName(verified.brands),
    organizations: dedupeByName(verified.organizations),
    people: dedupeByName(verified.people),
    products: dedupeByName(verified.products),
    software: dedupeByName(verified.software),
    locations: dedupeByName(verified.locations)
  };
  const finalCandidates = {
    services: dedupeByName(candidates.services),
    locations: dedupeByName(candidates.locations)
  };

  const verifiedCount = Object.values(finalVerified).reduce((sum, arr) => sum + arr.length, 0);
  const candidateCount = Object.values(finalCandidates).reduce((sum, arr) => sum + arr.length, 0);

  // Backward-compatible flat name lists for existing frontend fields
  // (brands/organizations/services/locations/people/products as plain
  // string arrays), now sourced only from verified data where possible,
  // falling back to an empty array rather than a fabricated name — showing
  // invented entity names (e.g. "Industry Specialist") as if they were real
  // detected data would violate the verified-entities-only requirement.
  const namesOnly = (arr, fallback) => arr.length > 0 ? arr.map(i => i.name) : fallback;

  return {
    // New verified/candidate structure — the source of truth going forward.
    verified: finalVerified,
    candidates: finalCandidates,
    verifiedEntityCount: verifiedCount, // compatibility key: declarations, not independent verification
    schemaDeclaredEntityCount: verifiedCount,
    independentlyVerified: false,
    candidateEntityCount: candidateCount,

    // Legacy flat fields preserved for existing payload/frontend compatibility.
    // Unknown brands remain empty; domain-derived guesses are not entity evidence.
    brands: namesOnly(finalVerified.brands, []),
    organizations: namesOnly(finalVerified.organizations, []),
    locations: namesOnly([...finalVerified.locations], namesOnly(finalCandidates.locations, [])),
    services: namesOnly(finalCandidates.services, []),
    people: namesOnly(finalVerified.people, []),
    products: namesOnly(finalVerified.products, []),
    entities: [...new Set([
      ...namesOnly(finalVerified.brands, []),
      ...namesOnly(finalCandidates.services, []),
      ...namesOnly(finalVerified.locations, []),
      ...namesOnly(finalVerified.people, []),
      ...namesOnly(finalVerified.organizations, []),
      ...namesOnly(finalVerified.products, []),
      ...namesOnly(finalVerified.software, [])
    ])],
    totalEntities: verifiedCount + candidateCount
  };
}
export function analyzeInternalLinks($, url, h2s) {
  let baseHostname = "";
  let baseProto = "https:";
  try {
    const parsedUrl = new URL(url);
    baseHostname = parsedUrl.hostname.replace('www.', '');
    baseProto = parsedUrl.protocol;
  } catch {
    baseHostname = "localhost";
  }

  let internalLinks = 0;
  let externalLinks = 0;
  const linkMap = {};
  const anchorTexts = [];
  let contextualLinksCount = 0;

  try {
    $("a").each((i, el) => {
      const href = $(el).attr("href");
      const anchorText = safeText($(el).text());
      if (!href) return;
      const cleanHref = href.trim();
      if (cleanHref.startsWith('#') || cleanHref.startsWith('javascript:') || cleanHref.startsWith('mailto:') || cleanHref.startsWith('tel:') || cleanHref.startsWith('whatsapp:')) return;

      if (anchorText) anchorTexts.push(anchorText);
      if ($(el).closest('p, li, td').length > 0) contextualLinksCount++;

      try {
        let fullUrl;
        if (cleanHref.startsWith('//')) {
          fullUrl = baseProto + cleanHref;
        } else if (cleanHref.startsWith('/')) {
          fullUrl = new URL(cleanHref, url).href;
        } else if (!cleanHref.startsWith('http://') && !cleanHref.startsWith('https://')) {
          fullUrl = new URL(cleanHref, url).href;
        } else {
          fullUrl = cleanHref;
        }

        const parsedFull = new URL(fullUrl);
        const normalizedPath = parsedFull.href.split("#")[0];
        const linkHostname = parsedFull.hostname.replace('www.', '');

        if (linkHostname === baseHostname) {
          internalLinks++;
          linkMap[normalizedPath] = (linkMap[normalizedPath] || 0) + 1;
        } else {
          externalLinks++;
        }
      } catch (e) {}
    });
  } catch (err) {}

  const uniquePages = Object.keys(linkMap || {}).length;
  const linkDepths = Object.keys(linkMap || {}).map(link => link.split('/').filter(Boolean).length);
  const avgDepth = linkDepths.length > 0 ? (linkDepths.reduce((a, b) => a + b, 0) / linkDepths.length) : 1;
  const h2Length = safeArray(h2s).length;
  const authorityFlow = h2Length > 0 ? Math.round((internalLinks / Math.max(1, h2Length)) * 10) : Math.min(100, Math.round(internalLinks * 5));
  const weakLinking = internalLinks < Math.max(1, h2Length);
  const suggestions = [];
  if (weakLinking) {
    safeArraySlice(h2s, 0, 3).forEach(h2 => suggestions.push(`Add internal anchor link referencing H2: "${h2}"`));
  }

  const uniqueAnchors = new Set(anchorTexts);
  const anchorDiversityScore = anchorTexts.length > 0 ? clamp(Math.round((uniqueAnchors.size / anchorTexts.length) * 100)) : 100;
  const contextualLinkScore = internalLinks > 0 ? clamp(Math.round((contextualLinksCount / Math.max(1, internalLinks)) * 100)) : 0;
  const internalLinkScore = clamp(
    Math.round(
      (Math.min(100, internalLinks * 10) * 0.3) +
      (Math.min(100, uniquePages * 20) * 0.3) +
      (anchorDiversityScore * 0.2) +
      (contextualLinkScore * 0.2)
    )
  );

  // Orphan-page detection is heuristic-only (a full crawl would be required
  // for certainty); rather than fabricating specific fake URLs, we surface a
  // boolean risk flag plus a neutral explanatory note.
  const orphanRisk = uniquePages < 3;

  return {
    internalLinks,
    totalInternalLinks: internalLinks,
    externalLinks,
    uniquePages,
    orphanPages: [],
    orphanPageRiskDetected: orphanRisk,
    orphanPageNote: orphanRisk
      ? "Low unique internal destination count detected. A full-site crawl is required to confirm actual orphan pages."
      : "",
    avgLinkDepth: parseFloat(avgDepth.toFixed(1)),
    averageDepth: parseFloat(avgDepth.toFixed(1)),
    linkDepthAverage: parseFloat(avgDepth.toFixed(1)),
    authorityFlow: clamp(authorityFlow, 10, 100),
    weakLinking,
    suggestions: [...new Set(suggestions)],
    linkDistribution: linkMap,
    score: internalLinkScore,
    internalLinkScore,
    anchorDiversityScore,
    contextualLinkScore
  };
}

export function extractPageData($, html, url) {
  let title = cleanText(safeText($("title").text()));
  let metaDescription = cleanText(safeText($('meta[name="description"]').attr("content")));

  // Regex-based fallback: if cheerio couldn't find a title/description
  // (e.g. malformed markup), recover a best-effort value instead of
  // returning blank fields.
  if (!title || !metaDescription) {
    const fallback = regexFallbackParser(safeText(html), url);
    if (!title) title = fallback.title;
    if (!metaDescription) metaDescription = fallback.metaDescription;
  }

  const canonical = cleanText(safeText($('link[rel="canonical"]').attr("href")));
  const canonicalTagCount = $('link[rel="canonical"]').length;
  const allCanonicalValues = [...new Set($('link[rel="canonical"]').map((_, el) => cleanText(safeText($(el).attr("href")))).get().filter(Boolean))];
  const robots = cleanText(safeText($('meta[name="robots"]').attr("content")));
  const language = cleanText(safeText($('html').attr("lang") || $('html').attr("xml:lang")));
  const charset = cleanText(safeText($('meta[charset]').attr("charset")));
  const viewportContent = cleanText(safeText($('meta[name="viewport"]').attr("content")));
  const hasResponsiveViewport = /width\s*=\s*device-width/i.test(viewportContent);
  const ogTitle = cleanText(safeText($('meta[property="og:title"]').attr("content")));
  const ogDescription = cleanText(safeText($('meta[property="og:description"]').attr("content")));
  const ogImage = cleanText(safeText($('meta[property="og:image"]').attr("content")));
  const ogType = cleanText(safeText($('meta[property="og:type"]').attr("content")));

  const twitterCard = cleanText(safeText($('meta[name="twitter:card"]').attr("content")));
  const twitterTitle = cleanText(safeText($('meta[name="twitter:title"]').attr("content")));
  const twitterDescription = cleanText(safeText($('meta[name="twitter:description"]').attr("content")));
  const twitterImage = cleanText(safeText($('meta[name="twitter:image"]').attr("content")));

  let h1s = $("h1").map((_, el) => cleanText(safeText($(el).text()))).get().filter(Boolean);
  if (h1s.length === 0) {
    const fallback = regexFallbackParser(safeText(html), url);
    if (fallback.h1) h1s = [fallback.h1];
  }
  const h2s = [...new Set($("h2").map((_, el) => cleanText(safeText($(el).text()))).get().filter(Boolean))];
  const h3s = [...new Set($("h3").map((_, el) => cleanText(safeText($(el).text()))).get().filter(Boolean))];

    const images = $("img").map((_, el) => {
    const src = safeText($(el).attr("src"));
    const ext = (src.split("?")[0].split(".").pop() || "").toLowerCase();
    return {
      src,
      alt: safeText($(el).attr("alt")),
      role: safeText($(el).attr("role")),
      ariaHidden: $(el).attr("aria-hidden") === "true",
      width: safeText($(el).attr("width")),
      height: safeText($(el).attr("height")),
      loading: safeText($(el).attr("loading")),
      isModernFormat: ["webp", "avif"].includes(ext),
      hasFilenameContext: /[a-z0-9][-_][a-z0-9]/i.test(src.split("/").pop() || "") && !/^(img|image|dsc|photo)\d*\./i.test(src.split("/").pop() || "")
    };
  }).get();
  const textRoot = $("body").clone();
  textRoot.find("script, style, noscript, template, [hidden], [aria-hidden='true']").remove();
  textRoot.find("br, p, li, h1, h2, h3, h4, td, div, section, article").prepend(" ").append(" ");
  const bodyText = safeText(textRoot.text()).replace(/\s+/g, " ");
  const wordCount = words(bodyText, language).length;

  const schemas = detectAllSchemas($, html);
  const entities = extractEntitiesV2($, html, title, h1s[0] || "", h2s, h3s, metaDescription, bodyText, url, schemas);
entities.totalEntityCount = entities.verifiedEntityCount + entities.candidateEntityCount;
  const linkAnalysis = analyzeInternalLinks($, url, h2s);
  const dateInfo = extractDatesAndAuthor($, schemas);

  const page = {
    resolvedUrl: url,
    listItemsCount: $("li").length,
    tableRowsCount: $("tr").length,
    mapDetected: $("a[href*=\"google.com/maps\"], iframe[src*=\"google.com/maps\"]").length > 0,
    title,
    metaDescription,
    canonical,
    canonicalTagCount,
    allCanonicalValues,
    robots,
    language,
    charset,
    viewport: viewportContent,
    hasResponsiveViewport,
    openGraph: {
      title: ogTitle,
      description: ogDescription,
      image: ogImage,
      type: ogType
    },
    twitterCards: {
      card: twitterCard,
      title: twitterTitle,
      description: twitterDescription,
      image: twitterImage
    },
    headings: {
      h1s,
      h2s,
      h3s
    },
    images,
    links: {
      internal: linkAnalysis.internalLinks,
      external: linkAnalysis.externalLinks,
      linkMap: linkAnalysis.linkDistribution,
      internalLinkScore: linkAnalysis.internalLinkScore
    },
    wordCount,
    visibleText: bodyText,
    schema: schemas,
    entities: entities.entities,
    entityDetails: entities,
    publishedDate: dateInfo.publishedDate,
    modifiedDate: dateInfo.modifiedDate,
    author: dateInfo.author,
    linkAnalysisDetail: linkAnalysis
  };
  page.trustEvidence = observeTrustEvidence($, page);
  page.mapDetected = page.trustEvidence.mapLinks.length > 0;
  page.contentEvidence = analyzeContentEvidence($, page);
  return page;
}
// =========================================================================
// ========== SECTION 8: STRUCTURAL SCHEMA & METADATA ENGINE ===============
// =========================================================================

export function extractMicrodata($) {
  const types = [];
  $("[itemscope]").each((_, el) => {
    const type = $(el).attr("itemtype");
    if (type) {
      try {
        const url = new URL(type);
        const name = url.pathname.split("/").pop();
        if (name) types.push(name);
      } catch {
        const cleanType = type.split("/").pop();
        if (cleanType) types.push(cleanType);
      }
    }
  });
  return types;
}

export function extractRDFa($) {
  const types = [];
  $("[typeof]").each((_, el) => {
    const type = $(el).attr("typeof");
    if (type) {
      const cleanType = type.split(":").pop();
      if (cleanType) types.push(cleanType);
    }
  });
  return types;
}

/**
 * Structural JSON-LD validation pass. Flags malformed nodes (missing
 * @type/@context, empty objects, non-parseable blocks) so validation issues
 * can be surfaced to the user rather than silently swallowed.
 */
export function validateJsonLdBlocks($) {
  const issues = [];
  let validCount = 0;
  let invalidCount = 0;

  $('script[type="application/ld+json"]').each((i, el) => {
    const raw = $(el).html();
    if (!raw || !raw.trim()) {
      invalidCount++;
      issues.push(`JSON-LD block #${i + 1} is empty.`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      invalidCount++;
      issues.push(`JSON-LD block #${i + 1} contains invalid JSON syntax: ${e.message}`);
      return;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    let blockValid = true;
    items.forEach(item => {
      if (!isValidJsonLdNode(item)) {
        blockValid = false;
      }
    });
    if (blockValid) {
      validCount++;
    } else {
      invalidCount++;
      issues.push(`JSON-LD block #${i + 1} is missing required "@type" or "@graph" declarations.`);
    }
  });

  return {
    totalBlocks: validCount + invalidCount,
    validBlocks: validCount,
    invalidBlocks: invalidCount,
    issues
  };
}
// Minimum properties Google's Rich Results documentation requires (or
// strongly recommends) per schema type, for eligibility checking.
export const SCHEMA_REQUIRED_PROPERTIES = {
  FAQPage: ["mainEntity"],
  HowTo: ["name", "step"],
  Article: ["headline", "author", "datePublished"],
  BlogPosting: ["headline", "author", "datePublished"],
  Organization: ["name", "url"],
  LocalBusiness: ["name", "address", "telephone"],
  Product: ["name"],
  Review: ["itemReviewed", "reviewRating", "author"],
  Person: ["name"],
  Service: ["name", "provider"],
  VideoObject: ["name", "uploadDate", "thumbnailUrl"],
  BreadcrumbList: ["itemListElement"],
  WebSite: ["name", "url"]
};

/**
 * Checks each detected JSON-LD item against Google's minimum required
 * properties for Rich Result eligibility. Returns per-type findings rather
 * than a single pass/fail, so the dashboard can show exactly which schema
 * blocks are missing which properties.
 */
export function validateSchemaRequiredProperties(detectedSchemas) {
  const findings = [];

  Object.entries(SCHEMA_REQUIRED_PROPERTIES).forEach(([type, requiredProps]) => {
    const schemaEntry = detectedSchemas?.[type];
    if (!schemaEntry?.present) return;

    schemaEntry.data.forEach((item, idx) => {
      const missingProps = requiredProps.filter(prop => {
        const val = item[prop];
        return val === undefined || val === null || (typeof val === "string" && val.trim() === "");
      });

      findings.push({
        type,
        instanceIndex: idx,
        requiredProperties: requiredProps,
        missingProperties: missingProps,
        propertiesComplete: missingProps.length === 0,
        richResultEligible: null,
        reason: missingProps.length === 0
          ? `${type} schema #${idx + 1} contains the properties checked by this structural heuristic. Rich result eligibility has not been verified.`
          : `${type} schema #${idx + 1} is missing required propert${missingProps.length === 1 ? "y" : "ies"}: ${missingProps.join(", ")}.`
      });
    });
  });

  return {
    checkedTypes: findings.map(f => f.type),
    eligibleCount: null,
    completeCount: findings.filter(f => f.propertiesComplete).length,
    ineligibleCount: null,
    findings
  };
}
export function auditPageSchemas($, html) {
  const jsonLdSchemas = detectAllSchemas($, html);
  const microdataTypes = extractMicrodata($);
  const rdfaTypes = extractRDFa($);
  const jsonLdValidation = validateJsonLdBlocks($);
  const requiredPropertyValidation = validateSchemaRequiredProperties(jsonLdSchemas);

  const activeJsonLdKeys = Object.keys(jsonLdSchemas).filter(k => jsonLdSchemas[k]?.present);
  const allDetectedTypes = [...new Set([...activeJsonLdKeys, ...microdataTypes, ...rdfaTypes])];

  return {
    detectedTypes: allDetectedTypes,
    schemaCount: allDetectedTypes.length,
    jsonLd: jsonLdSchemas,
    microdata: microdataTypes,
    rdfa: rdfaTypes,
    validation: jsonLdValidation,
    richResultEligibility: requiredPropertyValidation
  };
}

export function inferWebsiteType(detectedTypes, pageData) {
  const types = safeArray(detectedTypes).map(t => String(t).toLowerCase());
  const url = safeText(pageData?.resolvedUrl).toLowerCase();
  const hasProducts = safeArray(pageData?.entityDetails?.verified?.products).length > 0;
  const hasLocalSignals = types.includes("localbusiness") || /\/(location|store|branch)/i.test(url);

  if (types.includes("product") || hasProducts || /\/(shop|product|store)/i.test(url)) return "ecommerce";
  if (hasLocalSignals) return "local_business";
  if (types.includes("article") || types.includes("blogposting") || /\/(blog|article|news)/i.test(url)) return "content_publisher";
  if (types.includes("service") || /\/(service|services)/i.test(url)) return "service_business";
  return "general";
}

const WEBSITE_TYPE_SCHEMA_PRIORITY = {
  ecommerce: ["Product", "Review", "Organization", "BreadcrumbList", "FAQPage", "WebSite"],
  local_business: ["LocalBusiness", "Organization", "BreadcrumbList", "FAQPage", "Review", "WebSite"],
  content_publisher: ["Article", "BlogPosting", "Person", "BreadcrumbList", "FAQPage", "WebSite"],
  service_business: ["Service", "Organization", "FAQPage", "Review", "BreadcrumbList", "WebSite"],
  general: ["Organization", "WebSite", "FAQPage", "BreadcrumbList", "WebPage", "HowTo"]
};

export function getRecommendedSchemas(detectedTypes, websiteType = "general") {
  const detectedSet = new Set(safeArray(detectedTypes).map(t => String(t).toLowerCase()));
  const priorityOrder = WEBSITE_TYPE_SCHEMA_PRIORITY[websiteType] || WEBSITE_TYPE_SCHEMA_PRIORITY.general;
  const prioritized = priorityOrder.filter(type => !detectedSet.has(type.toLowerCase()));
  return prioritized;
}
export function generateRecommendedSchemaBlock(type, title, metaDescription, url) {
  // Draft only observed properties. No invented people, ratings, phones or dates.
  const block = { "@context": "https://schema.org", "@type": type };
  if (title) block[/Article|BlogPosting/.test(type) ? "headline" : "name"] = title;
  if (metaDescription) block.description = metaDescription;
  if (url) block.url = url;
  return block;
}

export function buildSchemaRecommendations(detectedTypes, title, metaDescription, url, websiteType = "general") {
  const missingTypes = unique(getRecommendedSchemas(detectedTypes, websiteType));
  const blocks = [];

  missingTypes.forEach(type => {
    const schemaObj = generateRecommendedSchemaBlock(type, title, metaDescription, url);
    if (schemaObj) {
      blocks.push(`<script type="application/ld+json">\n${JSON.stringify(schemaObj, null, 2)}\n</script>`);
    }
  });

  return {
    websiteType,
    draftNotice: "Incomplete structural drafts: add only accurate properties supported by visible content before publishing. Not validated for rich results.",
    missingSchemas: missingTypes,
    highPriorityMissing: missingTypes.slice(0, 3),
    schemaGeneratorCode: blocks.join("\n\n")
  };
}
// =========================================================================
// ========== SECTION 9: NLP ENTITY EXTRACTION ENGINE ======================
// =========================================================================

export function extractSemanticEntities($, html, url, pageData) {
  const brands = [];
  const organizations = [];
  const products = [];
  const services = [];
  const people = [];
  const locations = [];
  const emails = [];
  const phones = [];
  const socialProfiles = [];
  const knowledgeGraphCandidates = [];

  const titleText = safeText(pageData?.title || $("title").text());
  const h1Text = safeText(pageData?.headings?.h1s?.[0] || $("h1").first().text());
  const bodyText = safeText(pageData?.visibleText || $("body").text());
  const combinedContext = `${titleText} ${h1Text} ${bodyText}`;

  try {
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const raw = $(el).html();
        if (!raw) return;
        const json = JSON.parse(raw);
        const items = Array.isArray(json) ? json : [json];
        const traverse = (item) => {
          if (!isValidJsonLdNode(item)) return;
          if (item['@graph'] && Array.isArray(item['@graph'])) {
            item['@graph'].forEach(traverse);
            return;
          }
          const type = String(item['@type'] || '').toLowerCase();
          const name = String(item.name || '').trim();

          if (name) {
            if (type.includes('organization')) {
              organizations.push(name);
              brands.push(name);
              knowledgeGraphCandidates.push({ name, type: "Organization", source: "Schema" });
            }
            if (type.includes('person')) {
              people.push(name);
              knowledgeGraphCandidates.push({ name, type: "Person", source: "Schema" });
            }
            if (type.includes('product')) {
              products.push(name);
              knowledgeGraphCandidates.push({ name, type: "Product", source: "Schema" });
            }
            if (type.includes('localbusiness')) {
              organizations.push(name);
              brands.push(name);
              knowledgeGraphCandidates.push({ name, type: "LocalBusiness", source: "Schema" });
            }
          }

          if (type.includes('postaladdress')) {
            if (item.addressLocality) locations.push(item.addressLocality);
            if (item.addressCountry) locations.push(item.addressCountry);
          }
        };
        items.forEach(traverse);
      } catch (e) {}
    });
  } catch (err) {}

  const matchedEmails = bodyText.match(new RegExp(EMAIL_REGEX, 'g'));
  if (matchedEmails) matchedEmails.forEach(email => emails.push(email.trim().toLowerCase()));

  const matchedPhones = bodyText.match(new RegExp(PHONE_REGEX, 'g'));
  if (matchedPhones) matchedPhones.forEach(phone => phones.push(phone.trim()));

  try {
    $("a").each((_, el) => {
      const href = safeText($(el).attr("href"));
      if (href) {
        const isSocial = [
          "facebook.com", "linkedin.com", "twitter.com", "x.com",
          "instagram.com", "youtube.com", "github.com", "pinterest.com"
        ].some(platform => href.toLowerCase().includes(platform));

        if (isSocial) socialProfiles.push(href);
      }
    });
  } catch (err) {}

  SERVICE_PATTERNS.forEach(srv => {
    if (new RegExp(`\\b${srv}\\b`, 'i').test(combinedContext)) services.push(srv);
  });

  CITY_PATTERNS.forEach(city => {
    if (new RegExp(`\\b${city}\\b`, 'i').test(combinedContext)) locations.push(city);
  });

  const sanitizeList = (arr) => {
    return [...new Set(safeArray(arr).map(x => cleanText(safeText(x))).filter(x => x.length > 1))];
  };

  const finalBrands = sanitizeList(brands);
  const finalOrgs = sanitizeList(organizations);
  const finalProducts = sanitizeList(products);
  const finalServices = sanitizeList(services);
  const finalPeople = sanitizeList(people);
  const finalLocations = sanitizeList(locations);
  const finalEmails = sanitizeList(emails);
  const finalPhones = sanitizeList(phones);
  const finalSocials = sanitizeList(socialProfiles);

  if (finalBrands[0]) knowledgeGraphCandidates.push({ name: finalBrands[0], type: "Brand", source: "Heuristics" });
  finalProducts.slice(0, 3).forEach(p => knowledgeGraphCandidates.push({ name: p, type: "Product", source: "NLP Content Scan" }));
  finalServices.slice(0, 3).forEach(s => knowledgeGraphCandidates.push({ name: s, type: "Service", source: "NLP Content Scan" }));

  const deduplicatedKG = [];
  const seenKGNames = new Set();
  knowledgeGraphCandidates.forEach(cand => {
    const key = cand.name.toLowerCase();
    if (!seenKGNames.has(key)) {
      seenKGNames.add(key);
      deduplicatedKG.push(cand);
    }
  });

  return {
    brands: finalBrands,
    organizations: finalOrgs,
    products: finalProducts,
    services: finalServices,
    people: finalPeople,
    locations: finalLocations,
    emails: finalEmails,
    phones: finalPhones,
    socialProfiles: finalSocials,
    knowledgeGraphCandidates: deduplicatedKG,
    totalEntityCount: finalBrands.length + finalOrgs.length + finalProducts.length + finalServices.length + finalPeople.length + finalLocations.length
  };
}

// =========================================================================
// ========== SECTION 10: DYNAMIC SEO SCORING ENGINE ======================
// =========================================================================
export async function calculateDynamicSeoScore(pageData, loadTimeMs, context = {}) {
  const { robotsData, sitemapData, schemaAudit } = context;
  const metrics = [];

  // 1. Title
  const title = safeText(pageData?.title);
  metrics.push(buildMetric({
    name: "Title Tag",
    raw: title ? (title.length >= 10 && title.length <= 60 ? 8 : 5) : 0,
    max: 8,
    weight: 8,
    reason: !title ? "No title tag detected." : title.length < 10 ? "Title under 10 characters." : title.length > 60 ? "Title exceeds 60 characters." : "Title present and within optimal length.",
    evidence: title ? `Title: "${title}" (${title.length} chars).` : "No <title> element found in the crawled DOM.",
    recommendation: "Write a unique, descriptive title between 10 and 60 characters that includes the page's primary topic."
  }));

  // 2. Meta Description
  const description = safeText(pageData?.metaDescription);
  metrics.push(buildMetric({
    name: "Meta Description",
    raw: description ? (description.length >= 50 && description.length <= 160 ? 7 : 4) : 0,
    max: 7,
    weight: 7,
    reason: !description ? "No meta description detected." : description.length < 50 ? "Description under 50 characters." : description.length > 160 ? "Description exceeds 160 characters." : "Description present and within optimal length.",
    evidence: description ? `Meta description: "${description.slice(0, 120)}${description.length > 120 ? '…' : ''}" (${description.length} chars).` : "No <meta name=\"description\"> tag found.",
    recommendation: "Write a compelling 50-160 character description summarizing the page for search snippets."
  }));

  // 3. Canonical
  const canonical = safeText(pageData?.canonical);
  metrics.push(buildMetric({
    name: "Canonical URL",
    raw: canonical ? 5 : 0,
    max: 5,
    weight: 5,
    reason: canonical ? "Canonical link element is configured." : "No canonical tag found.",
    evidence: canonical ? `Canonical resolves to: ${canonical}` : "No <link rel=\"canonical\"> element in <head>.",
    recommendation: "Add a self-referencing canonical tag to prevent duplicate-content indexing issues."
  }));

  // 4. Indexability (robots meta directive)
  const robotsMeta = safeText(pageData?.robots).toLowerCase();
  const isBlocked = robotsMeta.includes("noindex") || robotsMeta.includes("none");
  metrics.push(buildMetric({
    name: "Indexability",
    raw: isBlocked ? 0 : 6,
    max: 6,
    weight: 6,
    reason: isBlocked ? "Page explicitly blocks indexing via meta robots directive." : "No indexing block detected.",
    evidence: robotsMeta ? `<meta name="robots" content="${robotsMeta}">` : "No robots meta tag present (defaults to indexable).",
    recommendation: "Remove the noindex directive from the meta robots tag if this page should appear in search results."
  }));

  // 5. Headings
  const h1s = safeArray(pageData?.headings?.h1s);
  const h2Count = safeArray(pageData?.headings?.h2s).length;
  const headingRaw = (h1s.length === 1 ? 4 : 0) + (h2Count > 0 ? 3 : 0);
  metrics.push(buildMetric({
    name: "Heading Structure",
    raw: headingRaw,
    max: 7,
    weight: 7,
    reason: h1s.length === 0 ? "No H1 heading found." : h1s.length > 1 ? `${h1s.length} H1 headings found (should be exactly 1).` : h2Count === 0 ? "H1 present but no H2 subheadings found." : "Clean single-H1 hierarchy with supporting H2s.",
    evidence: `H1 count: ${h1s.length}. H2 count: ${h2Count}. H1 text: ${h1s[0] ? `"${h1s[0]}"` : "none"}.`,
    recommendation: "Use exactly one H1 describing the page topic, supported by H2 subheadings that break content into logical sections."
  }));

  // 6. Internal Links
  const internalLinks = safeNumber(pageData?.links?.internal);
  metrics.push(buildMetric({
    name: "Internal Links",
    raw: clamp(internalLinks, 0, 10),
    max: 10,
    weight: 6,
    reason: internalLinks === 0 ? "No internal links detected." : internalLinks < 5 ? "Low internal link count." : "Healthy internal link count.",
    evidence: `${internalLinks} internal link(s) detected across ${Object.keys(safeObject(pageData?.links?.linkMap)).length} unique destination(s).`,
    recommendation: "Add contextual internal links to related pages to distribute authority and aid crawl discovery."
  }));

  // 7. External Links
  const externalLinks = safeNumber(pageData?.links?.external);
  metrics.push(buildMetric({
    name: "External Links",
    raw: externalLinks > 0 ? 3 : 0,
    max: 3,
    weight: 3,
    reason: externalLinks > 0 ? "Outbound authoritative references present." : "No outbound external links detected.",
    evidence: `${externalLinks} external link(s) detected.`,
    recommendation: "Link out to authoritative external sources to support factual claims and build topical credibility."
  }));

  // 8. Broken Links — real HEAD-request evidence, not estimated.
  const brokenLinkData = await sampleBrokenLinks(pageData?.resolvedUrl || "", pageData?.links?.linkMap, 8);
  const brokenRaw = brokenLinkData.checked === 0 ? 4 : clamp(4 - brokenLinkData.broken, 0, 4);
  metrics.push(buildMetric({
    name: "Broken Links",
    raw: brokenRaw,
    max: 4,
    weight: 4,
    reason: brokenLinkData.checked === 0 ? "No internal links available to sample." : brokenLinkData.broken === 0 ? "All sampled internal links resolved successfully." : `${brokenLinkData.broken} of ${brokenLinkData.checked} sampled links returned an error status.`,
    evidence: brokenLinkData.checked > 0 ? `Sampled ${brokenLinkData.checked} internal link(s) via HTTP HEAD. Broken: ${brokenLinkData.broken}.${brokenLinkData.brokenUrls.length ? " Failing URLs: " + brokenLinkData.brokenUrls.map(b => `${b.url} (${b.status || 'no response'})`).join(", ") : ""}` : "No internal links were available for sampling.",
    recommendation: "Fix or remove broken internal links; each returns a client/server error and harms both users and crawl efficiency."
  }));

  // 9. Image ALT coverage
  const images = safeArray(pageData?.images);
  const imagesWithAlt = images.filter(img => safeText(img.alt)).length;
  const altRatio = images.length > 0 ? imagesWithAlt / images.length : 1;
  metrics.push(buildMetric({
    name: "Image ALT Tags",
    raw: Math.round(altRatio * 5),
    max: 5,
    weight: 5,
    reason: images.length === 0 ? "No images found on page." : altRatio === 1 ? "All images have descriptive alt attributes." : `${images.length - imagesWithAlt} of ${images.length} images are missing alt text.`,
    evidence: `${imagesWithAlt}/${images.length} images carry non-empty alt attributes.`,
    recommendation: "Add descriptive, keyword-relevant alt text to every content image for accessibility and image-search visibility."
  }));

  // 10. Structured Data
  const schemaCount = safeArray(schemaAudit?.detectedTypes).length;
  const invalidSchemaCount = safeNumber(schemaAudit?.validation?.invalidBlocks);
  const structuredDataRaw = schemaCount === 0 ? 0 : invalidSchemaCount > 0 ? 5 : 9;
  metrics.push(buildMetric({
    name: "Structured Data",
    raw: structuredDataRaw,
    max: 9,
    weight: 9,
    reason: schemaCount === 0 ? "No JSON-LD, Microdata, or RDFa schemas detected." : invalidSchemaCount > 0 ? "Schema present but some blocks failed validation." : "Valid structured data detected.",
    evidence: `Detected types: ${schemaCount > 0 ? schemaAudit.detectedTypes.join(", ") : "none"}. Invalid JSON-LD blocks: ${invalidSchemaCount}.`,
    recommendation: "Deploy valid JSON-LD structured data (Organization, WebPage, FAQPage, etc.) and fix any malformed blocks."
  }));

  // 11. Sitemap
  metrics.push(buildMetric({
    name: "XML Sitemap", available: sitemapData?.available !== false,
    raw: sitemapData?.found ? 4 : 0,
    max: 4,
    weight: 4,
    reason: sitemapData?.found ? `Sitemap discovered via ${sitemapData.source}.` : "No sitemap.xml found via robots.txt declaration or conventional path.",
    evidence: sitemapData?.found ? `Sitemap URL(s): ${safeArray(sitemapData.urls).join(", ")}` : "Checked robots.txt declaration and /sitemap.xml conventional path — neither resolved.",
    recommendation: "Publish an XML sitemap and reference it in robots.txt to improve crawl discovery and indexation speed."
  }));

  // 12. Robots.txt
  metrics.push(buildMetric({
    name: "Robots.txt", available: robotsData?.available !== false,
    raw: robotsData?.found ? 3 : 0,
    max: 3,
    weight: 3,
    reason: robotsData?.found ? "robots.txt file is published and reachable." : "No robots.txt file found at site root.",
    evidence: robotsData?.found ? `robots.txt declares ${safeArray(robotsData.disallowedPaths).length} disallow rule(s).` : "GET request to /robots.txt did not return a valid file.",
    recommendation: "Publish a robots.txt file at the domain root to explicitly declare crawl permissions."
  }));

  // 13. Performance (real measured load time)
  const latency = safeNumber(loadTimeMs);
  const perfRaw = latency <= 1500 ? 8 : latency <= 3000 ? 5 : 0;
  metrics.push(buildMetric({
    name: "Response Performance",
    raw: perfRaw,
    max: 8,
    weight: 8,
    reason: latency <= 1500 ? "Fast server response time." : latency <= 3000 ? "Moderate response latency." : "Slow response time, likely to hurt Core Web Vitals (LCP).",
    evidence: `Measured crawl-to-render duration: ${latency}ms.`,
    recommendation: "Reduce server response time via caching, CDN delivery, and reducing render-blocking resources."
  }));

  // 14. Mobile Friendly (real viewport meta detection)
  metrics.push(buildMetric({
    name: "Mobile Friendly",
    raw: pageData?.hasResponsiveViewport ? 5 : 0,
    max: 5,
    weight: 5,
    reason: pageData?.hasResponsiveViewport ? "Responsive viewport meta tag detected." : "No responsive viewport meta tag detected.",
    evidence: pageData?.viewport ? `<meta name="viewport" content="${pageData.viewport}">` : "No <meta name=\"viewport\"> tag found in <head>.",
    recommendation: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> to enable responsive mobile rendering."
  }));

  // 15. HTTPS
  const isHttps = safeText(pageData?.resolvedUrl).startsWith("https://");
  metrics.push(buildMetric({
    name: "HTTPS",
    raw: isHttps ? 6 : 0,
    max: 6,
    weight: 6,
    reason: isHttps ? "Site is served over a secure HTTPS connection." : "Site is served over insecure HTTP.",
    evidence: `Resolved URL scheme: ${safeText(pageData?.resolvedUrl).split("://")[0] || "unknown"}.`,
    recommendation: "Migrate to HTTPS with a valid TLS certificate; browsers and search engines penalize insecure HTTP pages."
  }));

  // 16. OpenGraph
  const hasOg = Boolean(pageData?.openGraph?.title && pageData?.openGraph?.description);
  metrics.push(buildMetric({
    name: "OpenGraph Tags",
    raw: hasOg ? 2 : 0,
    max: 2,
    weight: 2,
    reason: hasOg ? "OpenGraph title and description present." : "OpenGraph tags missing or incomplete.",
    evidence: `og:title="${safeText(pageData?.openGraph?.title, 'missing')}", og:description="${safeText(pageData?.openGraph?.description, 'missing').slice(0, 60)}".`,
    recommendation: "Add og:title, og:description, and og:image meta tags to control social-share previews."
  }));

  // 17. Twitter Cards
  const hasTwitter = Boolean(pageData?.twitterCards?.card);
  metrics.push(buildMetric({
    name: "Twitter Card Tags",
    raw: hasTwitter ? 1 : 0,
    max: 1,
    weight: 1,
    reason: hasTwitter ? "Twitter card meta tag present." : "No Twitter card meta tag found.",
    evidence: hasTwitter ? `twitter:card="${pageData.twitterCards.card}"` : "No <meta name=\"twitter:card\"> tag found.",
    recommendation: "Add a twitter:card meta tag (summary_large_image recommended) for richer Twitter/X sharing previews."
  }));

  // 18. Content Quality (word count, real measured)
  const words = safeNumber(pageData?.wordCount);
  const contentRaw = words >= 900 ? 5 : words >= 600 ? 4 : words >= 300 ? 2 : 0;
  metrics.push(buildMetric({
    name: "Content Depth",
    raw: contentRaw,
    max: 5,
    weight: 5,
    reason: words < 300 ? "Thin content body." : words < 600 ? "Below-average content depth." : words < 900 ? "Adequate content depth." : "Strong content depth.",
    evidence: `Measured visible body word count: ${words}.`,
    recommendation: "Expand thin sections with substantive, non-redundant content — aim for 900+ words on cornerstone pages."
  }));

  // 19. Keyword Coverage (on-page self-consistency: do the page's own top
  // tokenized keywords actually appear in its title/H1?)
  const topKeywords = tokenizeKeywords(pageData?.visibleText, pageData?.language).slice(0, 8);
  const titleH1Lower = `${title} ${h1s[0] || ""}`.toLowerCase();
  const keywordsInTitleOrH1 = topKeywords.filter(k => titleH1Lower.includes(k));
  const keywordRatio = topKeywords.length > 0 ? keywordsInTitleOrH1.length / topKeywords.length : 0;
  metrics.push(buildMetric({
    name: "Keyword Coverage",
    raw: Math.round(keywordRatio * 3),
    max: 3,
    weight: 3,
    reason: topKeywords.length === 0 ? "No dominant keywords could be extracted from body content." : keywordRatio >= 0.5 ? "Title/H1 align well with the page's dominant extracted keywords." : "Title/H1 poorly reflect the page's own dominant content keywords.",
    evidence: `Top extracted keywords: ${topKeywords.join(", ") || "none"}. Present in title/H1: ${keywordsInTitleOrH1.join(", ") || "none"}.`,
    recommendation: "Align the title and H1 with the terms that actually dominate the page's body content."
  }));

  // 20. Semantic Relevance (entity density: entities per 100 words)
  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount);
  const entityDensity = words > 0 ? (entityCount / words) * 100 : 0;
  metrics.push(buildMetric({
    name: "Semantic Relevance",
    raw: entityDensity >= 1.5 ? 3 : entityDensity >= 0.5 ? 2 : 0,
    max: 3,
    weight: 3,
    reason: entityDensity >= 1.5 ? "Strong named-entity density relative to content length." : entityDensity >= 0.5 ? "Moderate entity density." : "Low entity density — content may read as generic.",
    evidence: `${entityCount} distinct entities detected across ${words} words (${entityDensity.toFixed(2)} entities per 100 words).`,
    recommendation: "Reference more specific named entities (brands, people, places, products) relevant to the topic."
  }));

  const result = aggregateMetrics(metrics);

  // Backward-compatible fields for the existing frontend/payload contract.
  return {
    ...result,
    deductions: metrics.filter(m => m.passed === false).map(m => ({
      factor: m.metric,
      penalty: m.expectedImprovement,
      reason: m.reason
    })),
    brokenLinkSample: brokenLinkData
  };
}
export function calculateContentQualityScore(pageData, $) {
  const metrics = [];
  const words = safeNumber(pageData?.wordCount);
  const text = safeText(pageData?.visibleText);

  metrics.push(buildMetric({
    name: "Content Depth", raw: words >= 1200 ? 20 : words >= 600 ? 12 : words >= 300 ? 5 : 0, max: 20, weight: 20,
    reason: words < 300 ? "Thin content." : words < 600 ? "Below-average depth." : words < 1200 ? "Adequate depth." : "Strong depth.",
    evidence: `Measured word count: ${words}.`,
    recommendation: "Expand thin sections with substantive, non-redundant content."
  }));

  const readability = calculateReadability(text, pageData?.language);
  metrics.push(buildMetric({
    name: "Readability", available: readability.available, raw: readability.fleschScore >= 50 ? 15 : readability.fleschScore >= 30 ? 8 : 0, max: 15, weight: 15,
    reason: readability.available ? `English Flesch estimate: ${readability.fleschScore} (${readability.label})${readability.languageAssumed ? "; language assumed from Latin text" : ""}.` : readability.label,
    evidence: readability.available ? `Avg ${readability.avgWordsPerSentence} words/sentence, ${readability.avgSyllablesPerWord} syllables/word.` : "English syllable formula is inapplicable or text is missing; excluded from score.",
    recommendation: "Shorten sentences and use simpler vocabulary to improve readability."
  }));

  const h1Count = safeArray(pageData?.headings?.h1s).length;
  const h2Count = safeArray(pageData?.headings?.h2s).length;
  metrics.push(buildMetric({
    name: "Heading Structure", raw: (h1Count === 1 ? 8 : 0) + (h2Count > 0 ? 7 : 0), max: 15, weight: 15,
    reason: h1Count !== 1 ? `${h1Count} H1 heading(s) found (should be exactly 1).` : h2Count === 0 ? "No H2 subheadings found." : "Clean heading hierarchy.",
    evidence: `H1 count: ${h1Count}. H2 count: ${h2Count}.`,
    recommendation: "Use exactly one H1, supported by logically structured H2 subheadings."
  }));

  const duplication = detectInternalDuplication($);
  metrics.push(buildMetric({
    name: "Content Uniqueness (Page-Internal)", raw: duplication.duplicateBlockCount === 0 ? 15 : clamp(15 - duplication.duplicateBlockCount * 3, 0, 15), max: 15, weight: 15,
    reason: duplication.duplicateBlockCount === 0 ? "No internally duplicated paragraph blocks detected." : `${duplication.duplicateBlockCount} duplicated paragraph block(s) detected within this page.`,
    evidence: `${duplication.scopeNote}`,
    recommendation: "Remove or rewrite repeated paragraph blocks within the page."
  }));

  const topKeywords = tokenizeKeywords(text).slice(0, 5);
  const stuffing = detectKeywordStuffing(text, topKeywords);
  metrics.push(buildMetric({
    name: "Keyword Density Health", raw: stuffing.stuffingDetected ? 0 : 10, max: 10, weight: 10,
    reason: stuffing.stuffingDetected ? `Unnaturally high density for: ${stuffing.stuffedKeywords.join(", ")}.` : "Keyword usage density is within natural range.",
    evidence: stuffing.densities.map(d => `"${d.keyword}": ${d.density}%`).join(", ") || "No dominant keywords extracted.",
    recommendation: "Reduce repetition of over-used keywords; vary phrasing naturally."
  }));

  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount);
  const entityDensity = words > 0 ? (entityCount / words) * 100 : 0;
  metrics.push(buildMetric({
    name: "Entity Usage", raw: entityDensity >= 1.5 ? 10 : entityDensity >= 0.5 ? 5 : 0, max: 10, weight: 10,
    reason: entityDensity >= 1.5 ? "Strong named-entity usage." : entityDensity >= 0.5 ? "Moderate entity usage." : "Low entity usage.",
    evidence: `${entityCount} entities across ${words} words (${entityDensity.toFixed(2)} per 100 words).`,
    recommendation: "Reference more specific named entities relevant to the topic."
  }));

  const listCount = $("ul, ol").length;
  const tableCount = $("table").length;
  const mediaCount = $("img, video, iframe").length;
  metrics.push(buildMetric({
    name: "Rich Media & Structure Usage", raw: (listCount > 0 ? 5 : 0) + (tableCount > 0 ? 3 : 0) + (mediaCount > 0 ? 2 : 0), max: 10, weight: 10,
    reason: `Lists: ${listCount}, tables: ${tableCount}, media elements: ${mediaCount}.`,
    evidence: `Detected ${listCount} list(s), ${tableCount} table(s), ${mediaCount} media element(s) in the DOM.`,
    recommendation: "Incorporate lists, tables, or media to break up long-form text and aid scannability."
  }));

  const result = aggregateMetrics(metrics);
  return { ...result, readability, duplication, keywordStuffing: stuffing };
}
export function calculateSemanticSeoScore(pageData, clusters, coveragePercent) {
  const metrics = [];

  metrics.push(buildMetric({
    name: "Topic/Intent Coverage", available: false, raw: Math.round((coveragePercent / 100) * 30), max: 30, weight: 30,
    reason: `Covers ${safeArray(clusters).filter(c => c.status === "Active").length} of ${safeArray(clusters).length} intent clusters.`,
    evidence: `Measured coverage: ${coveragePercent}%. Active clusters: ${safeArray(clusters).filter(c => c.status === "Active").map(c => c.name).join(", ") || "none"}.`,
    recommendation: "Add content addressing missing intent clusters (informational, commercial, transactional, trust, authority)."
  }));

  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount);
  metrics.push(buildMetric({
    name: "Entity Coverage", raw: entityCount >= 15 ? 25 : entityCount >= 8 ? 15 : entityCount > 0 ? 5 : 0, max: 25, weight: 25,
    reason: entityCount >= 15 ? "Rich entity coverage supports semantic grounding." : entityCount >= 8 ? "Moderate entity coverage." : "Low entity coverage.",
    evidence: `${entityCount} distinct entities detected (${safeNumber(pageData?.entityDetails?.verifiedEntityCount)} declared in structured data; not independently verified).`,
    recommendation: "Reference more specific brands, products, people, and organizations relevant to the topic."
  }));

  const verifiedRatio = entityCount > 0 ? safeNumber(pageData?.entityDetails?.verifiedEntityCount) / entityCount : 0;
  metrics.push(buildMetric({
    name: "Structured Entity Declarations", raw: Math.round(verifiedRatio * 20), max: 20, weight: 20,
    reason: verifiedRatio >= 0.5 ? "Most detected entities are declared in structured data; not independently verified." : "Most detected entities are unverified pattern matches rather than structured data.",
    evidence: `${safeNumber(pageData?.entityDetails?.verifiedEntityCount)} verified / ${entityCount} total entities.`,
    recommendation: "Add JSON-LD declaring key entities (Organization, Person, Product) so they're machine-verifiable rather than inferred."
  }));

  const missingClusters = safeArray(clusters).filter(c => c.status === "Missing");
  metrics.push(buildMetric({
    name: "Topical Cluster Completeness", available: false, raw: missingClusters.length === 0 ? 15 : clamp(15 - missingClusters.length * 4, 0, 15), max: 15, weight: 15,
    reason: missingClusters.length === 0 ? "All tracked intent clusters have coverage." : `Missing coverage for: ${missingClusters.map(c => c.name).join(", ")}.`,
    evidence: `${missingClusters.length} of ${safeArray(clusters).length} tracked clusters show zero matched signals.`,
    recommendation: "Add subheadings or sections explicitly addressing the missing topical clusters."
  }));

  const h2h3Count = safeArray(pageData?.headings?.h2s).length + safeArray(pageData?.headings?.h3s).length;
  metrics.push(buildMetric({
    name: "Subtopic Structural Signals", raw: h2h3Count >= 6 ? 10 : h2h3Count >= 3 ? 5 : 0, max: 10, weight: 10,
    reason: h2h3Count >= 6 ? "Well-segmented subtopic structure." : h2h3Count >= 3 ? "Basic subtopic segmentation." : "Little to no subtopic segmentation.",
    evidence: `${h2h3Count} combined H2/H3 heading(s) detected.`,
    recommendation: "Break the topic into clearly labeled subtopics using H2/H3 headings."
  }));

  return aggregateMetrics(metrics);
}
// =========================================================================
// ========== SECTION 11: DYNAMIC AEO SIMULATION ENGINE ====================
// =========================================================================

export function calculateDynamicAeoScore(pageData, docVisibleText) {
  const text = safeText(docVisibleText).toLowerCase();
  const metrics = [];
  const lexical = lexicalSignals(pageData?.language, text);
  const englishCalibration = languageProfile(pageData?.language, text).base === "en" && languageProfile(pageData?.language, text).latinShare >= 0.95;
  const observedAnswers = safeArray(pageData?.contentEvidence?.answers);

  const hasFAQ = safeArray(pageData?.schema?.detectedTypes).some(t => String(t).toLowerCase() === "faqpage");
  metrics.push(buildMetric({
    name: "FAQ Schema", available: hasFAQ,
    raw: hasFAQ ? 15 : 0,
    max: 15,
    weight: 15,
    reason: hasFAQ ? "FAQPage structured data detected." : "No FAQPage schema detected.",
    evidence: hasFAQ ? "FAQPage JSON-LD block present in page markup." : "No FAQPage entry in detected schema types.",
    recommendation: "Add FAQPage JSON-LD with real question/answer pairs relevant to the page's topic."
  }));

  const matchedQuestions = lexical.questions;
  const hasQABlock = observedAnswers.some(x => x.question && x.answerObserved);
  metrics.push(buildMetric({
    name: "Question/Answer Blocks", available: observedAnswers.some(x => x.question),
    raw: hasQABlock ? Math.min(12, 6 + matchedQuestions.length * 2) : 0,
    max: 12,
    weight: 12,
    reason: hasQABlock ? "Question-style phrasing detected in visible content." : "No question/answer phrasing patterns detected.",
    evidence: matchedQuestions.length > 0 ? `Matched question patterns: ${matchedQuestions.join(", ")}.` : "No question phrase matched in the supported language dictionary.",
    recommendation: "Phrase key sections as direct questions followed by concise answers, mirroring how users query AI assistants."
  }));

  const matchedDefinitions = lexical.definitions;
  metrics.push(buildMetric({
    name: "Definitional Content", available: matchedDefinitions.length > 0,
    raw: matchedDefinitions.length > 0 ? 10 : 0,
    max: 10,
    weight: 10,
    reason: matchedDefinitions.length > 0 ? "Definitional phrasing detected." : "No definitional phrasing detected.",
    evidence: matchedDefinitions.length > 0 ? `Matched definitional phrases: ${matchedDefinitions.join(", ")}.` : "No definition phrase matched in the supported language dictionary.",
    recommendation: "Open key sections with a clear one-sentence definition of the core concept being discussed."
  }));

  const listItemsCount = safeNumber(pageData?.listItemsCount);
  metrics.push(buildMetric({
    name: "List Formatting", available: listItemsCount > 0,
    raw: listItemsCount > 5 ? 8 : listItemsCount > 0 ? 4 : 0,
    max: 8,
    weight: 8,
    reason: listItemsCount > 5 ? "Substantial list-based formatting detected." : listItemsCount > 0 ? "Minimal list formatting detected." : "No list elements detected.",
    evidence: `${listItemsCount} <li> element(s) detected in the crawled HTML.`,
    recommendation: "Break stepwise or enumerable information into <ul>/<ol> lists — LLMs favor extractable list structures."
  }));

  const tableRowsCount = safeNumber(pageData?.tableRowsCount);
  metrics.push(buildMetric({
    name: "Table Formatting", available: tableRowsCount > 0,
    raw: tableRowsCount > 0 ? 8 : 0,
    max: 8,
    weight: 8,
    reason: tableRowsCount > 0 ? "Tabular data detected." : "No table elements detected.",
    evidence: `${tableRowsCount} <tr> row(s) detected in the crawled HTML.`,
    recommendation: "Present comparisons, specs, or structured data in an HTML <table> — highly extractable for AI answer engines."
  }));

  const hasHowTo = safeArray(pageData?.schema?.detectedTypes).some(t => String(t).toLowerCase() === "howto");
  metrics.push(buildMetric({
    name: "HowTo Schema", available: hasHowTo,
    raw: hasHowTo ? 12 : 0,
    max: 12,
    weight: 12,
    reason: hasHowTo ? "HowTo structured data detected." : "No HowTo schema detected.",
    evidence: hasHowTo ? "HowTo JSON-LD block present in page markup." : "No HowTo entry in detected schema types.",
    recommendation: "Add HowTo JSON-LD for any step-by-step process described on the page."
  }));

  const words = safeNumber(pageData?.wordCount);
  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount);
  const entityDensity = words > 0 ? (entityCount / words) * 100 : 0;
  metrics.push(buildMetric({
    name: "Entity Density",
    raw: entityDensity >= 1.5 ? 10 : entityDensity >= 0.5 ? 5 : 0,
    max: 10,
    weight: 10,
    reason: entityDensity >= 1.5 ? "High entity density supports knowledge-graph grounding." : entityDensity >= 0.5 ? "Moderate entity density." : "Low entity density.",
    evidence: `${entityCount} entities across ${words} words (${entityDensity.toFixed(2)} per 100 words).`,
    recommendation: "Reference more specific named entities so AI engines can ground answers in verifiable facts."
  }));

  const hasCleanHeading = safeArray(pageData?.headings?.h1s).length > 0 && safeArray(pageData?.headings?.h2s).length > 0;
  const hasValidDescription = safeText(pageData?.metaDescription).length > 60;
  const structuredAnswersRaw = (hasCleanHeading ? 4 : 0) + (hasValidDescription ? 4 : 0);
  metrics.push(buildMetric({
    name: "Structured Answer Framing",
    raw: structuredAnswersRaw,
    max: 8,
    weight: 8,
    reason: structuredAnswersRaw === 8 ? "Clean heading hierarchy and a substantive meta description both present." : structuredAnswersRaw > 0 ? "Partial structural framing present." : "No structural framing signals detected.",
    evidence: `Clean H1/H2 hierarchy: ${hasCleanHeading}. Meta description over 60 chars: ${hasValidDescription}.`,
    recommendation: "Pair a clear heading hierarchy with a substantive meta description so engines can frame a direct snippet."
  }));

  const hasDirectAnswer = observedAnswers.some(x => x.question && x.answerObserved);
  metrics.push(buildMetric({
    name: "Direct Answer Blocks", available: observedAnswers.some(x => x.question),
    raw: hasDirectAnswer ? 10 : 0,
    max: 10,
    weight: 10,
    reason: hasDirectAnswer ? "Question heading immediately followed by an observed paragraph, list or table." : "No adjacent question/answer block observed.",
    evidence: hasDirectAnswer ? observedAnswers.filter(x => x.question && x.answerObserved).slice(0,3).map(x => `${x.heading}: ${x.excerpt}`).join(" | ") : "Checked adjacent H2/H3 answer structures; wrapper-based answers may be missed.",
    recommendation: "Follow each question-style heading immediately with a 1-3 sentence direct answer before elaborating."
  }));

  const sentenceCount = text.split(/[.!?؟۔。！？]+/u).filter(Boolean).length || 1;
  const avgSentenceLength = words / sentenceCount;
  const answerLengthRaw = (avgSentenceLength >= 12 && avgSentenceLength <= 22) ? 5 : (avgSentenceLength < 12 || (avgSentenceLength > 22 && avgSentenceLength <= 35)) ? 3 : 0;
  metrics.push(buildMetric({
    name: "Answer Length Calibration", available: englishCalibration,
    raw: answerLengthRaw,
    max: 5,
    weight: 5,
    reason: answerLengthRaw === 5 ? "Average sentence length is within the optimal extractable range." : answerLengthRaw === 3 ? "Sentence length is workable but not optimal." : "Sentence length is too long for clean extraction.",
    evidence: `Measured average sentence length: ${avgSentenceLength.toFixed(1)} words across ${sentenceCount} sentence(s).`,
    recommendation: "Target 12-22 word average sentence length for maximum extractability by answer engines."
  }));

  const jsonLdCount = safeArray(pageData?.schema?.detectedTypes).length;
  metrics.push(buildMetric({
    name: "LLM-Friendly Formatting",
    raw: jsonLdCount > 0 ? 2 : 0,
    max: 2,
    weight: 2,
    reason: jsonLdCount > 0 ? "Structured data present, aiding machine parsing." : "No structured data present to aid machine parsing.",
    evidence: `${jsonLdCount} structured data type(s) detected.`,
    recommendation: "Add any relevant schema.org JSON-LD type to help language models parse page intent."
  }));

  const result = aggregateMetrics(metrics);
  const readabilityScore = !englishCalibration ? null : avgSentenceLength >= 12 && avgSentenceLength <= 22 ? 100 : avgSentenceLength < 12 ? 80 : avgSentenceLength > 35 ? 30 : 60;

  // Named profiles are illustrative weightings, never measured engine output.
  const faqsWeight = metrics.find(m => m.metric === "FAQ Schema")?.contribution || 0;
  const howToWeight = metrics.find(m => m.metric === "HowTo Schema")?.contribution || 0;
  const tableWeight = metrics.find(m => m.metric === "Table Formatting")?.contribution || 0;
  const directAnswerWeight = metrics.find(m => m.metric === "Direct Answer Blocks")?.contribution || 0;

  const chatGptCitationProbability = clamp(Math.round((result.score * 0.40) + ((readabilityScore ?? result.score) * 0.30) + (faqsWeight * 2)), 10, 99);
  const geminiCitationProbability = clamp(Math.round((result.score * 0.35) + (tableWeight * 2) + ((readabilityScore ?? result.score) * 0.30)), 10, 99);
  const perplexityCitationProbability = clamp(Math.round((result.score * 0.45) + (directAnswerWeight * 1.5) + ((readabilityScore ?? result.score) * 0.20)), 10, 99);
  const claudeCitationProbability = clamp(Math.round((result.score * 0.30) + ((readabilityScore ?? result.score) * 0.50) + (howToWeight * 1.5)), 10, 99);
  const observedProfile = {
    url: pageData.resolvedUrl,
    answers: observedAnswers.filter(answer => answer.question && answer.answerObserved).length,
    schemaTypes: safeArray(pageData?.schema?.detectedTypes).join(', ') || 'none',
    tableRows: tableRowsCount,
    englishCalibration
  };
  const profile = score => ({ score, basis: 'heuristic', code: 'profileEvidence', params: observedProfile,
    reasoning: `${observedProfile.url}: ${observedProfile.answers} adjacent question/answer block(s), ${tableRowsCount} table row(s), declared schema types: ${observedProfile.schemaTypes}. English sentence calibration: ${englishCalibration ? 'available' : 'unavailable'}. Illustrative weighting only; no engine response or citation was measured.` });

  return {
    aeoScore: result.score,
    status: result.status,
    metrics: result.metrics,
    passedMetrics: result.passedMetrics,
    failedMetrics: result.failedMetrics,
    totalExpectedImprovement: result.totalExpectedImprovement,
    readabilityScore,
    avgSentenceLength,
    structuralAeoMetrics: {
      hasFAQ, hasHowTo, matchesDefinition: matchedDefinitions.length > 0, hasDirectAnswer,
      listItemsCount, tableRowsCount, jsonLdCount
    },
    methodology: "Uncalibrated structural heuristics. Optional FAQ/HowTo, lists and tables are not failed when absent; English sentence calibration is excluded for other languages.",
    simulations: {
      chatgpt: profile(chatGptCitationProbability),
      gemini: profile(geminiCitationProbability),
      perplexity: profile(perplexityCitationProbability),
      claude: profile(claudeCitationProbability)
    }
  };
}

// =========================================================================
// ========== SECTION 12: DYNAMIC EEAT AUDIT ENGINE =======================
// =========================================================================

export function analyzeEEATAdvanced($, bodyText, pageData) {
  const text = safeText(bodyText).toLowerCase();
  const metrics = [];
  const evidence = pageData.trustEvidence || observeTrustEvidence($, pageData);

  const hasAuthor = Boolean(evidence.namedAuthor);
  metrics.push(buildMetric({
    name: "Author Attribution", available: evidence.authored || hasAuthor,
    raw: hasAuthor ? 15 : 0, max: 15, weight: 15,
    reason: hasAuthor ? "Author metadata or byline detected." : "No author attribution found.",
    evidence: hasAuthor ? `Author: ${safeText(pageData?.author, "detected via meta/rel/itemprop attribute")}.` : "No <meta name=\"author\">, [rel=author], or [itemprop=author] element found.",
    recommendation: "Add a named author with a byline and, ideally, a linked author bio page."
  }));

  const hasAbout = evidence.roleLinks.about.length > 0;
  const hasContact = evidence.roleLinks.contact.length > 0;
  const hasPrivacy = evidence.roleLinks.privacy.length > 0;
  const hasTerms = evidence.roleLinks.terms.length > 0;

  metrics.push(buildMetric({
    name: "About Page", available: evidence.organization || hasAbout,
    raw: hasAbout ? 10 : 0, max: 10, weight: 10,
    reason: hasAbout ? "About/organizational profile link detected." : "No About Us section linked from this page.",
    evidence: `Supported multilingual about-link label/path scan: ${hasAbout ? "match found" : "no match"}.`,
    recommendation: "Link a dedicated About Us page describing the organization, its people, and its mission."
  }));

  metrics.push(buildMetric({
    name: "Contact Page", available: evidence.organization || hasContact,
    raw: hasContact ? 10 : 0, max: 10, weight: 10,
    reason: hasContact ? "Contact/support link detected." : "No Contact Us path found.",
    evidence: `Supported multilingual contact-link label/path scan: ${hasContact ? "match found" : "no match"}.`,
    recommendation: "Link a Contact page with a real business email, phone number, or support channel."
  }));

  metrics.push(buildMetric({
    name: "Privacy Policy", available: hasPrivacy,
    raw: hasPrivacy ? 10 : 0, max: 10, weight: 10,
    reason: hasPrivacy ? "Privacy Policy link detected." : "No Privacy Policy found.",
    evidence: `Supported multilingual privacy-link label/path scan: ${hasPrivacy ? "match found" : "no match"}.`,
    recommendation: "Publish and link a Privacy Policy page — describing actual data handling; legal applicability requires a separate review."
  }));

  metrics.push(buildMetric({
    name: "Terms of Service", available: hasTerms,
    raw: hasTerms ? 10 : 0, max: 10, weight: 10,
    reason: hasTerms ? "Terms of Service link detected." : "No Terms of Service found.",
    evidence: `Supported multilingual terms-link label/path scan: ${hasTerms ? "match found" : "no match"}.`,
    recommendation: "Publish and link a Terms of Service page defining usage rules and liability."
  }));

  const organizationDetected = evidence.organization;
  metrics.push(buildMetric({
    name: "Organization Schema", available: organizationDetected,
    raw: organizationDetected ? 10 : 0, max: 10, weight: 10,
    reason: organizationDetected ? "Organization structured data detected." : "No Organization JSON-LD schema detected.",
    evidence: organizationDetected ? "Organization type present in detected schema types." : "No Organization entry in detected schema types.",
    recommendation: "Add Organization JSON-LD with name, logo, url, and sameAs social profile links."
  }));

  const externalRefLinksCount = evidence.externalLinks.length;
  metrics.push(buildMetric({
    name: "External Link Observations", available: externalRefLinksCount > 0,
    raw: clamp(externalRefLinksCount, 0, 3) * 3.33,
    max: 10, weight: 10,
    reason: externalRefLinksCount > 2 ? "Outbound references to external platforms present." : "Low outbound citation volume.",
    evidence: `${externalRefLinksCount} outbound external link(s) detected.`,
    recommendation: "Cite authoritative external sources to support factual claims."
  }));

  const credentialTerms = ["certified", "certificate", "ph.d", "doctor", "bachelor", "master of", "diploma", "accredited"];
  const matchedCredentials = credentialTerms.filter(term => includesTerm(text,term));
  metrics.push(buildMetric({
    name: "Credentials & Expertise Signals", available: matchedCredentials.length > 0,
    raw: matchedCredentials.length > 0 ? 10 : 0, max: 10, weight: 10,
    reason: matchedCredentials.length > 0 ? "Credential wording observed; qualifications are unverified." : "No credential terms detected in visible text.",
    evidence: matchedCredentials.length > 0 ? `Matched terms: ${matchedCredentials.join(", ")}.` : "No 'certified/accredited/Ph.D.' style terms found.",
    recommendation: "State relevant certifications, degrees, or professional experience where applicable."
  }));

  const yearsInBusinessTerms = ["founded in", "established in", "years in business", "est. 19", "est. 20", "years of experience", "celebrating our"];
  const matchedYears = yearsInBusinessTerms.filter(term => includesTerm(text,term));
  metrics.push(buildMetric({
    name: "Business Longevity Signals", available: matchedYears.length > 0,
    raw: matchedYears.length > 0 ? 5 : 0, max: 5, weight: 5,
    reason: matchedYears.length > 0 ? "Business tenure wording observed; claim is unverified." : "No business tenure signals detected.",
    evidence: matchedYears.length > 0 ? `Matched phrases: ${matchedYears.join(", ")}.` : "No 'founded in/established in/years in business' phrasing found.",
    recommendation: "Mention founding year or years of operating experience to reinforce established credibility."
  }));

  const isHttps = pageData?.resolvedUrl ? pageData.resolvedUrl.startsWith("https://") : false;
  metrics.push(buildMetric({
    name: "HTTPS Security",
    raw: isHttps ? 5 : 0, max: 5, weight: 5,
    reason: isHttps ? "HTTPS URL observed; certificate validity is not inferred from markup." : "Page served over insecure HTTP.",
    evidence: `Resolved URL scheme: ${safeText(pageData?.resolvedUrl).split("://")[0] || "unknown"}.`,
    recommendation: "Serve the page over HTTPS with a valid TLS certificate."
  }));

  metrics.push(buildMetric({
    name: "Content Freshness Timestamp", available: evidence.authored || Boolean(pageData?.modifiedDate),
    raw: pageData?.modifiedDate ? 5 : 0, max: 5, weight: 5,
    reason: pageData?.modifiedDate ? "Last-modified timestamp detected." : "No last-modified timestamp detected.",
    evidence: pageData?.modifiedDate ? `Last modified: ${pageData.modifiedDate}.` : "No article:modified_time meta tag or dateModified schema property found.",
    recommendation: "Expose a dateModified value via meta tags or Article/BlogPosting schema to signal freshness."
  }));

  const result = aggregateMetrics(metrics);

  return {
    score: result.score,
    status: result.score === null ? "Insufficient applicable evidence" : "On-page signals only; authority not independently verified",
    scope: evidence.scope,
    independentlyVerified: false,
    evidenceCoverage: {assessedMetrics:result.metrics.filter(m => m.weight > 0).length,totalMetrics:result.metrics.length},
    metrics: result.metrics,
    passedMetrics: result.passedMetrics,
    failedMetrics: result.failedMetrics,
    totalExpectedImprovement: result.totalExpectedImprovement,
    // Backward-compatible fields for the existing frontend contract.
    factors: result.metrics.filter(m => m.passed).map(m => m.reason),
    issues: result.metrics.filter(m => m.passed === false).map(m => m.reason),
    auditMetrics: {
      hasAuthor, hasAbout, hasContact, hasPrivacy, hasTerms,
      organizationDetected, externalRefLinksCount,
      matchesCredentials: matchedCredentials.length > 0,
      matchesYears: matchedYears.length > 0,
      isHttps
    }
  };
}

// =========================================================================
// ========== SECTION 13: DYNAMIC AUTHORITY & TRUST AUDIT ENGINE ===========
// =========================================================================

export function calculateDynamicAuthority(pageData) {
  const metrics = [];

  const coveredClusters = pageData?.topicalAuthority?.clusters?.filter(c => c.status === "Active") || [];
  const clusterCoveragePercent = safeNumber(pageData?.topicalAuthority?.coveragePercent);
  metrics.push(buildMetric({
    name: "Topical Intent Coverage", available: false,
    raw: Math.round((clusterCoveragePercent / 100) * 25), max: 25, weight: 25,
    reason: clusterCoveragePercent > 0 ? `Covers ${coveredClusters.length} of ${safeArray(pageData?.topicalAuthority?.clusters).length} intent clusters.` : "No intent clusters (informational/commercial/transactional/trust) covered.",
    evidence: `Measured intent cluster coverage: ${clusterCoveragePercent}%.`,
    recommendation: "Add subheadings addressing informational, commercial, and transactional user intent for this topic."
  }));

  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount || pageData?.entities?.length);
  metrics.push(buildMetric({
    name: "Entity Representation",
    raw: entityCount > 15 ? 15 : entityCount > 5 ? 8 : 0, max: 15, weight: 15,
    reason: entityCount > 15 ? "High named-entity representation." : entityCount > 5 ? "Moderate entity representation." : "Low entity representation.",
    evidence: `${entityCount} distinct candidate/declared entities detected.`,
    recommendation: "Reference more specific brands, products, people, or locations relevant to the topic."
  }));

  const internalLinks = safeNumber(pageData?.links?.internal || pageData?.internalLinks);
  metrics.push(buildMetric({
    name: "Internal Link Authority Flow",
    raw: internalLinks > 10 ? 15 : internalLinks > 2 ? 8 : 0, max: 15, weight: 15,
    reason: internalLinks > 10 ? "Robust internal link profile." : internalLinks > 2 ? "Standard internal link connectivity." : "Weak internal link connectivity.",
    evidence: `${internalLinks} internal link(s) detected on this page.`,
    recommendation: "Add internal links to related guides or transactional pages to distribute authority."
  }));

  const schemasCount = safeNumber(pageData?.schema?.schemaCount || pageData?.schemaCount);
  metrics.push(buildMetric({
    name: "Structured Data Depth",
    raw: schemasCount >= 3 ? 15 : schemasCount > 0 ? 8 : 0, max: 15, weight: 15,
    reason: schemasCount >= 3 ? "Comprehensive multi-schema structured data." : schemasCount > 0 ? "Basic structured data present." : "No structured data present.",
    evidence: `${schemasCount} distinct schema type(s) detected.`,
    recommendation: "Deploy additional relevant schemas (WebSite, FAQPage, Organization, BreadcrumbList)."
  }));

  const brand = safeText(pageData?.competitor?.winner || pageData?.title);
  const isGenericTitle = brand.toLowerCase().includes("home") || brand.toLowerCase().includes("brand authority") || !brand;
  metrics.push(buildMetric({
    name: "Distinct Brand Identity",
    raw: !isGenericTitle ? 15 : 0, max: 15, weight: 15,
    reason: !isGenericTitle ? "Distinct, non-generic brand identity established in title." : "Title reads as generic rather than brand-distinct.",
    evidence: `Extracted title/brand text: "${brand || 'none'}".`,
    recommendation: "Refine the title tag to clearly reflect a unique brand or product identity, not a generic label."
  }));

  const words = safeNumber(pageData?.wordCount);
  metrics.push(buildMetric({
    name: "Content Depth for Authority",
    raw: words >= 1200 ? 15 : words >= 600 ? 8 : 0, max: 15, weight: 15,
    reason: words >= 1200 ? "Substantial content depth supports authority signals." : words >= 600 ? "Moderate content depth." : "Thin content undermines authority signals.",
    evidence: `Measured word count: ${words}.`,
    recommendation: "Expand coverage depth — authoritative pages typically exceed 1,200 words on cornerstone topics."
  }));

  const result = aggregateMetrics(metrics);

  return {
    authorityScore: result.score,
    status: result.score >= 80 ? "Topical Leader" : result.score >= 50 ? "Competitor" : "Emerging Voice",
    metrics: result.metrics,
    passedMetrics: result.passedMetrics,
    failedMetrics: result.failedMetrics,
    totalExpectedImprovement: result.totalExpectedImprovement,
    factors: result.metrics.filter(m => m.passed).map(m => m.reason),
    suggestions: result.metrics.filter(m => m.passed === false).map(m => m.recommendation)
  };
}

export function scanDynamicTrustSignals($, html, url, pageData) {
  const text = $('body').text().toLowerCase();
  const metrics = [];
  const evidence = pageData.trustEvidence || observeTrustEvidence($, pageData);

  const isHttps = url.startsWith("https://");
  metrics.push(buildMetric({
    name: "HTTPS Security",
    raw: isHttps ? 20 : 0, max: 20, weight: 20,
    reason: isHttps ? "HTTPS URL observed; markup alone does not validate a certificate." : "Page served over insecure HTTP.",
    evidence: `URL scheme: ${url.split("://")[0] || "unknown"}.`,
    recommendation: "Serve the page over HTTPS with a valid TLS certificate."
  }));

  const hasContact = evidence.contact.emails.length > 0 || evidence.contact.phones.length > 0;
  metrics.push(buildMetric({
    name: "Direct Contact Methods", available: evidence.organization || hasContact,
    raw: hasContact ? 15 : 0, max: 15, weight: 15,
    reason: hasContact ? "Email or phone contact detected in page content." : "No email or phone contact detected.",
    evidence: `mailto links: ${evidence.contact.emails.length}. tel links: ${evidence.contact.phones.length}.`,
    recommendation: "Publish a visible email address and/or phone number on the page."
  }));

  const hasPrivacy = evidence.roleLinks.privacy.length > 0, hasTerms = evidence.roleLinks.terms.length > 0;

  metrics.push(buildMetric({
    name: "Privacy Policy Disclosure", available: hasPrivacy,
    raw: hasPrivacy ? 15 : 0, max: 15, weight: 15,
    reason: hasPrivacy ? "Privacy Policy link detected." : "No Privacy Policy disclosure found.",
    evidence: `Anchor scan for 'privacy': ${hasPrivacy ? "match found" : "no match"}.`,
    recommendation: "Publish a Privacy Policy page describing data handling practices."
  }));

  metrics.push(buildMetric({
    name: "Terms of Service Disclosure", available: hasTerms,
    raw: hasTerms ? 10 : 0, max: 10, weight: 10,
    reason: hasTerms ? "Terms of Service found." : "No formal Terms of Service found.",
    evidence: `Anchor scan for 'terms'/'tos': ${hasTerms ? "match found" : "no match"}.`,
    recommendation: "Publish a Terms of Service page defining usage rules."
  }));

  const hasLocalBusinessSchema = evidence.localApplicable;
  const matchesAddressText = evidence.localBusinesses.some(x => x.address);
  const hasNAP = evidence.localBusinesses.some(x => x.completeContactTuple);

  metrics.push(buildMetric({
    name: "Declared Business Contact Tuple", available: evidence.localApplicable && evidence.napAssessed,
    raw: hasNAP ? 15 : 0, max: 15, weight: 15,
    reason: hasNAP ? "Name, address and phone declared together on one business object; consistency is unverified." : "No complete name/address/phone tuple on one declared business object.",
    evidence: `LocalBusiness schema: ${hasLocalBusinessSchema}. Address pattern in text: ${matchesAddressText}.`,
    recommendation: "Publish a consistent Name, Address, and Phone number, ideally backed by LocalBusiness schema."
  }));

  const reviewsTerms = ["review", "testimonial", "star rating", "happy clients", "verified buyer", "rated"];
  const matchesReviews = evidence.structuredReview;
  metrics.push(buildMetric({
    name: "Social Proof Signals", available: matchesReviews,
    raw: matchesReviews ? 15 : 0, max: 15, weight: 15,
    reason: matchesReviews ? "Review or testimonial content detected." : "No review or testimonial content detected.",
    evidence: `Review-related keyword or .review/.testimonial element match: ${matchesReviews}.`,
    recommendation: "Display customer reviews or testimonials, ideally backed by Review/AggregateRating schema."
  }));

  const socialProfilesCount = evidence.socialLinks.length;
  metrics.push(buildMetric({
    name: "Observed Social Links", available: socialProfilesCount > 0,
    raw: clamp(socialProfilesCount, 0, 3) / 3 * 10, max: 10, weight: 10,
    reason: socialProfilesCount > 0 ? `${socialProfilesCount} social profile link(s) detected.` : "No social profile links detected.",
    evidence: `Social platforms detected: ${evidence.socialLinks.join(", ") || "none"}.`,
    recommendation: "Link verified social media profiles (LinkedIn, Twitter/X, Facebook, Instagram)."
  }));

  const securityHeaderScore = safeNumber(pageData?.securityHeaders?.score);
  metrics.push(buildMetric({
    name: "Security Headers", available: Boolean(pageData?.securityHeaders),
    raw: securityHeaderScore, max: 10, weight: 10,
    reason: securityHeaderScore >= 8 ? "Strong security header configuration." : securityHeaderScore > 0 ? "Partial security header configuration." : "No modern security headers detected on the response.",
    evidence: pageData?.securityHeaders?.present?.length > 0 ? `Present headers: ${pageData.securityHeaders.present.join(", ")}.` : "No CSP, HSTS, X-Frame-Options, or X-Content-Type-Options headers detected.",
    recommendation: "Add HSTS, Content-Security-Policy, X-Frame-Options, and X-Content-Type-Options response headers."
  }));

  const result = aggregateMetrics(metrics);

  return {
    trustScore: result.score,
    scope: evidence.scope,
    independentlyVerified: false,
    status: result.score >= 80 ? "Strong observed trust signals" : result.score >= 50 ? "Some observed trust signals" : "Limited observed trust signals",
    metrics: result.metrics,
    passedMetrics: result.passedMetrics,
    failedMetrics: result.failedMetrics,
    totalExpectedImprovement: result.totalExpectedImprovement,
    factors: result.metrics.filter(m => m.passed).map(m => m.reason),
    issues: result.metrics.filter(m => m.passed === false).map(m => m.reason)
  };
}
export function calculateImageSeoScore(pageData) {
  const images = safeArray(pageData?.images);
  if (images.length === 0) {
    return { score: 100, status: "No Images Present", metrics: [], note: "No <img> elements were found to evaluate." };
  }

  const withAlt = images.filter(i => safeText(i.alt)).length;
  const withGoodFilename = images.filter(i => i.hasFilenameContext).length;
  const withDimensions = images.filter(i => i.width && i.height).length;
  const withLazyLoading = images.filter(i => i.loading === "lazy").length;
  const modernFormat = images.filter(i => i.isModernFormat).length;

  const metrics = [
    buildMetric({ name: "Alt Text Coverage", raw: Math.round((withAlt / images.length) * 30), max: 30, weight: 30, reason: `${withAlt}/${images.length} images have alt text.`, evidence: `${withAlt} of ${images.length} <img> tags carry a non-empty alt attribute.`, recommendation: "Add descriptive alt text to every content image." }),
    buildMetric({ name: "Descriptive Filenames", raw: Math.round((withGoodFilename / images.length) * 20), max: 20, weight: 20, reason: `${withGoodFilename}/${images.length} images use descriptive filenames.`, evidence: `${withGoodFilename} of ${images.length} image filenames avoid generic patterns like "IMG_001.jpg".`, recommendation: "Rename image files to describe their content (e.g., 'blue-widget-front-view.jpg')." }),
    buildMetric({ name: "Explicit Dimensions", raw: Math.round((withDimensions / images.length) * 20), max: 20, weight: 20, reason: `${withDimensions}/${images.length} images declare width/height.`, evidence: `${withDimensions} of ${images.length} <img> tags declare explicit width/height attributes.`, recommendation: "Add width and height attributes to prevent layout shift (CLS) during page load." }),
    buildMetric({ name: "Lazy Loading", raw: Math.round((withLazyLoading / images.length) * 15), max: 15, weight: 15, reason: `${withLazyLoading}/${images.length} images use native lazy loading.`, evidence: `${withLazyLoading} of ${images.length} <img> tags declare loading="lazy".`, recommendation: "Add loading=\"lazy\" to below-the-fold images to improve initial page load speed." }),
    buildMetric({ name: "Modern Image Formats", raw: Math.round((modernFormat / images.length) * 15), max: 15, weight: 15, reason: `${modernFormat}/${images.length} images use WebP/AVIF.`, evidence: `${modernFormat} of ${images.length} images use a modern compressed format (WebP/AVIF).`, recommendation: "Convert JPEG/PNG images to WebP or AVIF for smaller file sizes at equivalent quality." })
  ];

  return aggregateMetrics(metrics);
}

export function calculateInternalLinkScoreDetailed(linkAnalysisDetail, brokenLinkData, $) {
  const d = safeObject(linkAnalysisDetail);
  const metrics = [];

  metrics.push(buildMetric({
    name: "Internal Link Volume", raw: clamp(d.internalLinks, 0, 15), max: 15, weight: 20,
    reason: `${d.internalLinks || 0} internal links detected.`,
    evidence: `${d.internalLinks || 0} internal links across ${d.uniquePages || 0} unique destinations.`,
    recommendation: "Increase internal linking to related content."
  }));

  metrics.push(buildMetric({
    name: "External Link Presence", raw: safeNumber(d.externalLinks) > 0 ? 10 : 0, max: 10, weight: 10,
    reason: safeNumber(d.externalLinks) > 0 ? `${d.externalLinks} external link(s) to outside sources.` : "No external links detected.",
    evidence: `${safeNumber(d.externalLinks)} external link(s) detected.`,
    recommendation: "Link to authoritative external sources where relevant."
  }));

  metrics.push(buildMetric({
    name: "Anchor Text Diversity", raw: Math.round((safeNumber(d.anchorDiversityScore) / 100) * 20), max: 20, weight: 20,
    reason: `Anchor diversity score: ${d.anchorDiversityScore || 0}/100.`,
    evidence: `Measured across sampled internal links.`,
    recommendation: "Vary anchor text instead of repeating the same phrase across links."
  }));

  metrics.push(buildMetric({
    name: "Contextual Placement", raw: Math.round((safeNumber(d.contextualLinkScore) / 100) * 15), max: 15, weight: 15,
    reason: `Contextual link score: ${d.contextualLinkScore || 0}/100.`,
    evidence: `${d.contextualLinkScore || 0}/100 of internal links sit inside body paragraphs/lists rather than navigation.`,
    recommendation: "Place internal links within body content, not just navigation and footers."
  }));

  const brokenCount = safeNumber(brokenLinkData?.broken);
  const checkedCount = safeNumber(brokenLinkData?.checked);
  metrics.push(buildMetric({
    name: "Broken Internal Links", raw: checkedCount === 0 ? 15 : clamp(15 - brokenCount * 4, 0, 15), max: 15, weight: 15,
    reason: checkedCount === 0 ? "No internal links available to sample." : brokenCount === 0 ? "All sampled internal links resolved." : `${brokenCount} of ${checkedCount} sampled links are broken.`,
    evidence: safeArray(brokenLinkData?.brokenUrls).map(b => `${b.url} (${b.status || "no response"})`).join(", ") || "No broken links found in sample.",
    recommendation: "Fix or remove broken internal links."
  }));

  metrics.push(buildMetric({
    name: "Destination Coverage / Orphan Risk", raw: d.orphanPageRiskDetected ? 0 : 10, max: 10, weight: 10,
    reason: d.orphanPageRiskDetected ? "Low unique destination count suggests possible orphaned pages." : "Healthy spread of unique link destinations.",
    evidence: `${d.uniquePages || 0} unique internal destinations detected from this single-page crawl. Full-site crawl required to confirm orphan pages.`,
    recommendation: "Run a full-site crawl to confirm and fix orphaned pages with no inbound internal links."
  }));

  const hasNav = $ ? $("nav, [role='navigation'], header nav, .navbar, .nav-menu").length > 0 : false;
  const navLinkCount = $ ? $("nav a, [role='navigation'] a, header nav a").length : 0;
  metrics.push(buildMetric({
    name: "Navigation Quality", raw: hasNav && navLinkCount >= 3 ? 10 : hasNav ? 5 : 0, max: 10, weight: 10,
    reason: hasNav && navLinkCount >= 3 ? "Semantic navigation element with multiple links detected." : hasNav ? "Navigation element found but with few links." : "No semantic <nav> or navigation landmark detected.",
    evidence: `Navigation element present: ${hasNav}. Links inside navigation: ${navLinkCount}.`,
    recommendation: "Use a semantic <nav> element with clear, crawlable links to key site sections."
  }));

  return aggregateMetrics(metrics);
}
export function calculateLocalSeoScore(pageData, schemaAudit) {
  const evidence = pageData?.trustEvidence;
  const applicable = Boolean(evidence?.localApplicable);
  const hasLocalBusinessSchema = applicable;
  const hasPhone = Boolean(evidence?.localBusinesses.some(x => x.telephone));
  const hasAddress = Boolean(evidence?.localBusinesses.some(x => x.address));
  const hasMapEmbed = Boolean(pageData?.mapDetected);
  const hasHoursText = Boolean(evidence?.localBusinesses.some(x => x.hours || x.hoursSpecification));
  const hasReviewsText = Boolean(evidence?.structuredReview);

  const metrics = [
    buildMetric({ name: "Declared Name/Address/Phone", available: applicable && evidence?.napAssessed, raw: evidence?.localBusinesses.some(x => x.completeContactTuple) ? 20 : 0, max: 20, weight: 20, reason: evidence?.localBusinesses.some(x => x.completeContactTuple) ? "Name/address/phone declared on one business object; real-world consistency is unverified." : "No complete name/address/phone tuple on a single business object.", evidence: `Phone detected: ${hasPhone}. Address pattern detected: ${hasAddress}.`, recommendation: "Ensure Name, Address, and Phone are clearly and consistently listed on the page." }),
    buildMetric({ name: "LocalBusiness Schema", available: applicable, raw: applicable ? 25 : 0, max: 25, weight: 25, reason: hasLocalBusinessSchema ? "LocalBusiness structured data detected." : "No LocalBusiness schema detected.", evidence: hasLocalBusinessSchema ? "LocalBusiness JSON-LD present." : "No LocalBusiness entry in detected schema types.", recommendation: "Add LocalBusiness JSON-LD with name, address, phone, and geo coordinates." }),
    buildMetric({ name: "Google Maps Linkage", available: applicable && hasMapEmbed, raw: hasMapEmbed ? 20 : 0, max: 20, weight: 20, reason: hasMapEmbed ? "Google Maps reference detected." : "No Google Maps embed or link detected.", evidence: `Google Maps URL pattern detected in page content: ${hasMapEmbed}.`, recommendation: "Embed a Google Maps widget or link to your Google Business Profile listing." }),
    buildMetric({ name: "Opening Hours", available: applicable && hasHoursText, raw: hasHoursText ? 15 : 0, max: 15, weight: 15, reason: hasHoursText ? "Opening hours declared in the business structured data; unverified." : "No opening hours text detected.", evidence: `Structured opening-hours declaration observed: ${hasHoursText}.`, recommendation: "List business hours clearly in visible text or structured data (openingHoursSpecification)." }),
    buildMetric({ name: "Review/Testimonial Signals", available: applicable && hasReviewsText, raw: hasReviewsText ? 20 : 0, max: 20, weight: 20, reason: hasReviewsText ? "Review/rating markup declared; authenticity unverified." : "No review or testimonial content detected.", evidence: `Review/rating structured declaration observed: ${hasReviewsText}.`, recommendation: "Display customer reviews or testimonials, ideally with Review/AggregateRating schema." })
  ];

  return {...aggregateMetrics(metrics),applicable,scope:evidence?.localApplicability || "Local-business applicability is unknown; no local score inferred.",observations:evidence?.localBusinesses || [],consistencyVerified:false};
}

// =========================================================================
// ========== SECTION 13.5: GEO (GENERATIVE ENGINE OPTIMIZATION) SCORE =====
// =========================================================================

/**
 * GEO Score: composite visibility-readiness score for generative AI engines.
 * Reuses already-computed evidence from semanticSeoAudit, authorityAudit,
 * and schemaAudit rather than recalculating entity/topic/schema signals a
 * second time — no duplicated scoring logic.
 */
export function calculateGeoScore(pageData, semanticSeoAudit, authorityAudit, schemaAudit, aeoStructuralMetrics) {
  const entityCount = safeNumber(pageData?.entityDetails?.totalEntityCount);
  const verifiedRatio = entityCount > 0 ? safeNumber(pageData?.entityDetails?.verifiedEntityCount) / entityCount : 0;

  const metrics = [
    buildMetric({
      name: "Entity Coverage", raw: Math.round((clamp(entityCount, 0, 20) / 20) * 20), max: 20, weight: 20,
      reason: `${entityCount} distinct entities detected (${(verifiedRatio * 100).toFixed(0)}% declared in structured data; not independently verified).`,
      evidence: `Schema-declared (not independently verified): ${safeNumber(pageData?.entityDetails?.verifiedEntityCount)}. Total: ${entityCount}.`,
      recommendation: "Reference more specific, structured-data-backed entities relevant to the topic."
    }),
    buildMetric({
      name: "Schema Signals", raw: Math.round((safeArray(schemaAudit?.detectedTypes).length / 5) * 20), max: 20, weight: 20,
      reason: `${safeArray(schemaAudit?.detectedTypes).length} schema type(s) detected.`,
      evidence: `Detected: ${safeArray(schemaAudit?.detectedTypes).join(", ") || "none"}.`,
      recommendation: "Deploy additional relevant schema.org types to strengthen machine-readability."
    }),
    buildMetric({
      name: "Content Freshness", raw: pageData?.modifiedDate ? 15 : 0, max: 15, weight: 15,
      reason: pageData?.modifiedDate ? "Last-modified timestamp detected." : "No last-modified timestamp detected.",
      evidence: pageData?.modifiedDate ? `Last modified: ${pageData.modifiedDate}.` : "No dateModified property or article:modified_time meta tag found.",
      recommendation: "Expose a dateModified value so generative engines can weigh content recency."
    }),
    buildMetric({
      name: "Topical Authority", raw: Math.round((safeNumber(authorityAudit?.authorityScore) / 100) * 20), max: 20, weight: 20,
      reason: `Authority score: ${safeNumber(authorityAudit?.authorityScore)}/100.`,
      evidence: `Derived from existing Authority scoring (topical coverage, entity representation, link structure).`,
      recommendation: "Improve topical authority signals per the Authority score's own recommendations."
    }),
    buildMetric({
      name: "Semantic Coverage", raw: Math.round((safeNumber(semanticSeoAudit?.score) / 100) * 15), max: 15, weight: 15,
      reason: `Semantic SEO score: ${safeNumber(semanticSeoAudit?.score)}/100.`,
      evidence: `Derived from existing Semantic SEO scoring (intent clusters, knowledge-graph groundedness).`,
      recommendation: "Improve semantic coverage per the Semantic SEO score's own recommendations."
    }),
    buildMetric({
      name: "AI-Friendly Formatting", raw: (aeoStructuralMetrics?.hasDirectAnswer ? 5 : 0) + (aeoStructuralMetrics?.listItemsCount > 0 ? 5 : 0), max: 10, weight: 10,
      reason: `Direct-answer pattern: ${Boolean(aeoStructuralMetrics?.hasDirectAnswer)}. List formatting present: ${safeNumber(aeoStructuralMetrics?.listItemsCount) > 0}.`,
      evidence: `List item count: ${safeNumber(aeoStructuralMetrics?.listItemsCount)}.`,
      recommendation: "Add direct-answer phrasing and list-based formatting for generative-engine extractability."
    })
  ];

  return aggregateMetrics(metrics);
}

// =========================================================================
// ========== SECTION 14: ENTERPRISE AI CITATION ENGINE ====================
// =========================================================================

export function estimateAIEngineCitations(crawlData) {
  const {
    hasFAQ,
    hasHowTo,
    hasLocalBusiness,
    hasAuthor,
    hasContact,
    hasAbout,
    internalLinkScore,
    entityCoverage,
    eeatScore,
    topicalAuthorityScore,
    wordCount,
    listCount,
    tableCount,
    externalLinksCount,
    hasDirectAnswer,
    hasLastModified
  } = safeObject(crawlData);

  const normalizedWordCount = clamp(wordCount / 2000, 0.1, 1.0);
  const normalizedEEAT = clamp(eeatScore / 100, 0.1, 1.0);
  const normalizedAuthority = clamp(topicalAuthorityScore / 100, 0.1, 1.0);
  const normalizedEntities = clamp(entityCoverage / 100, 0.1, 1.0);
  const normalizedInternalLinks = clamp(internalLinkScore / 100, 0.1, 1.0);

  const chatGptBase =
    (hasFAQ ? 25 : 5) +
    (hasDirectAnswer ? 20 : 5) +
    (hasAuthor ? 15 : 2) +
    (listCount > 2 ? 15 : 5) +
    (normalizedAuthority * 25);
  const chatgpt = clamp(Math.round(chatGptBase), 10, 99);

  const jsonLdCount = jsonLdCountForEngine(crawlData);

  const geminiBase =
    (hasLocalBusiness ? 25 : 5) +
    (tableCount > 0 ? 20 : 5) +
    (normalizedEEAT * 20) +
    (normalizedWordCount * 15) +
    (jsonLdCount > 0 ? 20 : 5);
  const gemini = clamp(Math.round(geminiBase), 10, 99);

  const claudeBase =
    (normalizedWordCount * 35) +
    (hasHowTo ? 20 : 5) +
    (hasAbout ? 15 : 2) +
    (normalizedEntities * 15) +
    (normalizedAuthority * 15);
  const claude = clamp(Math.round(claudeBase), 10, 99);

  const perplexityBase =
    (hasDirectAnswer ? 25 : 5) +
    (hasLastModified ? 15 : 5) +
    (externalLinksCount > 3 ? 20 : 5) +
    (normalizedInternalLinks * 20) +
    (listCount > 0 ? 20 : 5);
  const perplexity = clamp(Math.round(perplexityBase), 10, 99);

  const copilotBase =
    (hasLocalBusiness ? 20 : 5) +
    (hasFAQ ? 15 : 5) +
    (hasContact ? 15 : 2) +
    (normalizedEEAT * 25) +
    (normalizedInternalLinks * 25);
  const copilot = clamp(Math.round(copilotBase), 10, 99);

  const mistralBase =
    (hasDirectAnswer ? 25 : 5) +
    (normalizedEntities * 25) +
    (normalizedWordCount * 25) +
    (listCount > 0 ? 25 : 5);
  const mistral = clamp(Math.round(mistralBase), 10, 99);

  const averageProbability = Math.round((chatgpt + gemini + claude + perplexity + copilot + mistral) / 6);
 const buildEvidenceBlock = (engineKey, score) => {
    const actions = pageActions(crawlData.contentEvidence);
    return {
      currentScore: score, maxScore: 99, weight: Math.round(100 / 6),
      potentialScore: null, estimatedGain: null, penalties: [],
      evidence: ["Uncalibrated on-page heuristic; engine-specific outcomes were not measured."],
      missingSignals: [],
      improvementSuggestions: actions.map(x => x.action),
      recommendations: actions.map(x => ({metric:x.code,priority:x.priority.toUpperCase(),recommendation:x.action,estimatedGain:null})),
      recommendationScope: "The same observed page actions apply across engines; no engine-specific gain is established."
    };
  };
  return {
    heuristic: true,
    actualCitations: null,
    methodology: "Uncalibrated 0–100 readiness heuristic from on-page signals; not an observed citation count or a probability.",
    citationProbability: averageProbability,
    engines: {
      chatgpt: { score: chatgpt, status: getEngineVerdict(chatgpt), ...buildEvidenceBlock("chatgpt", chatgpt) },
      gemini: { score: gemini, status: getEngineVerdict(gemini), ...buildEvidenceBlock("gemini", gemini) },
      claude: { score: claude, status: getEngineVerdict(claude), ...buildEvidenceBlock("claude", claude) },
      perplexity: { score: perplexity, status: getEngineVerdict(perplexity), ...buildEvidenceBlock("perplexity", perplexity) },
      copilot: { score: copilot, status: getEngineVerdict(copilot), ...buildEvidenceBlock("copilot", copilot) },
      mistral: { score: mistral, status: getEngineVerdict(mistral), ...buildEvidenceBlock("mistral", mistral) }
    }
  };
}

function getEngineVerdict(score) {
  if (score >= 80) return "Strong readiness signals";
  if (score >= 50) return "Moderate readiness signals";
  return "Limited readiness signals";
}

function jsonLdCountForEngine(crawlData) {
  try {
    return safeArray(crawlData?.uniqueSchemas || crawlData?.schema?.detectedTypes).length;
  } catch {
    return 0;
  }
}

// =========================================================================
// ========== SECTION 14.5: AI CONTENT OPTIMIZER PRO ========================
// =========================================================================
// PHASE 16B. Entirely a synthesis layer over already-computed audits — no
// new crawling, no new scoring math beyond simple relabeling/combination of
// real values that already exist by the time this runs inside
// analyzeSingleUrl. Never invents specific keyword/entity/content
// suggestions that aren't grounded in something actually measured.

const CTA_PHRASES = [
  "buy now", "get started", "sign up", "contact us", "book now", "request a quote",
  "get a quote", "free quote", "call now", "learn more", "get in touch", "start now",
  "schedule a call", "book a call", "download now", "subscribe", "order now", "shop now"
];

/**
 * Honest, verifiable keyword-match CTA detection against real visible page
 * text. Not a fabrication — a real, inspectable check against actual
 * content, in the same spirit as the existing SERVICE_PATTERNS matching.
 */
function detectCtaPresence(visibleText) {
  const text = safeText(visibleText).toLowerCase();
  const matched = CTA_PHRASES.filter(p => text.includes(p));
  return { present: matched.length > 0, matchedPhrases: matched };
}

function priorityFromGapSeverity(isCritical, isModerate) {
  if (isCritical) return "Critical";
  if (isModerate) return "High";
  return "Medium";
}

/**
 * Builds the full Content Optimizer report by reusing every relevant
 * already-computed audit object from analyzeSingleUrl's own pipeline.
 */
export function calculateContentOptimizer(ctx) {
  const {
    pageData, seoAudit, aeoAudit, eeatAudit, schemasDetected, contentQualityAudit,
    semanticSeoAudit, authorityAudit, trustAudit, imageSeoAudit, internalLinkAudit,
    aiEngineCitations, clusters, coveragePercent, recommendedSchemas
  } = ctx;

  const h2s = safeArray(pageData?.headings?.h2s);
  const h3s = safeArray(pageData?.headings?.h3s);
  const missingClusters = safeArray(clusters).filter(c => c.status === "Missing");
  const cta = detectCtaPresence(pageData?.visibleText);

  // --- Scores: relabeled/combined directly from real existing sub-scores ---
  const entityCoverageMetric = semanticSeoAudit?.metrics?.find(m => m.metric === "Entity Coverage") || null;
  const headingMetric = contentQualityAudit?.metrics?.find(m => m.metric === "Heading Structure") || null;
  const readabilityMetric = contentQualityAudit?.readability || null;

  const entityCoverageScore = entityCoverageMetric
    ? clamp(Math.round((entityCoverageMetric.rawValue / entityCoverageMetric.maxValue) * 100))
    : null;
  const headingStructureScore = headingMetric
    ? clamp(Math.round((headingMetric.rawValue / headingMetric.maxValue) * 100))
    : null;
  const readabilityScore = readabilityMetric ? readabilityMetric.fleschScore : null;
  const contentQualityScore = contentQualityAudit?.score ?? null;
  const topicalAuthorityScore = authorityAudit?.authorityScore ?? null;
  const aiReadinessScore = aeoAudit?.aeoScore ?? null;
  const semanticCoverageScore = semanticSeoAudit?.score ?? null;

  const scoreInputs = [contentQualityScore, topicalAuthorityScore, readabilityScore, aiReadinessScore, entityCoverageScore, headingStructureScore, semanticCoverageScore].filter(v => v !== null);
  const overallContentScore = scoreInputs.length > 0 ? clamp(Math.round(scoreInputs.reduce((a, b) => a + b, 0) / scoreInputs.length)) : null;

  // --- Gaps: booleans + real evidence, no invented values ---
  const gaps = {
    missingHeadings: { detected: h2s.length === 0, evidence: `${h2s.length} H2 heading(s) detected.` },
    missingEntities: { detected: safeNumber(pageData?.entityDetails?.totalEntityCount) < 5, evidence: `${safeNumber(pageData?.entityDetails?.totalEntityCount)} distinct entities detected.` },
    missingNlpTerms: { detected: missingClusters.length > 0, evidence: missingClusters.length > 0 ? `Uncovered intent clusters: ${missingClusters.map(c => c.name).join(", ")}.` : "All tracked intent clusters have coverage." },
    missingFaqs: { detected: !aeoAudit?.structuralAeoMetrics?.hasFAQ, evidence: aeoAudit?.structuralAeoMetrics?.hasFAQ ? "FAQPage schema detected." : "No FAQPage schema or FAQ content pattern detected." },
    missingTables: { detected: safeNumber(aeoAudit?.structuralAeoMetrics?.tableRowsCount) === 0, evidence: `${safeNumber(aeoAudit?.structuralAeoMetrics?.tableRowsCount)} table row(s) detected.` },
    missingLists: { detected: safeNumber(aeoAudit?.structuralAeoMetrics?.listItemsCount) === 0, evidence: `${safeNumber(aeoAudit?.structuralAeoMetrics?.listItemsCount)} list item(s) detected.` },
    missingInternalLinks: { detected: safeNumber(pageData?.links?.internal) === 0, evidence: `${safeNumber(pageData?.links?.internal)} internal link(s) detected.` },
    missingImages: { detected: imageSeoAudit?.status === "No Images Present", evidence: imageSeoAudit?.status === "No Images Present" ? "No <img> elements were found." : "Images are present on this page." },
    missingAltText: { detected: imageSeoAudit?.metrics?.find(m => m.metric === "Alt Text Coverage")?.passed === false, evidence: imageSeoAudit?.metrics?.find(m => m.metric === "Alt Text Coverage")?.evidence || "No image alt-text data available." },
    missingTrustSignals: { detected: safeNumber(trustAudit?.trustScore) < 50, evidence: safeArray(trustAudit?.issues).slice(0, 3).join(" ") || "Trust score is healthy." },
    missingSchema: { detected: safeArray(recommendedSchemas).length > 0, evidence: safeArray(recommendedSchemas).length > 0 ? `Missing recommended schema types: ${recommendedSchemas.join(", ")}.` : "No further recommended schema types." },
    missingAuthorSignals: { detected: !eeatAudit?.auditMetrics?.hasAuthor, evidence: eeatAudit?.auditMetrics?.hasAuthor ? "Author attribution detected." : "No author attribution detected." },
    missingCta: { detected: !cta.present, evidence: cta.present ? `Call-to-action phrase(s) detected: ${cta.matchedPhrases.join(", ")}.` : "No common call-to-action phrasing detected in visible text." },
    missingExternalReferences: { detected: safeNumber(eeatAudit?.auditMetrics?.externalRefLinksCount) === 0, evidence: `${safeNumber(eeatAudit?.auditMetrics?.externalRefLinksCount)} outbound external reference link(s) detected.` }
  };

  const evidence = pageData?.contentEvidence || null;
  const observed = evidence?.findings || [];
  const suggestions = {
    newH2: [],
    newH3: [],
    newFaqs: observed.filter(x => x.code === "answerHeading").map(x => `Answer the observed question heading: ${x.params.heading}. No FAQ schema or search-demand claim is implied.`),
    newInternalLinks: (evidence?.internalLinkOpportunities || []).map(x => `${x.anchor} → ${x.url}. Shared terms: ${x.matchedTerms.join(", ")}. Target is unverified.`),
    newAnchorText: observed.filter(x => x.code === "linkAnchor").map(x => `${x.params.anchor} → ${x.params.target}: replace the generic anchor with an accurate destination description.`),
    newEntityAdditions: [],
    paragraphImprovements: contentQualityAudit?.duplication?.duplicateBlockCount > 0 ? [`${contentQualityAudit.duplication.duplicateBlockCount} duplicated paragraph blocks observed within this page.`] : [],
    sentenceImprovements: readabilityMetric?.available ? [`English Flesch estimate ${readabilityMetric.fleschScore}; average ${readabilityMetric.avgWordsPerSentence} words per sentence. Review in context, not as a ranking threshold.`] : [],
    featuredSnippetOpportunities: observed.filter(x => x.code === "answerHeading").map(x => `Place a useful answer directly below “${x.params.heading}”. No featured snippet is guaranteed.`),
    googleAiOverviewOpportunities: [], chatgptCitationOpportunities: [], perplexityCitationOpportunities: [], geminiCitationOpportunities: []
  };
  // Compatibility gap flags describe applicability honestly, not automatic failures.
  gaps.missingFaqs = {detected: false, evidence: "FAQ content and FAQPage are optional; no universal requirement is inferred."};
  gaps.missingNlpTerms = {detected: false, evidence: "A phrase dictionary cannot establish missing topics or search demand."};
  gaps.missingEntities = {detected: false, evidence: "A fixed entity count is not a topic-specific completeness standard."};
  gaps.missingCta = {detected: null, evidence: "CTA relevance requires business/page intent review; English phrase absence is not a failure."};
  const actionLabels = {missingH1:"Add a descriptive page heading",multipleH1:"Review the heading hierarchy",missingTitle:"Write a page title",missingDescription:"Write a page-specific description",missingLanguage:"Declare the document language",answerHeading:"Answer the observed question heading",linkAnchor:"Improve the observed link label",imageAlt:"Review the observed image alternative text"};
  const priorityRoadmap = pageActions(evidence).map(x => ({item:actionLabels[x.code],action:x.action,priority:x.priority,evidence:x.evidence.observed,code:x.code,params:x.params,url:x.evidence.url}));

  return {
    scores: {
      overallContentScore,
      contentQualityScore,
      topicalAuthorityScore,
      readabilityScore,
      aiReadinessScore,
      entityCoverageScore,
      headingStructureScore,
      semanticCoverageScore
    },
    evidence,
    gaps,
    suggestions,
    priorityRoadmap
  };
}

// =========================================================================
// ========== SECTION 15: DYNAMIC COMPETITOR COMPARISON ENGINE ============
// =========================================================================
export function compareTargetToCompetitor(targetData, competitorData) {
  if (!targetData || !competitorData || targetData.blocked || competitorData.blocked) {
    return {
      success: false,
      reason: "One or both targets blocked or returned invalid payload parameters."
    };
  }

  const buildComparison = (label, targetVal, compVal, higherIsBetter = true) => {
    if (targetVal == null || compVal == null) return { metric: label, target: targetVal ?? null, competitor: compVal ?? null, difference: null, winner: "Not Available", leader: "Not Available", impact: 0, reason: "Comparable evidence is unavailable.", recommendedAction: "Collect comparable measurements before drawing a conclusion." };
    const t = safeNumber(targetVal);
    const c = safeNumber(compVal);
    const diff = t - c;
    const winner = diff === 0 ? "Tie" : (higherIsBetter ? diff > 0 : diff < 0) ? "You" : "Competitor";
    const loser = winner === "Tie" ? "Tie" : winner === "You" ? "Competitor" : "You";
    const impact = Math.abs(diff);

    return {
      metric: label,
      target: t,
      competitor: c,
      difference: diff,
      winner,
      leader: winner,
      loser,
      impact,
      evidence: `Your ${label} score: ${t}. Competitor's ${label} score: ${c}. Gap: ${Math.abs(diff)} point(s).`,
      reason: winner === "Tie" ? `Both sites scored identically on ${label}.` : `${winner === "You" ? "You outperform" : "Competitor outperforms you"} on ${label} by ${impact} point(s).`,
      recommendedAction: winner === "You"
        ? `Maintain your ${label} advantage; monitor for competitor improvements.`
        : winner === "Tie"
          ? `Look for differentiation opportunities in ${label} since scores are currently even.`
          : `Prioritize improving ${label} — closing this ${impact}-point gap is the most direct lever identified for this metric.`
    };
  };

  const metricComparisons = [
    buildComparison("SEO", targetData.seoScore, competitorData.seoScore),
    buildComparison("GEO", targetData.geoScore, competitorData.geoScore),
    buildComparison("AEO", targetData.aeoScore, competitorData.aeoScore),
    buildComparison("E-E-A-T", targetData.eeatScore, competitorData.eeatScore),
    buildComparison("Authority", targetData.authorityScore, competitorData.authorityScore),
    buildComparison("Trust", targetData.trustScore, competitorData.trustScore),
    buildComparison("AI readiness score — engine profile", targetData.citationScore, competitorData.citationScore)
  ];

  const targetLanguage = targetData.contentEvidence?.locale?.base || null;
  const competitorLanguage = competitorData.contentEvidence?.locale?.base || null;
  const comparableContent = Boolean(targetLanguage && targetLanguage === competitorLanguage);
  const contentComparison = {available:comparableContent,targetLanguage,competitorLanguage,note:comparableContent ? "Literal same-language differences; editorial relevance is unverified, not established topic gaps." : "Lexical gaps withheld: languages differ or are undeclared. Translation/semantic equivalence was not measured."};
  const targetHeadings = [...safeArray(targetData.h2s), ...safeArray(targetData.h3s)].map(h => String(h).toLowerCase());
  const compHeadings = [...safeArray(competitorData.h2s), ...safeArray(competitorData.h3s)];
  const headingGaps = compHeadings.filter(compH => {
    const cleanCompH = String(compH).toLowerCase();
    return !targetHeadings.some(targetH => targetH.includes(cleanCompH.substring(0, 12)));
  });

  const targetKeywords = safeArray(targetData.keywords).map(k => String(k).toLowerCase());
  const compKeywords = safeArray(competitorData.keywords);
  const keywordGaps = compKeywords.filter(compK => !targetKeywords.includes(String(compK).toLowerCase()));

  const targetSchemas = safeArray(targetData.schema?.detectedTypes);
  const compSchemas = safeArray(competitorData.schema?.detectedTypes);
  const schemaGaps = compSchemas.filter(s => !targetSchemas.includes(s));

  const targetEntities = safeArray(targetData.entities).map(e => String(e).toLowerCase());
  const compEntities = safeArray(competitorData.entities);
  const entityGaps = compEntities.filter(compE => !targetEntities.includes(String(compE).toLowerCase()));

  const targetOverall = safeNumber(targetData.overallAIVisibilityScore);
  const competitorOverall = safeNumber(competitorData.overallAIVisibilityScore);
  const overallDiff = targetOverall - competitorOverall;

  const winningMetrics = metricComparisons.filter(m => m.winner === "You");
  const losingMetrics = metricComparisons.filter(m => m.winner === "Competitor").sort((a, b) => b.impact - a.impact);

  let leaderBrand = "Tie";
  let winnerReason = "Both sites present matching technical visibility signals.";
  if (overallDiff > 0) {
    leaderBrand = targetData.title || "Your Platform";
    winnerReason = `Leads overall by ${overallDiff} point(s), driven primarily by ${winningMetrics.map(m => m.metric).join(", ") || "balanced performance across metrics"}.`;
  } else if (overallDiff < 0) {
    leaderBrand = competitorData.title || "Competitor Platform";
    winnerReason = `Competitor leads overall by ${Math.abs(overallDiff)} point(s), primarily via stronger ${losingMetrics.map(m => m.metric).join(", ") || "overall optimization"}.`;
  }

  return {
    success: true,
    winner: leaderBrand,
    winnerReason,
    overall: { target: targetOverall, competitor: competitorOverall, difference: overallDiff },
    metricComparisons,
    topPriorityAction: losingMetrics.length > 0 ? losingMetrics[0].recommendedAction : "Maintain current standing across all measured metrics.",
    // Backward-compatible shape for existing frontend contract.
    metrics: {
      seo: metricComparisons[0], geo: metricComparisons[1], aeo: metricComparisons[2], eeat: metricComparisons[3],
      authority: metricComparisons[4], trust: metricComparisons[5]
    },
    gaps: {
      headingGaps: comparableContent ? [...new Set(headingGaps)].slice(0, 10) : [],
      contentComparison,
      keywordGaps: comparableContent ? [...new Set(keywordGaps)].slice(0, 15) : [],
      schemaGaps: [...new Set(schemaGaps)],
      entityGaps: comparableContent ? [...new Set(entityGaps)].slice(0, 10) : [],
      contentLengthDiff: safeNumber(competitorData.wordCount) - safeNumber(targetData.wordCount),
      competitorHasMoreWords: safeNumber(competitorData.wordCount) > safeNumber(targetData.wordCount)
    }
  };
}

// =========================================================================
// ========== SECTION 15.85: ENTERPRISE MULTI-SITE COMPETITOR INTELLIGENCE =
// =========================================================================
// PHASE 16A. Entirely additive — reuses only fields already present on an
// analyzeSingleUrl payload. Never fabricates a value: any dimension a site
// lacks data for is reported as "Not Available", not estimated or guessed.

const NOT_AVAILABLE = "Not Available";

/** Safely reads a dotted path, returning null (not fabricated 0) if absent. */
function readMetricPath(site, path) {
  const val = path.split(".").reduce((acc, key) => (acc !== undefined && acc !== null ? acc[key] : undefined), site);
  return (typeof val === "number" && Number.isFinite(val)) ? val : null;
}

/** Ranks sites for one dimension (higher = better), tolerating nulls. */
function rankDimension(values) {
  const withIndex = values.map((v, i) => ({ v, i }));
  const scored = withIndex.filter(x => x.v !== null).sort((a, b) => b.v - a.v);
  const unscored = withIndex.filter(x => x.v === null);
  const ranks = new Array(values.length).fill(null);
  scored.forEach((x, rankIdx) => { ranks[x.i] = rankIdx > 0 && x.v === scored[rankIdx - 1].v ? ranks[scored[rankIdx - 1].i] : rankIdx + 1; });
  return { ranks, rankedCount: scored.length, unavailableIndices: unscored.map(x => x.i) };
}

const COMPARISON_DIMENSIONS = [
  { key: "seo", label: "SEO Score", path: "seoScore" },
  { key: "geo", label: "GEO Score", path: "geoScore" },
  { key: "aeo", label: "AEO Score", path: "aeoScore" },
  { key: "eeat", label: "E-E-A-T Score", path: "eeatScore" },
  { key: "trust", label: "Trust Score", path: "trustScore" },
  { key: "authority", label: "Authority Score", path: "authorityScore" },
  { key: "citation", label: "AI readiness score — engine profile", path: "citationScore" },
  { key: "coreWebVitals", label: "Core Web Vitals", path: "coreWebVitals.score" },
  { key: "schema", label: "Schema Coverage", path: "schemaCount" },
  { key: "entity", label: "Entity Coverage", path: "entityDetails.totalEntityCount" },
  { key: "heading", label: "Heading Structure", path: "__headingCount" }, // computed, see below
  { key: "internalLink", label: "Internal Linking", path: "internalLinkDetail.score" },
  { key: "imageSeo", label: "Image SEO", path: "imageSeo.score" },
  { key: "performance", label: "Technical SEO", path: "technicalSeo.score" }
];

function classifyGapPriority(gapSize, maxPossibleGap = 100) {
  const pct = maxPossibleGap > 0 ? (gapSize / maxPossibleGap) * 100 : 0;
  if (pct >= 40) return "Critical";
  if (pct >= 20) return "High";
  if (pct >= 8) return "Medium";
  return "Low";
}

/**
 * Enterprise multi-site competitor comparison. Accepts 2-5 already-analyzed
 * site payloads (from analyzeSingleUrl) plus their original input URLs, and
 * reuses every score/field they already contain — no new crawling, no new
 * scoring logic, no paid APIs. sites[0] is always treated as "your" site
 * for the purposes of the executive summary's action-list target.
 */
export function compareMultipleSites(sites, urls) {
  if (!sites[0] || sites[0].blocked) return { success: false, reason: "Your target site could not be analyzed. Competitors cannot replace it." };
  const validSites = sites.map((s, i) => ({ site: s, url: urls[i], index: i })).filter(x => x.site && !x.site.blocked);
  if (validSites.length < 2) {
    return { success: false, reason: "At least 2 successfully analyzed sites are required for comparison." };
  }

  const pairwiseGaps = validSites.slice(1).map(x => ({ url: x.url, ...compareTargetToCompetitor(sites[0], x.site).gaps }));
  const labels = validSites.map(x => safeText(x.site.title, cleanDomainBrand ? cleanDomainBrand(x.url) : x.url) || x.url);

  // Precompute heading counts once (not a raw payload field, but a direct,
  // honest derivation of two fields that are already on the payload).
  validSites.forEach(x => {
    x.site.__headingCount = safeArray(x.site.h2s).length + safeArray(x.site.h3s).length;
  });

  const dimensionResults = COMPARISON_DIMENSIONS.map(dim => {
    const values = validSites.map(x => readMetricPath(x.site, dim.path));
    const { ranks, rankedCount, unavailableIndices } = rankDimension(values);

    return {
      key: dim.key,
      label: dim.label,
      values: validSites.map((x, i) => ({
        url: x.url,
        label: labels[i],
        value: values[i],
        display: values[i] === null ? NOT_AVAILABLE : values[i],
        rank: ranks[i]
      })),
      leaderIndex: rankedCount > 0 ? ranks.findIndex(r => r === 1) : null,
      availableForCount: rankedCount,
      unavailableCount: unavailableIndices.length
    };
  });

  // Overall ranking: by overallAIVisibilityScore, the same composite score
  // already computed by analyzeSingleUrl for every scan.
  const overallValues = validSites.map(x => readMetricPath(x.site, "overallAIVisibilityScore"));
  const { ranks: overallRanks } = rankDimension(overallValues);

  const ranking = validSites.map((x, i) => ({
    url: x.url,
    label: labels[i],
    overallScore: overallValues[i] === null ? NOT_AVAILABLE : overallValues[i],
    rank: overallRanks[i]
  })).sort((a, b) => (a.rank || 999) - (b.rank || 999));

  const winner = ranking.find(r => r.rank === 1) || null;

  // Strengths/weaknesses per site: which dimensions each site ranks #1 on
  // (strength) vs. ranks last on among sites that had data for that
  // dimension (weakness) — grounded entirely in the rank data above, never
  // an invented narrative.
  const perSiteAnalysis = validSites.map((x, i) => {
    const strengths = [];
    const weaknesses = [];
    dimensionResults.forEach(dim => {
      const entry = dim.values[i];
      if (entry.rank === 1) {
        strengths.push(`${dim.label} (${entry.display}${typeof entry.value === 'number' ? '' : ''}) — ranked #1 of ${dim.availableForCount}`);
      } else if (entry.rank !== null && entry.rank === dim.availableForCount && dim.availableForCount > 1) {
        weaknesses.push(`${dim.label} (${entry.display}) — ranked last (#${entry.rank} of ${dim.availableForCount})`);
      }
    });
    return {
      url: x.url,
      label: labels[i],
      strengths: strengths.length > 0 ? strengths : ["No dimension where this site ranks #1."],
      weaknesses: weaknesses.length > 0 ? weaknesses : ["No dimension where this site ranks last."]
    };
  });

  // Top actions to beat the strongest competitor, computed as sites[0]'s
  // ("your" site's) real gap vs. the current overall leader, across every
  // dimension where both have real data. Every action cites the actual
  // measured gap — nothing here is invented.
  const yourIndex = 0;
  const leaderEntry = ranking[0];
  const leaderIndex = validSites.findIndex(x => x.url === leaderEntry?.url);

  const actions = [];
  if (leaderIndex !== -1 && leaderIndex !== yourIndex) {
    dimensionResults.forEach(dim => {
      const yourEntry = dim.values[yourIndex];
      const leaderEntryDim = dim.values[leaderIndex];
      if (yourEntry.value === null || leaderEntryDim.value === null) return;
      const gap = leaderEntryDim.value - yourEntry.value;
      if (gap <= 0) return; // you're already ahead or tied on this dimension

      const maxPossible = dim.key === "coreWebVitals" || ["seo","geo","aeo","eeat","trust","authority","citation","internalLink","imageSeo","performance"].includes(dim.key) ? 100 : Math.max(leaderEntryDim.value, 1);
      actions.push({
        dimension: dim.label,
        yourValue: yourEntry.value,
        leaderValue: leaderEntryDim.value,
        gap: Math.round(gap * 100) / 100,
        priority: classifyGapPriority(gap, maxPossible),
        action: `Close the ${Math.round(gap * 100) / 100}-point gap in ${dim.label} versus ${leaderEntry.label} (currently ${yourEntry.value} vs their ${leaderEntryDim.value}).`
      });
    });
  }
  actions.sort((a, b) => {
    const order = { Critical: 0, High: 1, Medium: 2, Low: 3 };
    return order[a.priority] - order[b.priority] || b.gap - a.gap;
  });
  const topActions = actions.slice(0, 10);

  const executiveSummary = {
    sitesCompared: validSites.length,
    winner: winner ? { url: winner.url, label: winner.label, overallScore: winner.overallScore } : null,
    winnerReason: winner
      ? `${winner.label} leads overall with a score of ${winner.overallScore}, ranking #1 across ${dimensionResults.filter(d => d.leaderIndex === validSites.findIndex(x => x.url === winner.url)).length} of ${dimensionResults.length} measured dimensions.`
      : "No clear overall leader could be determined from available data.",
    ranking,
    perSiteAnalysis,
    topActionsToBeatLeader: topActions
  };

  return {
    success: true,
    sitesCompared: validSites.length,
    scopeNote: "Single-page comparisons; content/entity gaps are observed differences, not search demand or proven ranking gaps. CWV sources must match for meaningful comparisons.",
    pairwiseGaps,
    labels,
    urls: validSites.map(x => x.url),
    dimensions: dimensionResults,
    executiveSummary
  };
}

// =========================================================================
// ========== SECTION 15.5: SINGLE URL ANALYZER ORCHESTRATOR ==============
// =========================================================================

/**
 * Structured response for blocked/unreachable targets. Never includes
 * synthetic audit scores.
 */
export function buildBlockedPayload(url, crawl) {
  const pv = crawl?.pageValidation || {};
  return {
    success: false,
    browserRendering: crawl?.browserRendering || null,
    blocked: true,
    validationState: pv.state || "BLOCKED_PAGE",
    status: crawl?.status || 0,
    reason: pv.evidence || crawl?.blockCheck?.reason || "Target could not be crawled.",
    protectionType: pv.protectionType || crawl?.blockCheck?.system || "Unknown",
    evidence: pv.evidence || crawl?.blockCheck?.reason || "No further evidence captured.",
    validationConfidence: pv.confidenceScore ?? crawl?.reliability?.confidenceScore ?? 0,
    integrityScore: pv.integrityScore ?? 0,
    crawlMethod: crawl?.crawlMethod || "STANDARD_GET",
    crawlerMethodUsed: crawl?.crawlMethod || "STANDARD_GET",
    retryRecommendation: pv.retryRecommendation || "Retry the scan; if this persists, the target may require manual verification.",
    retryCount: safeNumber(crawl?.retryCount, 0),
    resolvedUrl: crawl?.finalUrl || url,
    crawlConfidence: crawl?.reliability?.confidenceScore ?? 0,
    crawlQuality: crawl?.reliability?.qualityScore ?? 0,
    blockSignals: safeArray(crawl?.blockCheck?.signals),
    redirectCount: safeNumber(crawl?.redirectCount, 0),
    stagesAttempted: safeArray(crawl?.stagesAttempted)
  };
}
/**
 * Bounds the in-memory scan cache to MAX_CACHE_ENTRIES using LRU-by-insertion
 * eviction, preventing unbounded memory growth under sustained traffic.
 */
function enforceScanCacheLimit() {
  while (scanCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = scanCache.keys().next().value;
    if (oldestKey === undefined) break;
    scanCache.delete(oldestKey);
  }
}

/**
 * Records a score data point for a URL in the in-memory trend database,
 * bounding both the number of points per URL and the number of tracked
 * URLs to keep memory usage predictable.
 */
function recordTrendPoint(cacheKey, payload) {
  if (!cacheKey) return;

  if (!trendDB[cacheKey] && Object.keys(trendDB).length >= MAX_TREND_URLS) {
    const oldestUrlKey = Object.keys(trendDB)[0];
    if (oldestUrlKey) delete trendDB[oldestUrlKey];
  }

  if (!trendDB[cacheKey]) trendDB[cacheKey] = [];

  trendDB[cacheKey].push({
    timestamp: new Date().toISOString(),
    overallAIVisibilityScore: payload.overallAIVisibilityScore,
    seoScore: payload.seoScore,
    aeoScore: payload.aeoScore,
    eeatScore: payload.eeatScore,
    authorityScore: payload.authorityScore,
    trustScore: payload.trustScore
  });

  if (trendDB[cacheKey].length > MAX_TREND_POINTS_PER_URL) {
    trendDB[cacheKey] = trendDB[cacheKey].slice(-MAX_TREND_POINTS_PER_URL);
  }
}

let runningAnalyses = 0;
export async function analyzeSingleUrl(url, ownerContext = {}) {
  if (ownerContext.userId && deletingAccountIds.has(String(ownerContext.userId))) return { success:false,blocked:true,reason:"Account deletion in progress." };
  if (runningAnalyses >= 5) return { success: false, blocked: true, reason: "Scanner capacity reached. Retry later." };
  runningAnalyses++;
  try { return await analyzeSingleUrlInternal(url, ownerContext); }
  finally { runningAnalyses--; }
}
async function analyzeSingleUrlInternal(url, ownerContext = {}) {
  const cacheKey = `${ownerContext.userId || "anonymous"}:${ownerContext.projectId || "none"}:${normalizeUrl(url)}`;
  if (!ownerContext.forceRefresh && scanCache.has(cacheKey)) {
    const entry = scanCache.get(cacheKey);
    if (Date.now() - entry.timestamp < CACHE_TTL_MS) {
      logger.info("CACHE", "serving_cached_scan", { url, cacheKey });
      const payload = structuredClone(entry.data);
      const saved = await saveReportToDatabase(payload, payload.crawl, ownerContext);
      payload.reportId = saved?._id || null;
      payload.persistence = { saved: Boolean(saved), fullReport: saved?.snapshotStatus === "complete", message: saved ? (saved.snapshotStatus === "complete" ? "Full report saved." : "Summary saved; the full result exceeded the storage limit.") : "Report could not be saved; result is available for this response only." };
      return payload;
    }
    scanCache.delete(cacheKey);
  }

  const startTime = Date.now();
  let crawl = null;
  try {
    crawl = await smartCrawl(url);
  } catch (err) {
    logger.error("ORCHESTRATOR", "smart_crawl_crashed", { url, error: err.message });
    return {
      success: false,
      blocked: true,
      status: 0,
      reason: `Crawler exception: ${err.message}`,
      crawlMethod: "STANDARD_GET",
      retryCount: 0,
      protectionType: "Crawler Exception",
      resolvedUrl: url
    };
  }

  const loadTimeMs = Date.now() - startTime;

  // Short real pages can lack navigation/metadata and still be analyzable.
  // Keep the validator's limited-content flag; challenges and error pages stop.
  const validationState = crawl?.pageValidation?.state;
  if ((crawl.blockCheck && crawl.blockCheck.blocked) || crawl?.pageValidation?.analyzable !== true) {
    logger.warn("ORCHESTRATOR", "target_blocked", { url, system: crawl.blockCheck?.system, validationState });
    const blockedPayload = buildBlockedPayload(url, crawl);
    return { ...blockedPayload, score: null, status: "BLOCKED", reason: blockedPayload.reason };
  }

  try {
    const $ = cheerio.load(crawl.html || "");
    const pageData = extractPageData($, crawl.html, crawl.finalUrl);
    const schemasDetected = auditPageSchemas($, crawl.html);
    pageData.schema = { ...pageData.schema, ...schemasDetected };
    const semanticEntities = extractSemanticEntities($, crawl.html, crawl.finalUrl, pageData);
    pageData.entityDetails.emails = semanticEntities.emails;
    pageData.entityDetails.phones = semanticEntities.phones;
    pageData.entityDetails.socialProfiles = semanticEntities.socialProfiles;

    // Kicked off now, awaited much later — Core Web Vitals via PageSpeed
    // Insights can be genuinely slow (real-world observed range: a few
    // seconds up to 30+ seconds for a full Lighthouse run). Racing it
    // against a bounded timeout here means it runs fully in parallel with
    // everything else below and can NEVER add latency beyond this cap to
    // the scan response — if it hasn't resolved in time, the scan simply
    // proceeds without it rather than making the user wait.
    const coreWebVitalsPromise = fetchCoreWebVitals(crawl.finalUrl);

    // Robots and sitemap detection are independent network calls; run them
    // concurrently rather than sequentially to cut orchestrator latency.
    const [robotsData, sitemapDataSeed] = await Promise.all([
      fetchRobotsTxt(crawl.finalUrl),
      (async () => null)()
    ]);
    const sitemapData = await detectSitemap(crawl.finalUrl, robotsData);
    void sitemapDataSeed;
    const mixedContent = detectMixedContent($, crawl.finalUrl);
    const brokenAssetData = await sampleBrokenAssets($, crawl.finalUrl, 6);
    const securityHeaders = analyzeSecurityHeaders(crawl.headers);
    pageData.securityHeaders = securityHeaders; // consumed by Trust scoring (Phase 2)

    const technicalSeoAudit = calculateTechnicalSeoScore({
      pageData,
      headers: crawl.headers,
      robotsData,
      sitemapData,
      redirectCount: crawl.redirectCount,
      httpVersion: crawl.httpVersion,
      mixedContent,
      brokenAssetData
    });
   const seoAudit = await calculateDynamicSeoScore(pageData, loadTimeMs, {
  robotsData,
  sitemapData,
  schemaAudit: schemasDetected
});
    const aeoAudit = calculateDynamicAeoScore(pageData, pageData.visibleText);
    const eeatAudit = analyzeEEATAdvanced($, pageData.visibleText, pageData);

    const phraseEvidence = pageData.contentEvidence.lexical;
    const clusters = phraseEvidence.clusters;
    // Phrase dictionaries describe observed words, not measured topical authority.
    const coveragePercent = null;

    const enrichedPageData = {
      ...pageData,
      resolvedUrl: crawl.finalUrl,
      topicalAuthority: { clusters, coveragePercent }
    };
    const contentQualityAudit = calculateContentQualityScore(pageData, $);
    const semanticSeoAudit = calculateSemanticSeoScore(enrichedPageData, clusters, coveragePercent);
    const authorityAudit = calculateDynamicAuthority(enrichedPageData);
    const trustAudit = scanDynamicTrustSignals($, crawl.html, crawl.finalUrl, enrichedPageData);
    const geoAudit = calculateGeoScore(pageData, semanticSeoAudit, authorityAudit, schemasDetected, aeoAudit.structuralAeoMetrics);

   const websiteType = inferWebsiteType(schemasDetected.detectedTypes, { ...pageData, resolvedUrl: crawl.finalUrl });
   const schemaBlock = buildSchemaRecommendations(schemasDetected.detectedTypes, pageData.title, pageData.metaDescription, crawl.finalUrl, websiteType);
    const imageSeoAudit = calculateImageSeoScore(pageData);
   const internalLinkAudit = calculateInternalLinkScoreDetailed(pageData.linkAnalysisDetail, seoAudit.brokenLinkSample, $);
    const localSeoAudit = calculateLocalSeoScore(pageData, schemasDetected);
    const aiEngineCitations = estimateAIEngineCitations({
      contentEvidence: pageData.contentEvidence,
      hasFAQ: schemasDetected.detectedTypes.some(t => String(t).toLowerCase() === "faqpage"),
      hasHowTo: schemasDetected.detectedTypes.some(t => String(t).toLowerCase() === "howto"),
      hasLocalBusiness: schemasDetected.detectedTypes.some(t => String(t).toLowerCase() === "localbusiness"),
      hasAuthor: eeatAudit.auditMetrics.hasAuthor,
      hasContact: eeatAudit.auditMetrics.hasContact,
      hasAbout: eeatAudit.auditMetrics.hasAbout,
      internalLinkScore: pageData.links.internalLinkScore,
      entityCoverage: clamp(pageData.entityDetails.totalEntityCount * 5, 10, 100),
      eeatScore: eeatAudit.score,
      topicalAuthorityScore: authorityAudit.authorityScore,
      wordCount: pageData.wordCount,
      listCount: pageData.listItemsCount,
      tableCount: pageData.tableRowsCount,
      externalLinksCount: pageData.links.external,
      hasDirectAnswer: aeoAudit.structuralAeoMetrics.hasDirectAnswer,
      hasLastModified: Boolean(pageData.modifiedDate),
      uniqueSchemas: schemasDetected.detectedTypes
    });

    for (const audit of [seoAudit,aeoAudit,eeatAudit,contentQualityAudit,semanticSeoAudit,authorityAudit,trustAudit,geoAudit,imageSeoAudit,internalLinkAudit,localSeoAudit]) contextualizeAudit(audit,pageData);

    // PHASE 16B — pure synthesis over already-computed audits, no new
    // crawling or scoring math.
    const contentOptimizer = calculateContentOptimizer({
      pageData, seoAudit, aeoAudit, eeatAudit, schemasDetected, contentQualityAudit,
      semanticSeoAudit, authorityAudit, trustAudit, imageSeoAudit, internalLinkAudit,
      aiEngineCitations, clusters, coveragePercent, recommendedSchemas: schemaBlock.missingSchemas
    });

    const assessedScores = [[seoAudit.score,.20],[aeoAudit.aeoScore,.30],[eeatAudit.score,.25],[authorityAudit.authorityScore,.15],[trustAudit.trustScore,.10]].filter(([score]) => typeof score === "number" && Number.isFinite(score));
    const assessedWeight = assessedScores.reduce((sum,[,weight]) => sum+weight,0);
    const finalAIVisibilityScore = assessedWeight ? clamp(Math.round(assessedScores.reduce((sum,[score,weight]) => sum+score*weight,0)/assessedWeight)) : null;

    // Collected last so it had the maximum possible time (up to the 12s
    // cap set when it was kicked off, near the top of this function) to
    // resolve in parallel with all the scoring work above.
    const psiData = await coreWebVitalsPromise;
    const coreWebVitalsAudit = calculateCoreWebVitalsScore(psiData);

    const brokenExternalLinkData = await sampleBrokenExternalLinks($, crawl.finalUrl);
    const technicalMonitor = generateTechnicalSeoMonitorReport({ pageData, resolvedUrl: crawl.finalUrl,
      robotsData, sitemapData, redirectCount: crawl.redirectCount, redirectChain: crawl.redirectChain,
      mixedContent, brokenAssetData, brokenLinkData: seoAudit.brokenLinkSample, brokenExternalLinkData,
      httpStatus: crawl.status, technicalSeoAudit });
    technicalMonitor.scopeNote = "Single page and bounded HEAD samples only. Unreachable/protected/HEAD-unsupported resources are unknown, not verified broken. Hreflang and remote canonical targets are not yet verified.";
    const evidenceTasks = contentOptimizer.priorityRoadmap.map((x,i) => ({id:`evidence_${i}`,title:x.item,description:`${x.action} Evidence: ${x.evidence}`,priority:x.priority,code:x.code,params:x.params,url:x.url,automaticExecution:false}));
    const technicalTasks = safeArray(technicalSeoAudit.metrics).filter(x => x.passed === false).map((x,i) => ({id:`technical_${i}`,title:x.metric,description:`${x.evidence} — ${x.recommendation}`,priority:"High",url:crawl.finalUrl,automaticExecution:false}));
    const performanceTasks = safeArray(coreWebVitalsAudit.metrics).filter(x => x.passed === false).map((x,i) => ({id:`performance_${i}`,title:x.metric,description:`${coreWebVitalsAudit.dataSource}: ${x.reason} — ${x.recommendation}`,priority:"High",url:crawl.finalUrl,automaticExecution:false}));
    const measuredTasks = [...evidenceTasks,...technicalTasks,...performanceTasks];
    const payload = {
      observedAt: new Date().toISOString(),
      success: true,
      status: "SUCCESS",
      blocked: false,
      resolvedUrl: crawl.finalUrl,
      requestedUrl: url,
      title: pageData.title,
      metaDescription: pageData.metaDescription,
      wordCount: pageData.wordCount,
      h1s: pageData.headings.h1s,
      links: pageData.links,
      h2s: pageData.headings.h2s,
      h3s: pageData.headings.h3s,
      keywords: tokenizeKeywords(pageData.visibleText, pageData.language),
      publishedDate: pageData.publishedDate,
      modifiedDate: pageData.modifiedDate,
      author: pageData.author,
      schemaCount: schemasDetected.schemaCount,
      technicalSeo: technicalSeoAudit,
      technicalMonitor,
      pageEvidence: analyzePageEvidence($, pageData, robotsData),
      contentEvidence: pageData.contentEvidence,
      trustEvidence: pageData.trustEvidence,
      analysisVersion: "2026-12-01-issue-checks-v4",
      mixedContent,
      brokenAssets: brokenAssetData,
      securityHeaders,
     schema: {
        detectedTypes: schemasDetected.detectedTypes,
        jsonLd: schemasDetected.jsonLd,
        microdata: schemasDetected.microdata,
        rdfa: schemasDetected.rdfa,
        validation: schemasDetected.validation,
        richResultEligibility: schemasDetected.richResultEligibility
      },
      websiteType,
      crawl: {
        method: crawl.crawlMethod,
        status: crawl.status,
        contentSize: crawl.contentLength,
        url: crawl.finalUrl,
        duration: loadTimeMs,
        retryCount: crawl.retryCount,
        infiniteScrollDetected: crawl.infiniteScrollDetected,
        redirectCount: crawl.redirectCount,
        confidenceScore: crawl.reliability?.confidenceScore,
        qualityScore: crawl.reliability?.qualityScore
      },
      pageValidation: {
        state: crawl.pageValidation?.state,
        limitedContent: validationState === "PARTIAL_PAGE",
        evidence: crawl.pageValidation?.evidence,
        integrityScore: crawl.pageValidation?.integrityScore,
        confidenceScore: crawl.pageValidation?.confidenceScore
      },
      robots: {
        found: robotsData.found,
        disallowedPaths: robotsData.disallowedPaths
      },
      sitemap: sitemapData,
      seoScore: seoAudit.score,
      aeoScore: aeoAudit.aeoScore,
      geoScore: geoAudit.score,
      eeatScore: eeatAudit.score,
      authorityScore: authorityAudit.authorityScore,
      trustScore: trustAudit.trustScore,
      citationScore: aiEngineCitations.citationProbability,
      overallAIVisibilityScore: finalAIVisibilityScore,
      potentialAIVisibility: null,
      evidenceNotice: "SEO/GEO/AEO and AI readiness are heuristic page-level assessments. No live AI citations, rankings or search volumes were measured.",
      entities: pageData.entities,
      entityDetails: pageData.entityDetails,
      seo: buildStandardizedScoreOutput(seoAudit, 20),
      aeo: {
        ...buildStandardizedScoreOutput(aeoAudit, 30),
        score: aeoAudit.aeoScore,
        readabilityScore: aeoAudit.readabilityScore,
        avgSentenceLength: aeoAudit.avgSentenceLength,
        simulations: aeoAudit.simulations
      },
      geo: buildStandardizedScoreOutput(geoAudit, 100),
      eeat: buildStandardizedScoreOutput(eeatAudit, 25),
      citation: aiEngineCitations,
      authority: buildStandardizedScoreOutput(authorityAudit, 15),
      trust: buildStandardizedScoreOutput(trustAudit, 10),
      audit: {
        seo: seoAudit,
        aeo: {
          score: aeoAudit.aeoScore,
          readabilityScore: aeoAudit.readabilityScore,
          avgSentenceLength: aeoAudit.avgSentenceLength,
          simulations: aeoAudit.simulations
        },
        eeat: eeatAudit,
        aiCitations: aiEngineCitations
      },
      topicalAuthority: {
        authorityScore: authorityAudit.authorityScore,
        status: authorityAudit.status,
        clusters,
        coveragePercent
      },
      semantic: {
        entities: pageData.entityDetails,
        clusters,
        coveragePercent
      },
      trustSignals: {
        trustScore: trustAudit.trustScore,
        status: trustAudit.status,
        factors: trustAudit.factors,
        issues: trustAudit.issues
      },
      imageSeo: imageSeoAudit,
      coreWebVitals: coreWebVitalsAudit,
      contentOptimizer,
      internalLinkDetail: internalLinkAudit,
      contentQuality: contentQualityAudit,
      semanticSeoDetail: semanticSeoAudit,
      localSEO: {
        localScore: localSeoAudit.score,
        applicable: localSeoAudit.applicable,
        scope: localSeoAudit.scope,
        observations: localSeoAudit.observations,
        consistencyVerified: false,
        napConsistency: localSeoAudit.metrics.find(m => m.metric.includes("Name/Address/Phone"))?.reason,
        mapDetected: localSeoAudit.metrics.find(m => m.metric.includes("Maps"))?.passed || false,
        localBusinessSchemaDetected: localSeoAudit.metrics.find(m => m.metric.includes("LocalBusiness"))?.passed || false,
        metrics: localSeoAudit.metrics
      },
      recommendedSchemas: schemaBlock.missingSchemas,
      schemaRecommendationsBlock: schemaBlock.schemaGeneratorCode,
      roadmap: measuredTasks.map(x => `${x.priority}: ${x.title} — ${x.description} (${x.url})`),
      aiAutopilot: measuredTasks,
      autopilot: { tasks: measuredTasks }
    };

    payload.topFixes = buildTopFixes(payload);
    scanCache.set(cacheKey, { timestamp: Date.now(), data: payload });
    enforceScanCacheLimit();

    // Persist the completed report to MongoDB, best-effort. This never
    // throws (see saveReportToDatabase) and never prevents the scan result
    // from being returned to the caller, even if MongoDB is unreachable.
    const savedReportDoc = await saveReportToDatabase(payload, crawl, ownerContext);
    payload.reportId = savedReportDoc?._id || null;
    payload.persistence = { saved: Boolean(savedReportDoc), fullReport: savedReportDoc?.snapshotStatus === "complete", message: savedReportDoc ? (savedReportDoc.snapshotStatus === "complete" ? "Full report saved." : "Summary saved; the full result exceeded the storage limit.") : "Report could not be saved; result is available for this response only." };

    return payload;
  } catch (err) {
    logger.error("ORCHESTRATOR", "compilation_parser_error", { url, error: err.message, stack: err.stack });
    return {
      success: false,
      blocked: true,
      status: crawl?.status || 0,
      reason: `Parser exception: ${err.message}`,
      crawlMethod: crawl?.crawlMethod || "STANDARD_GET",
      retryCount: safeNumber(crawl?.retryCount, 0),
      protectionType: "Parser Exception",
      resolvedUrl: crawl?.finalUrl || url
    };
  }
}

// =========================================================================
// ========== SECTION 15.9: SITE-WIDE MULTI-PAGE CRAWL ORCHESTRATION =======
// =========================================================================

/**
 * Real cross-page duplicate-title/meta-description detection. Single-page
 * scans could only ever check duplication WITHIN one page's own paragraphs
 * (see detectInternalDuplication) and explicitly said cross-page duplicate
 * content required a full-site crawl. This is that full-site crawl —
 * grouping pages that share an identical title or meta description.
 */
function findCrossPageDuplicates(pageResults) {
  const titleGroups = new Map();
  const metaGroups = new Map();

  pageResults.forEach(p => {
    if (p.status !== "success") return;
    const titleKey = safeText(p.title).toLowerCase().trim();
    const metaKey = safeText(p.metaDescription).toLowerCase().trim();
    if (titleKey) {
      if (!titleGroups.has(titleKey)) titleGroups.set(titleKey, []);
      titleGroups.get(titleKey).push(p.url);
    }
    if (metaKey) {
      if (!metaGroups.has(metaKey)) metaGroups.set(metaKey, []);
      metaGroups.get(metaKey).push(p.url);
    }
  });

  const duplicateTitleGroups = [...titleGroups.entries()]
    .filter(([, urls]) => urls.length > 1)
    .map(([title, urls]) => ({ title, urls }));

  const duplicateMetaGroups = [...metaGroups.entries()]
    .filter(([, urls]) => urls.length > 1)
    .map(([metaDescription, urls]) => ({ metaDescription, urls }));

  return { duplicateTitleGroups, duplicateMetaGroups };
}

/**
 * Real cross-page orphan-page detection. Single-page scans could only
 * flag a heuristic "risk" based on unique-destination count within one
 * page. With multiple pages actually crawled, this builds a genuine
 * inbound-link graph across every crawled page and identifies pages that
 * received zero internal links from any OTHER crawled page.
 */
function findOrphanPages(pageResults, rootUrl) {
  const inboundCounts = new Map();
  pageResults.forEach(p => inboundCounts.set(normalizeUrl(p.url), 0));

  pageResults.forEach(p => {
    if (p.status !== "success" || !p.internalLinkTargets) return;
    p.internalLinkTargets.forEach(targetPath => {
      let origin = "https://";
      try { origin = new URL(rootUrl).protocol + "//"; } catch {}
      const norm = normalizeUrl(targetPath.startsWith("http") ? targetPath : origin + targetPath);
      if (inboundCounts.has(norm) && normalizeUrl(p.url) !== norm) {
        inboundCounts.set(norm, (inboundCounts.get(norm) || 0) + 1);
      }
    });
  });

  const rootNorm = normalizeUrl(rootUrl);
  return pageResults
    .filter(p => p.status === "success" && normalizeUrl(p.url) !== rootNorm && (inboundCounts.get(normalizeUrl(p.url)) || 0) === 0)
    .map(p => p.url);
}

/**
 * Runs a complete site-wide crawl job to completion, updating the
 * SiteCrawlJob document as it progresses. Designed to be invoked
 * fire-and-forget from the POST /site-crawl route (never awaited by the
 * HTTP response) — all errors are caught and recorded on the job document
 * rather than ever throwing out of this function.
 */
export async function runSiteCrawlJob(jobId) {
  activeSiteCrawlJobIds.add(jobId);
  const CONCURRENCY = 3;

  try {
    const job = await SiteCrawlJob.findById(jobId);
    if (!job) return;

    job.status = "running";
    job.startedAt = new Date();
    await job.save();

    const ownerContext = { userId: job.userId };

    // Page 1: the root URL. Its own link analysis feeds page discovery.
    const rootResult = await analyzeSingleUrl(job.rootUrl, ownerContext);
    const homepageLinkMap = rootResult?.links?.linkMap || null;

    const discovery = await discoverSitePages(job.rootUrl, job.maxPages, homepageLinkMap);
    job.discoveredUrls = discovery.urls;
    job.discoveryMethod = discovery.method;
    await job.save();

    const remainingUrls = discovery.urls.slice(1); // root already analyzed above
    const pageResults = [];

    const recordPageResult = (url, data) => {
      if (!data || data.blocked) {
        pageResults.push({
          url,
          status: data?.blocked ? "blocked" : "error",
          error: data?.reason || "Unknown failure",
          internalLinkTargets: []
        });
        return;
      }
      pageResults.push({
        url,
        status: "success",
        title: data.title,
        metaDescription: data.metaDescription,
        overallScore: data.overallAIVisibilityScore,
        seoScore: data.seoScore,
        geoScore: data.geoScore,
        aeoScore: data.aeoScore,
        eeatScore: data.eeatScore,
        trustScore: data.trustScore,
        authorityScore: data.authorityScore,
        citationScore: data.citationScore,
        wordCount: data.wordCount,
        reportId: data.reportId || null,
        internalLinkTargets: Object.keys(data.links?.linkMap || {})
      });
    };

    recordPageResult(job.rootUrl, rootResult);

    // Bounded-concurrency crawl of the remaining discovered pages, so a
    // 10-25 page audit doesn't either serialize into minutes-long latency
    // or spin up unbounded simultaneous Playwright instances.
    let cursor = 0;
    async function worker() {
      while (cursor < remainingUrls.length) {
        const myIndex = cursor++;
        const url = remainingUrls[myIndex];
        try {
          const result = await analyzeSingleUrl(url, ownerContext);
          recordPageResult(url, result);
        } catch (err) {
          pageResults.push({ url, status: "error", error: err.message, internalLinkTargets: [] });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, remainingUrls.length) }, worker));

    const successfulPages = pageResults.filter(p => p.status === "success");
    const avg = (field) => {
      const vals = successfulPages.map(p => p[field]).filter(v => typeof v === "number");
      return vals.length > 0 ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    };

    const { duplicateTitleGroups, duplicateMetaGroups } = findCrossPageDuplicates(pageResults);
    const orphanPages = findOrphanPages(pageResults, job.rootUrl);
    const thinContentPages = successfulPages
      .filter(p => typeof p.wordCount === "number" && p.wordCount < 300)
      .map(p => ({ url: p.url, wordCount: p.wordCount }));

    job.pages = pageResults.map(p => ({
      url: p.url,
      status: p.status,
      title: p.title || null,
      overallScore: p.overallScore ?? null,
      seoScore: p.seoScore ?? null,
      geoScore: p.geoScore ?? null,
      aeoScore: p.aeoScore ?? null,
      eeatScore: p.eeatScore ?? null,
      trustScore: p.trustScore ?? null,
      authorityScore: p.authorityScore ?? null,
      citationScore: p.citationScore ?? null,
      wordCount: p.wordCount ?? null,
      reportId: p.reportId || null,
      error: p.error || null
    }));

    job.siteWideFindings = {
      pagesCrawled: successfulPages.length,
      pagesFailed: pageResults.length - successfulPages.length,
      averages: {
        seoScore: avg("seoScore"),
        geoScore: avg("geoScore"),
        aeoScore: avg("aeoScore"),
        eeatScore: avg("eeatScore"),
        trustScore: avg("trustScore"),
        authorityScore: avg("authorityScore"),
        citationScore: avg("citationScore")
      },
      duplicateTitleGroups,
      duplicateMetaGroups,
      orphanPages,
      thinContentPages
    };

    job.status = "completed";
    job.completedAt = new Date();
    await job.save();

    logger.info("SITE_CRAWL", "job_completed", { jobId, pagesCrawled: successfulPages.length, pagesFailed: pageResults.length - successfulPages.length });
  } catch (err) {
    logger.error("SITE_CRAWL", "job_failed", { jobId, error: err.message, stack: err.stack });
    try {
      await SiteCrawlJob.findByIdAndUpdate(jobId, { status: "failed", errorMessage: err.message, completedAt: new Date() });
    } catch (updateErr) {
      logger.error("SITE_CRAWL", "job_failure_persist_failed", { jobId, error: updateErr.message });
    }
  } finally {
    activeSiteCrawlJobIds.delete(jobId);
  }
}

// =========================================================================
// ========== SECTION 16: API ROUTING SYSTEM ===============================
// =========================================================================

/**
 * Shared query-param validator for the two-URL comparison-style endpoints
 * (/compare, /content-gap, /gap-analysis, /keyword-theft).
 */
function validateComparisonParams(req, res) {
  const { url, competitor } = req.query;
  if (!safeText(url) || !safeText(competitor)) {
    res.status(400).json({ success: false, status: "ERROR", message: "Both 'url' and 'competitor' query parameters are required." });
    return null;
  }

  const normalizedUrl = enforceSecureUrl(url);
  const normalizedComp = enforceSecureUrl(competitor);

  if (!normalizedUrl || !normalizedComp) {
    res.status(400).json({ success: false, status: "ERROR", message: "Invalid or unsafe target domain parameters received." });
    return null;
  }

  return { normalizedUrl, normalizedComp };
}

app.get("/", (req, res) => {
  try {
    res.sendFile(path.join(publicDir, "index.html"));
  } catch (err) {
    logger.error("API", "root_path_failed", { error: err.message });
    res.status(500).json({ success: false, error: "Root path configuration error" });
  }
});

app.get("/health/ready", (req, res) => res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ ready: mongoose.connection.readyState === 1 }));

app.get("/api/status", (req, res) => {
  res.json({
    status: "running",
    tool: "AI Visibility SaaS Platform",
    version: "10.4-beta-google-ready",
    ai: {mode:"local-only",externalModelCalls:false,paidFallbacks:false},
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime())
  });
});

// =========================================================================
// ========== SECTION 15.7: USER ACCOUNT ROUTES ============================
// =========================================================================

const authRequestWindows = new Map();
app.use("/auth", (req, res, next) => {
  const now = Date.now();
  for (const [ip, record] of authRequestWindows) if (record.until <= now) authRequestWindows.delete(ip);
  if (authRequestWindows.size > 5000) return res.status(503).json({ success: false, message: "Retry later." });
  const record = authRequestWindows.get(req.ip) || { count: 0, until: now + 60000 };
  authRequestWindows.set(req.ip, record);
  if (++record.count > 20) return res.status(429).json({ success: false, message: "Too many account requests. Retry later." });
  next();
});
app.post("/auth/register", asyncHandler(async (req, res) => {
  const email = safeText(req.body?.email).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required." });
  }
  if (!password || password.length < 8 || Buffer.byteLength(password) > 72) {
    return res.status(400).json({ success: false, message: "Password must be at least 8 characters and at most 72 UTF-8 bytes." });
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ success: false, message: "Account creation is temporarily unavailable (database not connected)." });
  }

  try {
    const existing = await User.findOne({ email });
    if (existing) {
      return res.status(409).json({ success: false, message: "An account with this email already exists." });
    }

    const passwordHash = await hashPassword(password);
    const apiKey = generateApiKey();
    const user = await User.create({ email, passwordHash, apiKey });
    const token = signAuthToken(user);
    setSession(res, token);

    logger.info("AUTH", "user_registered", { email });
    res.status(201).json({ success: true, token, apiKey: user.apiKey, plan: user.billingSubscriptionId ? effectivePremiumPlan(user) : user.plan, email: user.email });
  } catch (err) {
    logger.error("AUTH", "register_failed", { error: err.message });
    if (err.code === 11000) return res.status(409).json({ success: false, message: "An account with this email already exists." });
    res.status(500).json({ success: false, message: "Registration failed due to an internal error." });
  }
}));

app.post("/auth/login", asyncHandler(async (req, res) => {
  const email = safeText(req.body?.email).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const ip = safeText(req.ip) || "unknown-client";

  if (!email || !password || email.length > 254 || Buffer.byteLength(password) > 72) {
    return res.status(400).json({ success: false, message: "Email and password are required." });
  }

  const lockedUntil = isLoginLocked(ip, email);
  if (lockedUntil) {
    const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      status: "TOO_MANY_ATTEMPTS",
      message: `Too many failed login attempts. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`
    });
  }

  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ success: false, message: "Login is temporarily unavailable (database not connected)." });
  }

  try {
    const user = await User.findOne({ email });
    if (!user) {
      recordFailedLogin(ip, email);
      return res.status(401).json({ success: false, message: "Invalid email or password." });
    }
    const valid = await verifyPasswordHash(password, user.passwordHash);
    if (!valid) {
      recordFailedLogin(ip, email);
      return res.status(401).json({ success: false, message: "Invalid email or password." });
    }

    resetLoginAttempts(ip, email);
    const token = signAuthToken(user);
    setSession(res, token);
    logger.info("AUTH", "user_logged_in", { email });
    res.json({ success: true, token, apiKey: user.apiKey, plan: user.billingSubscriptionId ? effectivePremiumPlan(user) : user.plan, email: user.email });
  } catch (err) {
    logger.error("AUTH", "login_failed", { error: err.message });
    res.status(500).json({ success: false, message: "Login failed due to an internal error." });
  }
}));

app.post("/auth/logout", requireAuth, asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.authUser._id }, { $inc: { sessionVersion: 1 } });
  res.clearCookie("aegis_session", { path: "/" });
  res.json({ success: true });
}));
installPremiumRoutes(app, { User, Report, requireAuth });
installAccountRoutes(app, { User, Report, Project, SiteCrawlJob, requireAuth, asyncHandler,
  hashPassword, verifyPasswordHash, generateApiKey, activeSiteCrawlJobIds, scanCache, logger, hasActiveAnalyses: () => runningAnalyses > 0 || pendingSiteCrawlReservations > 0 });

const { limit: freeWorkflowLimit } = installFreeWorkflows(app, { Project, Report, requireAuth, asyncHandler });
installSearchConsoleRoutes(app, { User, Project, requireAuth, asyncHandler, authStamp, limit: freeWorkflowLimit });

app.get("/auth/me", asyncHandler(async (req, res) => {
  const token = requestToken(req);
  const decoded = token ? verifyAuthToken(token) : null;

  if (!decoded?.sub || !mongoose.Types.ObjectId.isValid(decoded.sub)) {
    return res.status(401).json({ success: false, message: "Invalid or missing authentication token." });
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ success: false, message: "Account lookup is temporarily unavailable (database not connected)." });
  }

  try {
    const user = await User.findById(decoded.sub);
    if (!user || !sessionMatches(user, decoded)) {
      return res.status(404).json({ success: false, message: "Account not found." });
    }
    res.json({
      success: true,
      email: user.email,
      plan: user.billingSubscriptionId ? effectivePremiumPlan(user) : user.plan,
      apiKey: user.apiKey,
      scansToday: user.scansToday,
      createdAt: user.createdAt
    });
  } catch (err) {
    logger.error("AUTH", "me_lookup_failed", { error: err.message });
    res.status(500).json({ success: false, message: "Account lookup failed." });
  }
}));

// Read an already-completed result without reserving quota, crawling or writing data.
// The same account/project cache scope is used by the analysis pipeline.
app.get("/scan-result", requireAuth, asyncHandler(async (req, res) => {
  const normalized = enforceSecureUrl(req.query.url);
  if (!normalized) return res.status(400).json({ success: false, message: "Provide a valid public website URL." });
  let projectId = "none";
  if (req.query.projectId) {
    if (!mongoose.Types.ObjectId.isValid(req.query.projectId)) return res.status(400).json({ success: false, message: "Invalid project." });
    const project = await Project.findOne({ _id: req.query.projectId, userId: req.authUser._id });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });
    projectId = String(project._id);
  }
  const entry = scanCache.get(`${req.authUser._id}:${projectId}:${normalizeUrl(normalized)}`);
  if (!entry || Date.now() - entry.timestamp >= CACHE_TTL_MS) {
    return res.status(404).json({ success: false, message: "No recent completed result is available. Check Reports for the saved summary. No new scan was started." });
  }
  res.json({ ...entry.data, recovered: true });
}));

app.get("/scan", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url } = req.query;
  if (!safeText(url)) {
    return res.status(400).json({ success: false, status: "ERROR", message: "Target URL parameter is required." });
  }

  const normalized = enforceSecureUrl(url);
  if (!normalized) {
    return res.status(400).json({ success: false, status: "ERROR", message: "Malformed target domain, unsafe host, or invalid TLD received." });
  }

  const cacheKey = normalizeUrl(normalized);
  if (activeScans.has(cacheKey)) {
    const startTime = activeScans.get(cacheKey);
    if (Date.now() - startTime < 60000) {
      return res.status(409).json({ success: false, status: "ALREADY_SCANNING", message: "A scan is already in progress for this URL." });
    } else {
      activeScans.delete(cacheKey);
    }
  }

  activeScans.set(cacheKey, Date.now());

  try {
    const projectId = req.scanProjectId || null;
    const data = await analyzeSingleUrl(normalized, { userId: req.user?._id || null, projectId, forceRefresh: req.query.refresh === "true" });


    if (data && data.blocked) {
      return res.status(200).json(data);
    }

    res.json(data);
  } finally {
    activeScans.delete(cacheKey);
  }
}));

app.get("/compare", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const validated = validateComparisonParams(req, res);
  if (!validated) return;
  const { normalizedUrl, normalizedComp } = validated;

  const results = await Promise.allSettled([
    analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null }),
    analyzeSingleUrl(normalizedComp, { userId: req.user?._id || null })
  ]);

  const site1 = results[0].status === "fulfilled" ? results[0].value : null;
  const site2 = results[1].status === "fulfilled" ? results[1].value : null;

  if (results[0].status === "rejected") {
    logger.error("API", "compare_site1_failed", { url: normalizedUrl, error: results[0].reason?.message });
  }
  if (results[1].status === "rejected") {
    logger.error("API", "compare_site2_failed", { url: normalizedComp, error: results[1].reason?.message });
  }

  if (!site1 || !site2 || site1.blocked || site2.blocked) {
    return res.status(200).json({
      success: false,
      competitorBlocked: true,
      reason: "Comparison unavailable: One or both targets blocked or returned invalid payload parameters."
    });
  }


  const comparativeResult = compareTargetToCompetitor(site1, site2);

  res.json({
    status: "SUCCESS",
    success: true,
    comparison: comparativeResult,
    scores: {
      site1: site1?.overallAIVisibilityScore || 0,
      site2: site2?.overallAIVisibilityScore || 0
    },
    audit: site1.audit || {},
    entities: site1.entities || [],
    schema: site1.schema || "",
    roadmap: site1.roadmap || []
  });
}));

/**
 * PHASE 16A — Enterprise multi-site comparison, entirely additive. Accepts
 * 2-5 URLs (comma-separated) and reuses the exact same analyzeSingleUrl
 * pipeline as every other endpoint — no new crawling logic, no paid APIs.
 * The existing /compare route above is completely untouched and continues
 * to serve the original 2-URL contract exactly as before.
 */
app.get("/compare-multi", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const rawUrls = safeText(req.query.urls).split(",").map(u => u.trim()).filter(Boolean);

  if (rawUrls.length < 2) {
    return res.status(400).json({ success: false, status: "ERROR", message: "At least 2 URLs are required (comma-separated in the 'urls' parameter)." });
  }
  if (rawUrls.length > 5) {
    return res.status(400).json({ success: false, status: "ERROR", message: "A maximum of 5 URLs can be compared at once." });
  }

  const normalizedUrls = rawUrls.map(u => enforceSecureUrl(u));
  const invalidIndex = normalizedUrls.findIndex(u => !u);
  if (invalidIndex !== -1) {
    return res.status(400).json({ success: false, status: "ERROR", message: `URL #${invalidIndex + 1} ("${rawUrls[invalidIndex]}") is invalid or unsafe.` });
  }

  const results = await Promise.allSettled(
    normalizedUrls.map(u => analyzeSingleUrl(u, { userId: req.user?._id || null }))
  );

  results.forEach((r, i) => {
    if (r.status === "rejected") {
      logger.error("API", "compare_multi_site_failed", { url: normalizedUrls[i], error: r.reason?.message });
    }
  });

  const sites = results.map(r => (r.status === "fulfilled" ? r.value : null));
  const successfulCount = sites.filter(s => s && !s.blocked).length;

  if (successfulCount < 2) {
    return res.status(200).json({
      success: false,
      reason: `Only ${successfulCount} of ${normalizedUrls.length} site(s) could be successfully analyzed. At least 2 are required for comparison.`,
      siteStatuses: sites.map((s, i) => ({ url: normalizedUrls[i], blocked: !s || s.blocked, reason: s?.reason || "Analysis failed." }))
    });
  }


  const comparison = compareMultipleSites(sites, normalizedUrls);

  res.json({
    status: "SUCCESS",
    success: comparison.success,
    ...comparison
  });
}));

app.get("/content-gap", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const validated = validateComparisonParams(req, res);
  if (!validated) return;
  const { normalizedUrl, normalizedComp } = validated;

  const [userData, compData] = await Promise.all([
    analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null }),
    analyzeSingleUrl(normalizedComp, { userId: req.user?._id || null })
  ]);

  if (!userData || !compData || userData.blocked || compData.blocked) {
    return res.json({
      success: false,
      status: "BLOCKED",
      competitorBlocked: true,
      reason: "Gap analysis unavailable: One or both target engines failed or were blocked."
    });
  }

  const comparativeResult = compareTargetToCompetitor(userData, compData);

  res.json({
    status: "SUCCESS",
    success: true,
    scores: {
      userScore: userData?.overallAIVisibilityScore || 0,
      compScore: compData?.overallAIVisibilityScore || 0
    },
    audit: userData.audit || {},
    entities: userData.entities || [],
    schema: userData.schema || "",
    roadmap: userData.roadmap || [],
    keywordGap: {
      competitorKeywords: safeArraySlice(comparativeResult.gaps?.keywordGaps, 0, 5),
      missingKeywords: safeArraySlice(comparativeResult.gaps?.keywordGaps, 5, 10),
      opportunityKeywords: safeArraySlice(comparativeResult.gaps?.keywordGaps, 10, 15)
    },
    comparison: comparativeResult
  });
}));

app.get("/gap-analysis", authenticateAndRateLimit, (req, res) => {
  const { url, competitor } = req.query;
  if (!safeText(url) || !safeText(competitor)) {
    return res.status(400).json({ success: false, error: "Both 'url' and 'competitor' parameters are required." });
  }
  res.redirect(`/content-gap?url=${encodeURIComponent(url)}&competitor=${encodeURIComponent(competitor)}`);
});

app.get("/roadmap", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url } = req.query;
  if (!safeText(url)) return res.status(400).json({ success: false, error: "URL parameter required" });
  const normalizedUrl = enforceSecureUrl(url);
  if (!normalizedUrl) {
    return res.status(400).json({ success: false, error: "Invalid or unsafe URL structure received" });
  }

  const data = await analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null });
  if (!data || data.blocked) {
    return res.json(data);
  }

  res.json({
    status: "SUCCESS",
    success: true,
    scores: {
      currentAIVisibility: data.overallAIVisibilityScore || 0,
      potentialAIVisibility: data.potentialAIVisibility ?? null
    },
    audit: data.audit || {},
    entities: data.entities || [],
    schema: data.schema || "",
    roadmap: data.roadmap || []
  });
}));

app.get("/keyword-theft", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const validated = validateComparisonParams(req, res);
  if (!validated) return;
  const { normalizedUrl, normalizedComp } = validated;

  const [userData, compData] = await Promise.all([
    analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null }),
    analyzeSingleUrl(normalizedComp, { userId: req.user?._id || null })
  ]);

  if (!userData || !compData || userData.blocked || compData.blocked) {
    return res.json({
      success: false,
      status: "BLOCKED",
      competitorBlocked: true,
      reason: "Keyword theft analysis unavailable due to crawl block limits."
    });
  }

  const userKeywords = safeArray(userData.keywords).map(k => String(k).toLowerCase());
  const compKeywords = safeArray(compData.keywords);

  const contentComparison = compareTargetToCompetitor(userData, compData).gaps.contentComparison;
  const stolenKeywords = (contentComparison.available ? compKeywords : [])
    .filter(k => !userKeywords.includes(String(k).toLowerCase()))
    .map(k => {
      const diff = getKeywordDifficulty(k);
      return {
        keyword: String(k),
        source: "Observed competitor page text, absent from target top terms; no ranking data connected",
        searchVolume: null,
        difficulty: diff,
        opportunityScore: getKeywordOpportunity(diff)
      };
    });

  res.json({
    status: "SUCCESS",
    success: true,
    stolenKeywords: stolenKeywords.slice(0, 10),
    contentComparison,
    scores: {
      userScore: userData.overallAIVisibilityScore || 0,
      competitorScore: compData.overallAIVisibilityScore || 0
    }
  });
}));

export function buildObservedContentBrief(data) {
  const evidence = data.contentEvidence;
  return {
    targetWordCount: null,
    wordCountNote: "No target length can be established from one page without a relevant editorial/research brief.",
    observedWordCount: data.wordCount ?? null,
    title: evidence?.titleDraft?.text || data.title || evidence?.topic || null,
    titleSource: evidence?.titleDraft ? "Observed H1 draft" : "Observed page title/topic",
    recommendedHeadings: (evidence?.answers || []).filter(x => x.question && !x.answerObserved).map(x => x.heading),
    targetKeywords: safeArraySlice(data.keywords, 0, 8),
    keywordMethod: "Observed terms only; no search demand or ranking claims.",
    recommendedSchemas: [],
    schemaNote: "Only select schema after confirming page purpose and required visible facts; no universal FAQ/HowTo prescription.",
    contentEvidence: evidence || null
  };
}

app.get("/content-brief", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url } = req.query;
  if (!safeText(url)) return res.status(400).json({ success: false, error: "URL parameter required" });
  const normalizedUrl = enforceSecureUrl(url);
  if (!normalizedUrl) return res.status(400).json({ success: false, error: "Invalid or unsafe URL structure received" });

  const data = await analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null });
  if (!data || data.blocked) {
    return res.json(data);
  }

  res.json({
    status: "SUCCESS",
    success: true,
    title: data.title,
    brief: buildObservedContentBrief(data)
  });
}));

app.get("/autopilot", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url } = req.query;
  if (!safeText(url)) return res.status(400).json({ success: false, error: "URL parameter required" });
  const normalizedUrl = enforceSecureUrl(url);
  if (!normalizedUrl) return res.status(400).json({ success: false, error: "Invalid or unsafe URL structure received" });

  const data = await analyzeSingleUrl(normalizedUrl, { userId: req.user?._id || null });
  if (!data || data.blocked) {
    return res.json(data);
  }

  res.json({
    status: "SUCCESS",
    success: true,
    autopilot: { tasks: data.aiAutopilot || [] }
  });
}));

// =========================================================================
// ========== SECTION 16.6: DASHBOARD, REPORTS & USER HISTORY ==============
// =========================================================================

app.get("/dashboard/stats", requireAuth, asyncHandler(async (req, res) => {
  const userId = req.authUser._id;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [totalScans, todaysScans, aggregateResult] = await Promise.all([
    Report.countDocuments({ userId }),
    Report.countDocuments({ userId, scanDate: { $gte: startOfDay } }),
    Report.aggregate([
      { $match: { userId } },
      {
        $group: {
          _id: null,
          avgSeoScore: { $avg: "$seoScore" },
          avgGeoScore: { $avg: "$geoScore" },
          avgAeoScore: { $avg: "$aeoScore" },
          avgEeatScore: { $avg: "$eeatScore" },
          avgTrustScore: { $avg: "$trustScore" },
          avgAuthorityScore: { $avg: "$authorityScore" },
          avgCitationScore: { $avg: "$citationScore" }
        }
      }
    ])
  ]);

  // With zero reports, the $group stage produces no output document at
  // all — averages are reported as null (no data yet), never fabricated
  // as zero, so the dashboard can render an honest empty state.
  const agg = aggregateResult[0] || {};
  const round = (v) => (v === undefined || v === null ? null : Math.round(v));

  res.json({
    success: true,
    totalScans,
    todaysScans,
    averages: {
      seoScore: round(agg.avgSeoScore),
      geoScore: round(agg.avgGeoScore),
      aeoScore: round(agg.avgAeoScore),
      eeatScore: round(agg.avgEeatScore),
      trustScore: round(agg.avgTrustScore),
      authorityScore: round(agg.avgAuthorityScore),
      citationScore: round(agg.avgCitationScore)
    }
  });
}));

const REPORT_SORTABLE_FIELDS = ["scanDate", "seoScore", "geoScore", "aeoScore", "eeatScore", "trustScore", "authorityScore", "citationScore", "overallScore"];

app.get("/reports", requireAuth, asyncHandler(async (req, res) => {
  const userId = req.authUser._id;
  const page = Math.min(10000, Math.max(1, Math.floor(safeNumber(req.query.page, 1))));
  const limit = Math.min(100, Math.max(1, Math.floor(safeNumber(req.query.limit, 20))));
  const sortField = REPORT_SORTABLE_FIELDS.includes(req.query.sortBy) ? req.query.sortBy : "scanDate";
  const sortDir = req.query.sortDir === "asc" ? 1 : -1;

  const filter = { userId };
  if (safeText(req.query.projectId) && mongoose.Types.ObjectId.isValid(req.query.projectId)) {
    filter.projectId = req.query.projectId;
  }
  if (safeText(req.query.search)) {
    filter.url = { $regex: safeText(req.query.search).slice(0, 200).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  }

  const [total, reports] = await Promise.all([
    Report.countDocuments(filter),
    Report.find(filter).sort({ [sortField]: sortDir }).skip((page - 1) * limit).limit(limit).lean()
  ]);

  res.json({
    success: true,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    reports: reports.map(r => ({
      id: r._id.toString(),
      url: r.url,
      finalUrl: r.finalUrl,
      title: r.title,
      overallScore: r.overallScore,
      seoScore: r.seoScore,
      geoScore: r.geoScore,
      aeoScore: r.aeoScore,
      eeatScore: r.eeatScore,
      trustScore: r.trustScore,
      authorityScore: r.authorityScore,
      citationScore: r.citationScore,
      projectId: r.projectId ? r.projectId.toString() : null,
      snapshotStatus: r.snapshotStatus || "summary",
      scanDate: r.scanDate
    }))
  });
}));

app.get("/reports/:id", requireAuth, asyncHandler(async (req, res) => {
  const userId = req.authUser._id;
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid report ID." });
  }

  const report = await Report.findOne({ _id: id, userId }).lean();
  if (!report) {
    return res.status(404).json({ success: false, message: "Report not found." });
  }

  res.json({ success: true, report: { ...report, id: report._id.toString() } });
}));

// Explicit reopening never crawls, reserves quota, or rewrites the report.
app.get("/reports/:id/result", requireAuth, asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Invalid report ID." });
  const report = await Report.findOne({ _id: req.params.id, userId: req.authUser._id }).select("+snapshotJSON").lean();
  if (!report) return res.status(404).json({ success: false, message: "Report not found." });
  const result = restoreReportSnapshot(report);
  if (!result) return res.status(409).json({ success: false, message: "Only a summary was stored for this report. A new scan requires quota." });
  res.json(result);
}));

app.delete("/reports/:id", requireAuth, asyncHandler(async (req, res) => {
  const userId = req.authUser._id;
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid report ID." });
  }

  const result = await Report.deleteOne({ _id: id, userId });
  if (result.deletedCount === 0) {
    return res.status(404).json({ success: false, message: "Report not found, or you do not have permission to delete it." });
  }

  logger.info("REPORTS", "report_deleted", { id, userId: userId.toString() });
  res.json({ success: true, message: "Report deleted." });
}));

/**
 * /history preserves its original anonymous, in-memory-backed behavior
 * exactly as before for any request without a valid account token. When a
 * valid JWT for a real Mongo account is present, it instead returns that
 * user's own persistent scan history from MongoDB — falling back to the
 * legacy in-memory array on any token/DB issue, so this route can never
 * regress for existing callers.
 */
app.get("/history", requireAuth, asyncHandler(async (req, res) => {
  const reports = await Report.find({ userId: req.authUser._id }).sort({ scanDate: -1 }).limit(MAX_SCAN_HISTORY).lean();
  res.json(reports.map(r => ({ id: String(r._id), url: r.finalUrl || r.url, title: r.title, score: r.overallScore, timestamp: r.scanDate })));
}));

/**
 * Standalone on-demand Core Web Vitals check. Exists for two cases: (1) a
 * /scan's built-in 12-second window wasn't enough for PSI to respond, so
 * the client wants to retry just this piece without re-running the whole
 * scan, and (2) a user wants a fresh CWV check on a page they already
 * scanned a while ago without paying for a full re-crawl. Uses a longer
 * timeout budget than the inline /scan check since it isn't racing
 * against the rest of the scoring pipeline.
 */
app.get("/core-web-vitals", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url, strategy } = req.query;
  if (!safeText(url)) {
    return res.status(400).json({ success: false, message: "URL parameter is required." });
  }
  const normalized = enforceSecureUrl(url);
  if (!normalized) {
    return res.status(400).json({ success: false, message: "Invalid or unsafe URL structure received." });
  }
  const strategyValue = strategy === "desktop" ? "desktop" : "mobile";

  const psiData = await fetchCoreWebVitals(normalized, strategyValue);
  const audit = calculateCoreWebVitalsScore(psiData);


  res.json({ success: true, url: normalized, coreWebVitals: audit });
}));

/**
 * PHASE 16B — standalone Content Optimizer lookup. Reuses the exact same
 * analyzeSingleUrl pipeline as every other endpoint (which already computes
 * contentOptimizer as part of its normal payload) rather than duplicating
 * any scoring or gap-detection logic here.
 */
app.get("/content-optimizer", authenticateAndRateLimit, asyncHandler(async (req, res) => {
  const { url } = req.query;
  if (!safeText(url)) {
    return res.status(400).json({ success: false, message: "URL parameter is required." });
  }
  const normalized = enforceSecureUrl(url);
  if (!normalized) {
    return res.status(400).json({ success: false, message: "Invalid or unsafe URL structure received." });
  }

  const data = await analyzeSingleUrl(normalized, { userId: req.user?._id || null });
  if (data.blocked) {
    return res.json(data);
  }

  res.json({ success: true, url: normalized, title: data.title, contentOptimizer: data.contentOptimizer });
}));

app.get("/trend", requireAuth, asyncHandler(async (req, res) => {
  const normalized = enforceSecureUrl(req.query.url);
  if (!normalized) return res.status(400).json({ success: false, message: "Valid URL required." });
  const reports = await Report.find({ userId: req.authUser._id, url: normalized }).sort({ scanDate: -1 }).limit(MAX_TREND_POINTS_PER_URL).lean();
  res.json({ success: true, url: normalized, points: reports.reverse().map(r => ({ timestamp: r.scanDate, overallAIVisibilityScore: r.overallScore, seoScore: r.seoScore })) });
}));

// =========================================================================
// ========== SECTION 16.7: PROJECTS SYSTEM =================================
// =========================================================================

app.post("/projects", requireAuth, asyncHandler(async (req, res) => {
  const name = safeText(req.body?.name);
  const urls = safeArray(req.body?.urls).map(u => safeText(u)).filter(Boolean).slice(0, 100);
  const description = safeText(req.body?.description).slice(0, 500);

  if (!name || name.length > 100 || urls.some(u => !enforceSecureUrl(u))) {
    return res.status(400).json({ success: false, message: "Project requires a name up to 100 characters and valid public URLs." });
  }

  if (await Project.countDocuments({userId:req.authUser._id}) >= 100) return res.status(429).json({success:false,message:"Maximum project count reached."});
  const project = await Project.create({
    userId: req.authUser._id,
    name,
    urls,
    description
  });

  logger.info("PROJECTS", "project_created", { id: project._id.toString(), userId: req.authUser._id.toString() });
  res.status(201).json({
    success: true,
    project: {
      id: project._id.toString(),
      name: project.name,
      urls: project.urls,
      description: project.description,
      createdAt: project.createdAt
    }
  });
}));

app.get("/projects", requireAuth, asyncHandler(async (req, res) => {
  const projects = await Project.find({ userId: req.authUser._id }).sort({ createdAt: -1 }).lean();

  // Attach a lightweight report count per project without N+1 queries.
  const projectIds = projects.map(p => p._id);
  const counts = projectIds.length > 0
    ? await Report.aggregate([
        { $match: { projectId: { $in: projectIds }, userId: req.authUser._id } },
        { $group: { _id: "$projectId", count: { $sum: 1 } } }
      ])
    : [];
  const countMap = new Map(counts.map(c => [c._id.toString(), c.count]));

  res.json({
    success: true,
    projects: projects.map(p => ({
      id: p._id.toString(),
      name: p.name,
      urls: p.urls,
      description: p.description,
      reportCount: countMap.get(p._id.toString()) || 0,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt
    }))
  });
}));

app.get("/projects/:id", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid project ID." });
  }

  const project = await Project.findOne({ _id: id, userId: req.authUser._id }).lean();
  if (!project) {
    return res.status(404).json({ success: false, message: "Project not found." });
  }

  const reports = await Report.find({ projectId: id, userId: req.authUser._id }).sort({ scanDate: -1 }).limit(100).lean();

  res.json({
    success: true,
    project: {
      id: project._id.toString(),
      name: project.name,
      urls: project.urls,
      description: project.description,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt
    },
    reports: reports.map(r => ({
      id: r._id.toString(),
      url: r.url,
      title: r.title,
      overallScore: r.overallScore,
      scanDate: r.scanDate
    }))
  });
}));

app.put("/projects/:id", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid project ID." });
  }

  const updates = {};
  if (req.body?.name !== undefined) {
    const name = safeText(req.body.name);
    if (!name || name.length > 100) return res.status(400).json({ success: false, message: "Project name requires 1–100 characters." });
    updates.name = name;
  }
  if (req.body?.urls !== undefined) {
    updates.urls = safeArray(req.body.urls).map(u => safeText(u)).filter(Boolean).slice(0, 100);
    if (updates.urls.some(u => !enforceSecureUrl(u))) return res.status(400).json({ success: false, message: "Invalid project URL." });
  }
  if (req.body?.description !== undefined) {
    updates.description = safeText(req.body.description).slice(0, 500);
  }

  const project = await Project.findOneAndUpdate(
    { _id: id, userId: req.authUser._id },
    updates,
    { new: true }
  ).lean();

  if (!project) {
    return res.status(404).json({ success: false, message: "Project not found, or you do not have permission to edit it." });
  }

  res.json({
    success: true,
    project: {
      id: project._id.toString(),
      name: project.name,
      urls: project.urls,
      description: project.description,
      updatedAt: project.updatedAt
    }
  });
}));

app.delete("/projects/:id", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid project ID." });
  }

  const result = await Project.deleteOne({ _id: id, userId: req.authUser._id });
  if (result.deletedCount === 0) {
    return res.status(404).json({ success: false, message: "Project not found, or you do not have permission to delete it." });
  }

  // Detach (not delete) any reports that were tagged with this project —
  // their scan data remains valid and owned by the user independent of
  // the project grouping being removed.
  await Report.updateMany({ projectId: id, userId: req.authUser._id }, { projectId: null });

  logger.info("PROJECTS", "project_deleted", { id, userId: req.authUser._id.toString() });
  res.json({ success: true, message: "Project deleted." });
}));

// =========================================================================
// ========== SECTION 16.8: SITE-WIDE MULTI-PAGE CRAWLER ROUTES ============
// =========================================================================

let pendingSiteCrawlReservations = 0;
const SITE_CRAWL_MAX_PAGES_CAP = 25;
const SITE_CRAWL_STALE_MS = 15 * 60 * 1000;

app.post("/site-crawl", requireAuth, asyncHandler(async (req, res) => {
  if (deletingAccountIds.has(String(req.authUser._id))) return res.status(409).json({success:false,message:"Account deletion in progress."});
  const rootUrl = enforceSecureUrl(safeText(req.body?.url));
  if (!rootUrl) {
    return res.status(400).json({ success: false, message: "A valid, safe URL is required." });
  }

  const requestedMaxPages = clamp(safeNumber(req.body?.maxPages, 10), 1, SITE_CRAWL_MAX_PAGES_CAP);

  const allowedMaxPages = Math.floor(requestedMaxPages);
  if (activeSiteCrawlJobIds.size + pendingSiteCrawlReservations >= 1) return res.status(503).json({ success: false, message: "A site crawl is active. Retry later." });
  pendingSiteCrawlReservations++;
  try {
  const reserved = await reserveAccountUsage(req.authUser, allowedMaxPages);
  if (!reserved) return res.status(429).json({ success: false, message: "Insufficient daily quota for this crawl. Reduce max pages." });

  const job = await SiteCrawlJob.create({
    userId: req.authUser._id,
    rootUrl,
    maxPages: allowedMaxPages,
    status: "pending"
  });

  // Fire-and-forget: the HTTP response returns immediately with a jobId to
  // poll. runSiteCrawlJob catches all its own errors and always records
  // final status on the job document, so this is safe to not await.
  runSiteCrawlJob(job._id.toString()).catch(err => {
    logger.error("SITE_CRAWL", "unhandled_job_error", { jobId: job._id.toString(), error: err.message });
  });

  logger.info("SITE_CRAWL", "job_queued", { jobId: job._id.toString(), rootUrl, maxPages: allowedMaxPages, userId: req.authUser._id.toString() });

  res.status(202).json({
    success: true,
    jobId: job._id.toString(),
    status: "pending",
    maxPages: allowedMaxPages,
    message: allowedMaxPages < requestedMaxPages
      ? `Crawl limited to ${allowedMaxPages} page(s) based on your remaining daily quota.`
      : "Site-wide crawl started. Poll GET /site-crawl/:jobId for progress."
  });
  } finally { pendingSiteCrawlReservations--; }
}));

app.get("/site-crawl", requireAuth, asyncHandler(async (req, res) => {
  const page = Math.min(10000, Math.max(1, Math.floor(safeNumber(req.query.page, 1))));
  const limit = Math.min(50, Math.max(1, Math.floor(safeNumber(req.query.limit, 10))));

  const [total, jobs] = await Promise.all([
    SiteCrawlJob.countDocuments({ userId: req.authUser._id }),
    SiteCrawlJob.find({ userId: req.authUser._id })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("-pages")
      .lean()
  ]);

  res.json({
    success: true,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    jobs: jobs.map(j => ({
      id: j._id.toString(),
      rootUrl: j.rootUrl,
      maxPages: j.maxPages,
      status: j.status,
      discoveryMethod: j.discoveryMethod,
      pagesCrawled: j.siteWideFindings?.pagesCrawled ?? 0,
      pagesFailed: j.siteWideFindings?.pagesFailed ?? 0,
      createdAt: j.createdAt,
      completedAt: j.completedAt
    }))
  });
}));

app.get("/site-crawl/:jobId", requireAuth, asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(jobId)) {
    return res.status(400).json({ success: false, message: "Invalid job ID." });
  }

  const job = await SiteCrawlJob.findOne({ _id: jobId, userId: req.authUser._id });
  if (!job) {
    return res.status(404).json({ success: false, message: "Site-crawl job not found." });
  }

  // Self-heal against jobs orphaned by a process restart/redeploy mid-run:
  // if a job has been "running" far longer than any real crawl should
  // take, and this process has no record of it being active, mark it
  // failed instead of leaving a client polling forever.
  if (job.status === "running" && !activeSiteCrawlJobIds.has(jobId) && job.startedAt && (Date.now() - job.startedAt.getTime() > SITE_CRAWL_STALE_MS)) {
    job.status = "failed";
    job.errorMessage = "Job did not complete in time, likely due to a server restart mid-crawl.";
    job.completedAt = new Date();
    await job.save();
  }

  res.json({
    success: true,
    job: {
      id: job._id.toString(),
      rootUrl: job.rootUrl,
      maxPages: job.maxPages,
      status: job.status,
      discoveryMethod: job.discoveryMethod,
      discoveredUrls: job.discoveredUrls,
      pages: job.pages,
      siteWideFindings: job.siteWideFindings,
      scopeNote: "Bounded same-origin sample only. Orphan candidates have no observed inbound link within this sample; site-wide orphan status is unverified.",
      errorMessage: job.errorMessage,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      createdAt: job.createdAt
    }
  });
}));

app.delete("/site-crawl/:jobId", requireAuth, asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(jobId)) {
    return res.status(400).json({ success: false, message: "Invalid job ID." });
  }

  if (activeSiteCrawlJobIds.has(jobId)) return res.status(409).json({ success: false, message: "Wait for this crawl to finish before deleting it." });
  const result = await SiteCrawlJob.deleteOne({ _id: jobId, userId: req.authUser._id, status: { $nin: ["pending", "running"] } });
  if (result.deletedCount === 0) {
    return res.status(404).json({ success: false, message: "Site-crawl job not found, or you do not have permission to delete it." });
  }

  activeSiteCrawlJobIds.delete(jobId);
  logger.info("SITE_CRAWL", "job_deleted", { jobId, userId: req.authUser._id.toString() });
  res.json({ success: true, message: "Site-crawl job deleted." });
}));

// =========================================================================
// ========== SECTION 16.5: ERROR HANDLING & FALLBACK ROUTES ===============
// =========================================================================

app.use((req, res) => {
  res.status(404).json({ success: false, status: "NOT_FOUND", message: `No route matches ${req.method} ${req.path}.` });
});

// Centralized Express error handler. Anything reaching here has already
// been caught via asyncHandler or thrown synchronously in a route.
app.use((err, req, res, next) => {
  logger.error("HTTP", "unhandled_route_error", {
    requestId: req?.requestId,
    path: req?.path,
    error: err?.message,
    stack: err?.stack
  });

  if (res.headersSent) return next(err);

  res.status([400,413].includes(err.status) ? err.status : 500).json({
    success: false,
    status: "ERROR",
    message: "An unexpected internal error occurred while processing the request."
  });
});

// =========================================================================
// ========== SECTION 17: EXPRESS HTTP SERVER INITIALIZATION ==============
// =========================================================================

if (process.env.NODE_ENV === "production" && (!process.env.MONGODB_URI || !process.env.APP_ORIGIN?.startsWith("https://"))) {
  throw new Error("Production requires MONGODB_URI and an HTTPS APP_ORIGIN");
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
const server = app.listen(PORT, () => {
  logger.info("SYSTEM", "server_started", { port: PORT, version: "10.1-enterprise-hardened" });
});

// Connection is fire-and-forget and intentionally NOT awaited before
// app.listen(): the HTTP server must bind and start serving requests
// immediately regardless of MongoDB's availability or latency, per the
// requirement that the server never crash or stall due to the database.
connectToDatabase();

// Prevents a single unexpected rejection/exception from silently crashing
// the whole process without any diagnostic trail.
process.on("unhandledRejection", (reason) => {
  logger.error("PROCESS", "unhandled_rejection", { reason: reason?.message || String(reason), stack: reason?.stack });
});

process.on("uncaughtException", (err) => {
  logger.error("PROCESS", "uncaught_exception", { error: err.message });
  gracefulShutdown("uncaughtException");
});

async function gracefulShutdown(signal) {
  databaseLifecycle.stop();
  logger.info("SYSTEM", "shutdown_initiated", { signal });
  server.close(async () => {
    await closeBrowserInstance();

    if (activeSiteCrawlJobIds.size > 0 && mongoose.connection.readyState === 1) {
      try {
        const ids = [...activeSiteCrawlJobIds];
        await SiteCrawlJob.updateMany(
          { _id: { $in: ids }, status: "running" },
          { status: "interrupted", errorMessage: `Server shutdown (${signal}) interrupted this job mid-crawl.`, completedAt: new Date() }
        );
        logger.info("SITE_CRAWL", "jobs_marked_interrupted", { count: ids.length });
      } catch (err) {
        logger.error("SITE_CRAWL", "interrupt_marking_failed", { error: err.message });
      }
    }

    try {
      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.close();
        logger.info("DB", "mongodb_connection_closed", {});
      }
    } catch (err) {
      logger.error("DB", "mongodb_close_failed", { error: err.message });
    }
    logger.info("SYSTEM", "shutdown_complete", { signal });
    process.exit(0);
  });

  // Force-exit if graceful close hangs.
  setTimeout(() => {
    logger.warn("SYSTEM", "shutdown_forced", { signal });
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

}
