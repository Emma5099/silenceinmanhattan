const { connectLambda, getStore } = require("@netlify/blobs");
const { createHash, randomUUID } = require("crypto");

const STORE_NAME = "fresque";
const SPOTS_KEY = "manhattan-spots";

/** ~100 m at NYC latitudes (0.001° ≈ 80–110 m). */
const COORD_DECIMALS = 3;
const MAX_LABEL_LEN = 64;
const MAX_NAME_LEN = 40;
const MAX_COLOR_LEN = 16;
const MAX_BODY_BYTES = 8_192;
const MAX_IMPORT_SPOTS = 50;
const MAX_IMPORT_BODY_BYTES = 64_000;
/** Posts allowed per IP per rolling minute window. */
const RATE_LIMIT_PER_MIN = 12;
const RATE_LIMIT_WINDOW_MS = 60_000;

/** Soft NYC / Manhattan box with padding — rejects obvious junk coords. */
const BOUNDS = {
  latMin: 40.68,
  latMax: 40.90,
  lngMin: -74.05,
  lngMax: -73.88,
};

const ALLOWED_LABELS = new Set([
  "silence",
  "quiet",
  "soft",
  "lively",
  "noisy",
  "harsh",
  "no_sound",
  "air_conditioner",
  "children_playing",
  "street_music",
  "dog_bark",
  "engine_idling",
  "car_horn",
  "drilling",
  "jackhammer",
  "gun_shot",
  "siren",
]);

function json(statusCode, body, extraHeaders) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Import-Secret",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      ...(extraHeaders || {}),
    },
    body: JSON.stringify(body),
  };
}

function cors(event) {
  if (event.httpMethod === "OPTIONS") {
    return json(204, {});
  }
  return null;
}

/** Classic `exports.handler` needs this before getStore(). */
function initBlobs(event) {
  if (event) connectLambda(event);
}

function store(event) {
  initBlobs(event);
  return getStore(STORE_NAME);
}

async function readSpots(event) {
  const data = await store(event).get(SPOTS_KEY, { type: "json" });
  if (!data || !Array.isArray(data.spots)) return [];
  return data.spots;
}

async function writeSpots(event, spots) {
  await store(event).setJSON(SPOTS_KEY, {
    spots,
    updated_at: new Date().toISOString(),
  });
}

function roundCoord(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return NaN;
  const f = 10 ** COORD_DECIMALS;
  return Math.round(x * f) / f;
}

function dayBucket(iso) {
  const s = String(iso || "");
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function finiteNumber(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function optionalNumber(v, min, max) {
  if (v == null || v === "") return null;
  const n = finiteNumber(v);
  if (n == null) return null;
  if (min != null && n < min) return null;
  if (max != null && n > max) return null;
  return n;
}

function sanitizeColor(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim().slice(0, MAX_COLOR_LEN);
  if (/^#[0-9A-Fa-f]{6}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9A-Fa-f]{3}$/.test(s)) return s.toUpperCase();
  return null;
}

function sanitizeLabel(v) {
  const s = String(v || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_ -]/g, "")
    .replace(/\s+/g, "_")
    .slice(0, MAX_LABEL_LEN);
  if (!s) return null;
  if (ALLOWED_LABELS.has(s)) return s;
  // Unknown labels still allowed if short/safe (future classes), but capped
  if (/^[a-z][a-z0-9_]{0,31}$/.test(s)) return s;
  return null;
}

function sanitizeName(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim().replace(/\s+/g, " ").slice(0, MAX_NAME_LEN);
  return s || null;
}

function bodyTooLarge(event, maxBytes) {
  const len = Number(event.headers?.["content-length"] || event.headers?.["Content-Length"] || 0);
  if (len > maxBytes) return true;
  if (typeof event.body === "string" && event.body.length > maxBytes) return true;
  return false;
}

/**
 * Validate and normalize a public spot create payload.
 * Client-provided `id` is ignored — server always assigns one.
 */
function normalizeNewSpot(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid JSON body" };
  }

  const lat = roundCoord(body.lat);
  const lng = roundCoord(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { error: "lat and lng must be numbers" };
  }
  if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lng < BOUNDS.lngMin || lng > BOUNDS.lngMax) {
    return { error: "Coordinates outside the map area" };
  }

  const label = sanitizeLabel(body.label);
  if (!label) return { error: "label is required and must be a short safe string" };

  const score = optionalNumber(body.score, 0, 2);
  const stress = optionalNumber(body.stress, 0, 2);
  const intensity = optionalNumber(body.intensity, 0, 2);
  const rms = optionalNumber(body.rms, 0, 2);
  const color = sanitizeColor(body.color);
  const contributor_name = sanitizeName(body.contributor_name);

  return {
    spot: {
      id: randomUUID(),
      map_id: "manhattan",
      user_id: null,
      contributor_name,
      lat,
      lng,
      label,
      score,
      stress,
      intensity,
      rms,
      color,
      created_at: new Date().toISOString(),
    },
  };
}

/** Strip / coarsen fields before returning to browsers. */
function publicSpot(s) {
  if (!s) return s;
  return {
    id: s.id,
    map_id: s.map_id || "manhattan",
    contributor_name: s.contributor_name || null,
    lat: roundCoord(s.lat),
    lng: roundCoord(s.lng),
    label: s.label,
    score: s.score ?? null,
    stress: s.stress ?? null,
    intensity: s.intensity ?? null,
    rms: s.rms ?? null,
    color: s.color ?? null,
    // Day only — no exact contribution time
    created_on: dayBucket(s.created_at),
  };
}

function clientIp(event) {
  const h = event.headers || {};
  const xf = h["x-forwarded-for"] || h["X-Forwarded-For"] || "";
  const first = String(xf).split(",")[0].trim();
  if (first) return first;
  return (
    h["x-nf-client-connection-ip"] ||
    h["client-ip"] ||
    h["x-real-ip"] ||
    "unknown"
  );
}

function rateBucketKey(ip) {
  const hash = createHash("sha256").update(String(ip)).digest("hex").slice(0, 24);
  const window = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS);
  return `rl:spots:${hash}:${window}`;
}

/**
 * Simple per-IP rate limit stored in Netlify Blobs.
 * Fails open if storage is unavailable so the map still works.
 */
async function enforceRateLimit(event, { max = RATE_LIMIT_PER_MIN } = {}) {
  const ip = clientIp(event);
  const key = rateBucketKey(ip);
  try {
    const s = store(event);
    const raw = await s.get(key, { type: "text" });
    const count = raw ? Number(raw) || 0 : 0;
    if (count >= max) {
      return {
        limited: true,
        response: json(
          429,
          { detail: "Too many requests — try again in a minute." },
          { "Retry-After": "60" }
        ),
      };
    }
    await s.set(key, String(count + 1));
    return { limited: false, remaining: max - count - 1 };
  } catch (_) {
    return { limited: false, remaining: null };
  }
}

function importAuthorized(event) {
  const secret = process.env.SPOTS_IMPORT_SECRET;
  if (!secret) return false;
  const h = event.headers || {};
  const auth = h.authorization || h.Authorization || "";
  const headerSecret = h["x-import-secret"] || h["X-Import-Secret"] || "";
  if (headerSecret && headerSecret === secret) return true;
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  return !!(m && m[1] === secret);
}

module.exports = {
  json,
  cors,
  initBlobs,
  store,
  readSpots,
  writeSpots,
  getStore,
  STORE_NAME,
  roundCoord,
  publicSpot,
  normalizeNewSpot,
  bodyTooLarge,
  enforceRateLimit,
  importAuthorized,
  MAX_BODY_BYTES,
  MAX_IMPORT_SPOTS,
  MAX_IMPORT_BODY_BYTES,
  RATE_LIMIT_PER_MIN,
};
