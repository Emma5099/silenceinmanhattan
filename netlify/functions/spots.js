const {
  json,
  cors,
  readSpots,
  writeSpots,
  publicSpot,
  normalizeNewSpot,
  bodyTooLarge,
  enforceRateLimit,
  MAX_BODY_BYTES,
} = require("../lib/spots");

exports.handler = async (event) => {
  const preflight = cors(event);
  if (preflight) return preflight;

  try {
    if (event.httpMethod === "GET") {
      try {
        const spots = await readSpots(event);
        const pub = spots.map(publicSpot);
        return json(200, { spots: pub, count: pub.length });
      } catch (err) {
        // Don't block the map UI if Blobs isn't ready yet
        return json(200, {
          spots: [],
          count: 0,
          warning: err.message || "Storage unavailable",
        });
      }
    }

    if (event.httpMethod === "POST") {
      if (bodyTooLarge(event, MAX_BODY_BYTES)) {
        return json(413, { detail: "Request body too large" });
      }

      const rate = await enforceRateLimit(event);
      if (rate.limited) return rate.response;

      let body;
      try {
        body = JSON.parse(event.body || "{}");
      } catch (_) {
        return json(400, { detail: "Invalid JSON" });
      }

      const { spot, error } = normalizeNewSpot(body);
      if (error) return json(400, { detail: error });

      const spots = await readSpots(event);
      // Never overwrite — IDs are always fresh, but guard anyway
      if (spots.some((s) => s.id === spot.id)) {
        return json(409, { detail: "Spot id already exists" });
      }

      spots.push(spot);
      await writeSpots(event, spots);
      return json(201, publicSpot(spot));
    }

    return json(405, { detail: "Method not allowed" });
  } catch (err) {
    return json(500, { detail: err.message || "Spots error" });
  }
};
