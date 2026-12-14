const {
  json,
  cors,
  readSpots,
  writeSpots,
  publicSpot,
  normalizeNewSpot,
  bodyTooLarge,
  enforceRateLimit,
  importAuthorized,
  MAX_IMPORT_SPOTS,
  MAX_IMPORT_BODY_BYTES,
} = require("../lib/spots");

/**
 * Bulk import is disabled unless SPOTS_IMPORT_SECRET is set in Netlify env.
 * Call with Authorization: Bearer <secret> or X-Import-Secret: <secret>.
 * Even when enabled: capped batch size, validation, rate limit, no overwrites,
 * server-generated IDs only.
 */
exports.handler = async (event) => {
  const preflight = cors(event);
  if (preflight) return preflight;

  if (event.httpMethod !== "POST") {
    return json(405, { detail: "Method not allowed" });
  }

  if (!importAuthorized(event)) {
    return json(404, { detail: "Not found" });
  }

  if (bodyTooLarge(event, MAX_IMPORT_BODY_BYTES)) {
    return json(413, { detail: "Request body too large" });
  }

  const rate = await enforceRateLimit(event, { max: 6 });
  if (rate.limited) return rate.response;

  try {
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch (_) {
      return json(400, { detail: "Invalid JSON" });
    }

    const incoming = Array.isArray(body.spots) ? body.spots : null;
    if (!incoming) return json(400, { detail: "spots array is required" });
    if (incoming.length > MAX_IMPORT_SPOTS) {
      return json(400, {
        detail: `At most ${MAX_IMPORT_SPOTS} spots per import`,
      });
    }

    const spots = await readSpots(event);
    const existingIds = new Set(spots.map((s) => s.id));
    let imported = 0;
    const errors = [];

    for (let i = 0; i < incoming.length; i++) {
      const { spot, error } = normalizeNewSpot(incoming[i]);
      if (error) {
        errors.push({ index: i, detail: error });
        continue;
      }
      if (existingIds.has(spot.id)) {
        errors.push({ index: i, detail: "id collision" });
        continue;
      }
      existingIds.add(spot.id);
      spots.push(spot);
      imported += 1;
    }

    await writeSpots(event, spots);
    return json(200, {
      imported,
      count: spots.length,
      errors: errors.slice(0, 20),
      spots: spots.slice(-imported).map(publicSpot),
    });
  } catch (err) {
    return json(500, { detail: err.message || "Import failed" });
  }
};
