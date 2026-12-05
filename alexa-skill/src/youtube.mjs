// YouTube side of the Koda Alexa skill: search, radio queue and stream
// resolution. The request shapes are the ones the Koda Android app uses and
// verified (data/stream/PlayerClients.kt, PlayerApi.kt, VisitorIdentity.kt,
// data/youtube/MusicSearch.kt, MusicBrowse.kt); keep them in step with it.

const WEB_VERSION = "2.20260903.01.00";
const WEB_REMIX_VERSION = "1.20260901.12.00";
const API_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"; // public InnerTube key, not a secret
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const SONGS_PARAMS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";

// The client Koda resolves music with: plain URLs on every format.
const VISION_OS = {
  name: "VISIONOS",
  version: "1.02",
  id: "101",
  userAgent:
    "com.google.visionos.youtube/1.02(RealityDevice14,1; U; CPU visionOS 25_6_0 like Mac OS X; GB)",
  fields: {
    clientScreen: "WATCH",
    platform: "MOBILE",
    deviceMake: "Apple",
    deviceModel: "RealityDevice14,1",
    osName: "visionOS",
    osVersion: "25.6.0.23O471",
  },
};

// Koda's last-resort clients (PlayerClients.kt), tried after visionOS.
const ANDROID_VR = {
  name: "ANDROID_VR",
  version: "1.65.10",
  id: "28",
  userAgent:
    "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
  fields: { androidSdkVersion: 32, deviceMake: "Oculus", deviceModel: "Quest 3", osName: "Android", osVersion: "12L" },
  noNonce: true,
};
const IOS = {
  name: "IOS",
  version: "21.02.3",
  id: "5",
  userAgent: "com.google.ios.youtube/21.02.3 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X)",
  fields: { deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.1.0.22B83" },
  noNonce: true,
};
const CLIENTS = { VISIONOS: VISION_OS, ANDROID_VR, IOS };
export const userAgentFor = (url) => (CLIENTS[new URL(url).searchParams.get("c") || ""] || VISION_OS).userAgent;

export const GL = process.env.YT_REGION || "US";
const HL = "es";
const TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------- identity

let visitorData = "";
let visitorAt = 0;
const VISITOR_TTL_MS = 6 * 60 * 60 * 1000;

async function mintVisitor() {
  const res = await fetch("https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion: WEB_VERSION, hl: "en", gl: GL } },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json();
  const token = (json?.responseContext?.visitorData || "").replace(/%3D/gi, "=");
  if (!token) throw new Error(`visitor_id mint failed (HTTP ${res.status})`);
  visitorData = token;
  visitorAt = Date.now();
  return token;
}

async function currentVisitor() {
  if (visitorData && Date.now() - visitorAt < VISITOR_TTL_MS) return visitorData;
  return mintVisitor();
}

// ------------------------------------------------------------------ player

function nonce(n) {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => a[b % a.length]).join("");
}

async function playerCall(videoId, token, C = VISION_OS) {
  const body = {
    videoId,
    context: {
      client: {
        clientName: C.name,
        clientVersion: C.version,
        hl: "en",
        gl: GL,
        utcOffsetMinutes: 0,
        visitorData: token,
        ...C.fields,
      },
    },
    ...(C.noNonce ? {} : { contentPlaybackNonce: nonce(16), t: nonce(12) }),
    contentCheckOk: true,
    racyCheckOk: true,
  };
  const res = await fetch(
    `https://youtubei.googleapis.com/youtubei/v1/player?key=${API_KEY}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": C.userAgent,
        "X-Goog-Api-Format-Version": "2",
        "X-YouTube-Client-Name": C.id,
        "X-YouTube-Client-Version": C.version,
        Origin: "https://www.youtube.com",
        "X-Goog-Visitor-Id": token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!res.ok) return { kind: "failed", status: res.status };
  const root = await res.json();
  const status = root?.playabilityStatus?.status || "";
  if (status && status !== "OK") {
    return status === "LOGIN_REQUIRED"
      ? { kind: "refused", reason: root.playabilityStatus.reason }
      : { kind: "unplayable", status, reason: root.playabilityStatus.reason };
  }
  if (!root.streamingData) return { kind: "refused", reason: "no streamingData" };
  return { kind: "ok", root };
}

/** The original-soundtrack AAC/M4A formats with a plain URL (Alexa plays AAC in MP4). */
function m4aFormats(streamingData) {
  const all = (streamingData.adaptiveFormats || []).filter(
    (f) => (f.mimeType || "").startsWith("audio/mp4") && f.url,
  );
  // A video with dubbed tracks labels each format; keep the default (original) one.
  const original = all.filter((f) => !f.audioTrack || f.audioTrack.audioIsDefault);
  return original.length ? original : all;
}

const resolved = new Map(); // videoId -> { url, length, mime, meta, at }
const RESOLVED_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * Resolve a video to a playable AAC stream plus what Alexa shows for it.
 * One visionOS call; a refused visitorData is replaced once, as Koda does.
 */
export async function resolve(videoId, { fresh = false } = {}) {
  const hit = resolved.get(videoId);
  if (!fresh && hit && Date.now() - hit.at < RESOLVED_TTL_MS) return hit;

  // visionOS, then ANDROID_VR and IOS, as Koda does; a refused visitorData
  // is replaced once before the fallbacks.
  let token = fresh ? await mintVisitor() : await currentVisitor();
  let answer = await playerCall(videoId, token);
  if (answer.kind === "refused" && !fresh) {
    token = await mintVisitor();
    answer = await playerCall(videoId, token);
  }
  for (const C of [ANDROID_VR, IOS]) {
    if (answer.kind === "ok" || answer.kind === "unplayable") break;
    answer = await playerCall(videoId, token, C);
  }
  if (answer.kind !== "ok") {
    const why = answer.reason || answer.status || answer.kind;
    throw Object.assign(new Error(`player ${answer.kind}: ${why}`), { answer });
  }

  const formats = m4aFormats(answer.root.streamingData);
  const saver = (process.env.AUDIO_QUALITY || "normal") === "saver";
  const pick = saver
    ? formats.reduce((a, b) => (Number(a.bitrate) <= Number(b.bitrate) ? a : b), formats[0])
    : formats.reduce(
        (a, b) =>
          Math.abs(Number(a.bitrate) - 128000) <= Math.abs(Number(b.bitrate) - 128000) ? a : b,
        formats[0],
      );
  if (!pick) throw new Error("no AAC format with a plain URL");

  const d = answer.root.videoDetails || {};
  const thumbs = d.thumbnail?.thumbnails || [];
  const entry = {
    url: pick.url,
    length: Number(pick.contentLength) || 0,
    mime: (pick.mimeType || "audio/mp4").split(";")[0],
    meta: {
      title: d.title || "",
      artist: (d.author || "").replace(/ - Topic$/, ""),
      art: thumbs.length ? thumbs[thumbs.length - 1].url : "",
      seconds: Number(d.lengthSeconds) || 0,
    },
    at: Date.now(),
  };
  resolved.set(videoId, entry);
  if (resolved.size > 500) resolved.delete(resolved.keys().next().value);
  return entry;
}

export function forget(videoId) {
  resolved.delete(videoId);
}


// ------------------------------------------------------------- music search

async function musicPost(endpoint, payload) {
  const token = await currentVisitor().catch(() => "");
  const client = { clientName: "WEB_REMIX", clientVersion: WEB_REMIX_VERSION, hl: HL, gl: GL };
  if (token) client.visitorData = token;
  const res = await fetch(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": BROWSER_UA,
      Origin: "https://music.youtube.com",
      "X-YouTube-Client-Name": "67",
      "X-YouTube-Client-Version": WEB_REMIX_VERSION,
      ...(token ? { "X-Goog-Visitor-Id": token } : {}),
    },
    body: JSON.stringify({ ...payload, context: { client } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`music ${endpoint} HTTP ${res.status}`);
  return res.json();
}

/** Every object under `key`, depth first, in document order. */
function collect(node, key, out = []) {
  if (Array.isArray(node)) for (const n of node) collect(n, key, out);
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === key) out.push(v);
      collect(v, key, out);
    }
  }
  return out;
}

const runsText = (t) => (t?.runs || []).map((r) => r.text).join("") || t?.simpleText || "";

/** Songs for a spoken query, best match first. */
export async function searchSongs(query) {
  const root = await musicPost("search", { query, params: SONGS_PARAMS });
  const songs = [];
  const seen = new Set();
  for (const r of collect(root, "musicResponsiveListItemRenderer")) {
    const id =
      r.playlistItemData?.videoId ||
      collect(r.overlay, "watchEndpoint")[0]?.videoId ||
      collect(r.flexColumns, "watchEndpoint")[0]?.videoId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cols = (r.flexColumns || []).map((c) => c.musicResponsiveListItemFlexColumnRenderer?.text);
    const artistRuns = (cols[1]?.runs || []).filter(
      (run) =>
        run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
          ?.browseEndpointContextMusicConfig?.pageType === "MUSIC_PAGE_TYPE_ARTIST",
    );
    songs.push({
      id,
      title: runsText(cols[0]),
      artist: artistRuns.map((x) => x.text).join(", ") || (cols[1]?.runs?.[0]?.text ?? ""),
    });
  }
  return songs;
}

/** YouTube Music's radio for a song: the song first, then what it would play next. */
export async function radio(videoId) {
  const root = await musicPost("next", {
    videoId,
    playlistId: `RDAMVM${videoId}`,
    isAudioOnly: true,
    tunerSettingValue: "AUTOMIX_SETTING_NORMAL",
  });
  const ids = [];
  for (const r of collect(root, "playlistPanelVideoRenderer")) {
    if (r.videoId && !ids.includes(r.videoId)) ids.push(r.videoId);
  }
  return ids;
}

/** Diagnostics: what each client answers for [videoId] from this server. */
export async function probeClients(videoId) {
  const out = {};
  for (const C of [VISION_OS, ANDROID_VR, IOS]) {
    const token = await mintVisitor();
    const a = await playerCall(videoId, token, C);
    out[C.name] = a.kind === "ok" ? `ok (${m4aFormats(a.root.streamingData).length} aac)` : `${a.kind}: ${a.reason || a.status || ""}`;
  }
  return out;
}
