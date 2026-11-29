const EXPECTED_API_KEY = "HrsEgg_8xP29LmQ7_5J9asetr8wEfroT2SrKkIwiGRhS2NYc0";
const DEDUP_WINDOW_MS = 45 * 1000;
const MAX_STORED_EGGS = 150;
const KV_STATE_KEY = "HIROSE_EGG_HISTORY_V1";

let memoryEggs = [];
let memoryLoaded = false;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Cache-Control": "no-store",
    },
  });
}

function normalizeText(val) {
  return String(val || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function buildDedupKey(egg) {
  const details = [
    normalizeText(egg.category),
    normalizeText(egg.egg_name),
    normalizeText(egg.location),
    normalizeText(egg.money_per_second),
  ].join("|");

  if (details.replace(/\|/g, "").length > 0) {
    return details;
  }
  return `${normalizeText(egg.category)}|${normalizeText(egg.raw_text).slice(0, 120)}`;
}

function parseTimeMs(egg) {
  const rawTime = egg.received_at || egg.foundAt || egg.appeared_at;
  const parsed = rawTime ? Date.parse(rawTime) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

async function loadEggs(env) {
  if (env && env.EGG_KV) {
    const raw = await env.EGG_KV.get(KV_STATE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  if (!memoryLoaded) {
    memoryEggs = [];
    memoryLoaded = true;
  }
  return memoryEggs;
}

async function saveEggs(env, list) {
  const trimmed = list.slice(0, MAX_STORED_EGGS);
  if (env && env.EGG_KV) {
    await env.EGG_KV.put(KV_STATE_KEY, JSON.stringify(trimmed));
  } else {
    memoryEggs = trimmed;
    memoryLoaded = true;
  }
  return trimmed;
}

function isAuthorized(request, env) {
  const secret = (env && env.TRACKER_API_KEY) || EXPECTED_API_KEY;
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const url = new URL(request.url);
  const queryKey = url.searchParams.get("key") || "";
  return bearer === secret || queryKey === secret;
}

function normalizeEggPayload(input) {
  const src = input && input.egg ? input.egg : input;
  if (!src || typeof src !== "object") return null;

  const category = String(src.category || "DIVINE").trim().toUpperCase();
  const validCategory = ["ETERNAL", "DIVINE", "SECRET"].includes(category) ? category : "DIVINE";
  const receivedAt = src.received_at || src.foundAt || new Date().toISOString();
  const msgId = src.source_message_id || src.id || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    id: src.id || msgId,
    category: validCategory,
    egg_name: src.egg_name || src.name || null,
    location: src.location || null,
    money_per_second: src.money_per_second || src.income || null,
    recommended_speed: src.recommended_speed || null,
    appeared_at: src.appeared_at || null,
    received_at: receivedAt,
    source_message_id: String(msgId),
    raw_text: src.raw_text || null,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return jsonResponse({ ok: true }, 204);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health") {
      return jsonResponse({ ok: true, service: "hirose-egg-tracker-worker" });
    }

    if (path === "/eggs/push" && request.method === "POST") {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
      }

      const incomingList = Array.isArray(body && body.eggs)
        ? body.eggs.map(normalizeEggPayload).filter(Boolean)
        : [normalizeEggPayload(body)].filter(Boolean);

      if (incomingList.length === 0) {
        return jsonResponse({ ok: false, error: "Missing egg payload" }, 400);
      }

      let currentEggs = await loadEggs(env);
      let addedCount = 0;
      let skippedCount = 0;

      for (const egg of incomingList) {
        const eggTime = parseTimeMs(egg);
        const dedupKey = buildDedupKey(egg);

        const isDup = currentEggs.some((item) => {
          if (egg.source_message_id && item.source_message_id === egg.source_message_id) {
            return true;
          }
          const itemTime = parseTimeMs(item);
          return buildDedupKey(item) === dedupKey && Math.abs(eggTime - itemTime) <= DEDUP_WINDOW_MS;
        });

        if (isDup) {
          skippedCount += 1;
          continue;
        }

        currentEggs = [egg, ...currentEggs];
        addedCount += 1;
      }

      if (addedCount > 0) {
        currentEggs = await saveEggs(env, currentEggs);
      }

      return jsonResponse({
        ok: true,
        added: addedCount,
        skipped_duplicates: skippedCount,
        total_stored: currentEggs.length,
      });
    }

    if (path === "/api/history" && request.method === "GET") {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }

      const category = String(url.searchParams.get("category") || "").trim().toUpperCase();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 30));

      const allEggs = await loadEggs(env);
      const filtered = category && category !== "ALL"
        ? allEggs.filter((item) => String(item.category || "").toUpperCase() === category)
        : allEggs;

      const sliced = filtered.slice(0, limit);
      return jsonResponse({
        ok: true,
        count: sliced.length,
        eggs: sliced,
      });
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404);
  },
};
