// Koda for Alexa: a custom skill endpoint plus the audio proxy the Echo
// streams from. Runs as a Neon Function (a web-standard fetch handler).
//
//   POST /alexa              the skill endpoint (requests signed by Alexa)
//   GET  /s/<videoId>.m4a    the audio, proxied from YouTube in bounded ranges
//   GET  /health             liveness
//   GET  /debug?q=..&k=..    resolution check, guarded by STREAM_SECRET
import { createHmac, timingSafeEqual } from "node:crypto";
import { verifyAlexaRequest } from "./alexa-verify.mjs";
import { forget, probeClients, radio, resolve, searchSongs, userAgentFor } from "./youtube.mjs";

const SECRET = process.env.STREAM_SECRET || "";
const SKILL_ID = process.env.ALEXA_SKILL_ID || "";
const CHUNK = 10 * 1024 * 1024; // googlevideo paces open-ended requests; Koda reads 10 MB ranges
const MAX_QUEUE = 40;

function baseUrl(request) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const { NEON_BRANCH_ID: b, NEON_FUNCTION_HOST_SUFFIX: s } = process.env;
  if (b && s) return `https://${b}-koda${s}`;
  return new URL(request.url).origin;
}

// --------------------------------------------------------------- signing

const sign = (id) => createHmac("sha256", SECRET).update(id).digest("base64url").slice(0, 22);

function signatureOk(id, given) {
  if (!SECRET || !given) return false;
  const a = Buffer.from(sign(id));
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ----------------------------------------------------------- queue token
// The Echo hands the token of the playing item back on every request, so the
// queue lives in it and the function stays stateless across isolates.

const encodeToken = (ids, i) => `k1.${i}.${ids.join(",")}`;
function decodeToken(token) {
  const m = /^k1\.(\d+)\.([\w,-]+)$/.exec(token || "");
  if (!m) return null;
  const ids = m[2].split(",").filter(Boolean);
  const i = Number(m[1]);
  return i < ids.length ? { ids, i } : null;
}

// ------------------------------------------------------- Alexa responses

const speak = (text, { end = true, reprompt } = {}) => ({
  version: "1.0",
  response: {
    outputSpeech: { type: "PlainText", text },
    ...(reprompt ? { reprompt: { outputSpeech: { type: "PlainText", text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});

const empty = () => ({ version: "1.0", response: {} });

async function playDirective(base, ids, i, behavior, { offset = 0, previous } = {}) {
  const id = ids[i];
  let meta = { title: "", artist: "", art: "" };
  try {
    meta = (await resolve(id)).meta;
  } catch (e) {
    console.warn(`[alexa] metadata for ${id} failed: ${e.message}`);
  }
  const stream = {
    url: `${base}/s/${id}.m4a?k=${sign(id)}`,
    token: encodeToken(ids, i),
    offsetInMilliseconds: offset,
  };
  if (behavior === "ENQUEUE" && previous) stream.expectedPreviousToken = previous;
  return {
    meta,
    directive: {
      type: "AudioPlayer.Play",
      playBehavior: behavior,
      audioItem: {
        stream,
        metadata: {
          title: meta.title || "Koda",
          subtitle: meta.artist || "",
          ...(meta.art ? { art: { sources: [{ url: meta.art }] } } : {}),
        },
      },
    },
  };
}

async function playResponse(base, ids, i, opts = {}) {
  const { meta, directive } = await playDirective(base, ids, i, "REPLACE_ALL", opts);
  const res = { version: "1.0", response: { directives: [directive], shouldEndSession: true } };
  if (opts.announce && meta.title) {
    const who = meta.artist ? ` de ${meta.artist}` : "";
    res.response.outputSpeech = { type: "PlainText", text: `Poniendo ${meta.title}${who}.` };
  }
  return res;
}

const stopResponse = () => ({
  version: "1.0",
  response: { directives: [{ type: "AudioPlayer.Stop" }], shouldEndSession: true },
});

async function startQuery(base, query) {
  const songs = await searchSongs(query);
  if (!songs.length) return speak(`No encontré nada para ${query}.`);
  const first = songs[0].id;
  let ids = [];
  try {
    ids = await radio(first);
  } catch (e) {
    console.warn(`[alexa] radio for ${first} failed: ${e.message}`);
  }
  if (!ids.length) ids = songs.map((s) => s.id);
  if (ids[0] !== first) ids = [first, ...ids.filter((x) => x !== first)];
  return playResponse(base, ids.slice(0, MAX_QUEUE), 0, { announce: true });
}

async function skip(base, token, delta, { silent = false } = {}) {
  const q = decodeToken(token);
  const j = q ? q.i + delta : -1;
  if (!q || j < 0 || j >= q.ids.length) {
    return silent ? empty() : speak(delta > 0 ? "No hay más canciones en la cola." : "Esta es la primera canción.");
  }
  return playResponse(base, q.ids, j);
}

async function handleAlexa(base, body) {
  const req = body.request || {};
  const player = body.context?.AudioPlayer || {};
  const type = req.type || "";

  if (type === "LaunchRequest") {
    return speak("Koda está listo. ¿Qué quieres escuchar?", {
      end: false,
      reprompt: "Dime una canción o un artista, por ejemplo: pon Bad Bunny.",
    });
  }
  if (type === "SessionEndedRequest") return empty();

  if (type.startsWith("AudioPlayer.")) {
    if (type === "AudioPlayer.PlaybackNearlyFinished") {
      const q = decodeToken(req.token);
      if (!q || q.i + 1 >= q.ids.length) return empty();
      const { directive } = await playDirective(base, q.ids, q.i + 1, "ENQUEUE", { previous: req.token });
      return { version: "1.0", response: { directives: [directive], shouldEndSession: true } };
    }
    if (type === "AudioPlayer.PlaybackFailed") {
      console.warn(`[alexa] playback failed: ${JSON.stringify(req.error)}`);
      const q = decodeToken(req.token);
      if (q) forget(q.ids[q.i]);
      return empty();
    }
    return empty(); // Started, Finished, Stopped: nothing to say
  }

  if (type.startsWith("PlaybackController.")) {
    if (type === "PlaybackController.NextCommandIssued") return skip(base, player.token, 1, { silent: true });
    if (type === "PlaybackController.PreviousCommandIssued") return skip(base, player.token, -1, { silent: true });
    if (type === "PlaybackController.PauseCommandIssued") return stopResponse();
    if (type === "PlaybackController.PlayCommandIssued") {
      const q = decodeToken(player.token);
      if (!q) return empty();
      const r = await playResponse(base, q.ids, q.i, { offset: player.offsetInMilliseconds || 0 });
      delete r.response.shouldEndSession;
      return r;
    }
    return empty();
  }

  if (type === "System.ExceptionEncountered") {
    console.warn(`[alexa] exception: ${JSON.stringify(req.error)}`);
    return empty();
  }

  if (type === "IntentRequest") {
    const name = req.intent?.name || "";
    switch (name) {
      case "PlayIntent": {
        const query = req.intent.slots?.query?.value?.trim();
        if (!query) return speak("¿Qué quieres escuchar?", { end: false, reprompt: "Dime una canción o un artista." });
        return startQuery(base, query);
      }
      case "AMAZON.NextIntent":
        return skip(base, player.token, 1);
      case "AMAZON.PreviousIntent":
        return skip(base, player.token, -1);
      case "AMAZON.StartOverIntent": {
        const q = decodeToken(player.token);
        return q ? playResponse(base, q.ids, q.i) : speak("No hay nada sonando.");
      }
      case "AMAZON.ResumeIntent": {
        const q = decodeToken(player.token);
        if (!q) return speak("No hay nada que reanudar. Dime qué quieres escuchar.", { end: false });
        return playResponse(base, q.ids, q.i, { offset: player.offsetInMilliseconds || 0 });
      }
      case "AMAZON.PauseIntent":
      case "AMAZON.StopIntent":
      case "AMAZON.CancelIntent":
        return stopResponse();
      case "AMAZON.HelpIntent":
        return speak(
          "Puedes decir: pon, y el nombre de una canción o un artista. Luego: siguiente, anterior, pausa o continúa.",
          { end: false, reprompt: "¿Qué quieres escuchar?" },
        );
      case "AMAZON.FallbackIntent":
        return speak("No te entendí. Prueba diciendo: pon, y una canción.", { end: false });
      default:
        // Loop, shuffle and repeat: required by the AudioPlayer interface, not offered.
        return speak("Eso todavía no lo puedo hacer en Koda.");
    }
  }
  return empty();
}

// ---------------------------------------------------------- audio proxy

function parseRange(header, length) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || "");
  if (!m) return null;
  let start = m[1] === "" ? null : Number(m[1]);
  let end = m[2] === "" ? null : Number(m[2]);
  if (start === null && end !== null) {
    start = Math.max(0, length - end);
    end = length - 1;
  }
  if (start === null) return null;
  if (end === null || end >= length) end = length - 1;
  if (start > end) return "invalid";
  return { start, end };
}

async function fetchRange(url, start, end, signal) {
  return fetch(url, {
    headers: { "User-Agent": userAgentFor(url), Range: `bytes=${start}-${end}` },
    signal,
  });
}

async function serveAudio(request, id) {
  let info = await resolve(id);
  if (!info.length) {
    // No contentLength in the response: learn it from a one-byte range.
    const r = await fetchRange(info.url, 0, 0);
    const total = /\/(\d+)$/.exec(r.headers.get("content-range") || "")?.[1];
    await r.body?.cancel();
    info.length = Number(total) || 0;
    if (!info.length) return new Response("unknown length", { status: 502 });
  }
  const length = info.length;
  const range = parseRange(request.headers.get("range"), length);
  if (range === "invalid") {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${length}` } });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : length - 1;

  const headers = {
    "Content-Type": info.mime || "audio/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    "Cache-Control": "no-store",
  };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${length}`;
  if (request.method === "HEAD") return new Response(null, { status: range ? 206 : 200, headers });

  const abort = new AbortController();
  let pos = start;
  let reader = null;
  let retried = false;

  async function openChunk() {
    const last = Math.min(pos + CHUNK - 1, end);
    let res = await fetchRange(info.url, pos, last, abort.signal);
    if ((res.status === 403 || res.status === 410) && !retried) {
      // A refused URL: resolve again under a fresh identity, once per stream.
      retried = true;
      await res.body?.cancel();
      info = await resolve(id, { fresh: true });
      res = await fetchRange(info.url, pos, last, abort.signal);
    }
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`googlevideo HTTP ${res.status} at ${pos}`);
    }
    reader = res.body.getReader();
  }

  const body = new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          if (pos > end) {
            controller.close();
            return;
          }
          if (!reader) await openChunk();
          const { done, value } = await reader.read();
          if (done) {
            reader = null; // this range is used up; the next pull opens the following one
            continue;
          }
          const room = end - pos + 1;
          const piece = value.byteLength > room ? value.subarray(0, room) : value;
          pos += piece.byteLength;
          controller.enqueue(piece);
          return;
        }
      } catch (e) {
        console.warn(`[stream] ${id}: ${e.message}`);
        forget(id);
        controller.error(e);
      }
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(body, { status: range ? 206 : 200, headers });
}

// ---------------------------------------------------------------- router

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") return new Response("ok");

    if (path === "/alexa" && request.method === "POST") {
      const raw = await request.text();
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return new Response("bad json", { status: 400 });
      }
      try {
        await verifyAlexaRequest(request.headers, raw, body);
      } catch (e) {
        console.warn(`[alexa] rejected: ${e.message}`);
        return new Response("forbidden", { status: 400 });
      }
      const appId = body.context?.System?.application?.applicationId || body.session?.application?.applicationId;
      if (SKILL_ID && appId !== SKILL_ID) return new Response("wrong skill", { status: 400 });
      try {
        return Response.json(await handleAlexa(baseUrl(request), body));
      } catch (e) {
        console.error(`[alexa] ${e.stack || e.message}`);
        return Response.json(speak("Lo siento, YouTube no respondió. Inténtalo de nuevo en un momento."));
      }
    }

    const s = /^\/s\/([\w-]{11})\.m4a$/.exec(path);
    if (s && (request.method === "GET" || request.method === "HEAD")) {
      if (!signatureOk(s[1], url.searchParams.get("k"))) return new Response("forbidden", { status: 403 });
      try {
        return await serveAudio(request, s[1]);
      } catch (e) {
        console.error(`[stream] ${s[1]}: ${e.message}`);
        return new Response("upstream error", { status: 502 });
      }
    }

    if (path === "/debug") {
      if (!SECRET || url.searchParams.get("k") !== SECRET) return new Response("forbidden", { status: 403 });
      const out = {};
      try {
        if (url.searchParams.get("v")) return Response.json(await probeClients(url.searchParams.get("v")));
        const songs = await searchSongs(url.searchParams.get("q") || "bad bunny");
        out.search = songs.slice(0, 5);
        if (songs[0]) {
          out.radio = (await radio(songs[0].id)).slice(0, 10);
          const r = await resolve(songs[0].id, { fresh: true });
          out.resolved = { meta: r.meta, length: r.length, mime: r.mime };
          const probe = await fetchRange(r.url, Math.max(0, r.length - 1024), r.length - 1);
          out.lastBytes = probe.status;
          await probe.body?.cancel();
          out.streamUrl = `${baseUrl(request)}/s/${songs[0].id}.m4a?k=${sign(songs[0].id)}`;
        }
      } catch (e) {
        out.error = e.message;
      }
      return Response.json(out);
    }

    return new Response("not found", { status: 404 });
  },
};
export { handleAlexa }; // for tests
