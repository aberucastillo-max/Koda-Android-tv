// Checks that a request really comes from Alexa, as Amazon requires of a
// skill hosted on its own HTTPS endpoint:
// https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html
import { X509Certificate, verify as cryptoVerify } from "node:crypto";
import { rootCertificates } from "node:tls";

const certCache = new Map(); // url -> { chain, at }
const roots = rootCertificates.map((pem) => new X509Certificate(pem));

function validCertUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.hostname.toLowerCase() === "s3.amazonaws.com" &&
    u.pathname.startsWith("/echo.api/") &&
    (u.port === "" || u.port === "443")
  );
}

async function loadChain(url) {
  const hit = certCache.get(url);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.chain;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`cert chain HTTP ${res.status}`);
  const pem = await res.text();
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const chain = blocks.map((b) => new X509Certificate(b));
  if (!chain.length) throw new Error("empty cert chain");
  certCache.set(url, { chain, at: Date.now() });
  return chain;
}

function chainTrusted(chain) {
  const now = Date.now();
  for (const c of chain) {
    if (new Date(c.validFrom).getTime() > now || new Date(c.validTo).getTime() < now) return false;
  }
  if (!(chain[0].subjectAltName || "").split(/,\s*/).includes("DNS:echo-api.amazon.com")) return false;
  for (let i = 0; i < chain.length - 1; i++) {
    if (!chain[i].checkIssued(chain[i + 1]) || !chain[i].verify(chain[i + 1].publicKey)) return false;
  }
  const top = chain[chain.length - 1];
  return roots.some(
    (root) =>
      root.fingerprint256 === top.fingerprint256 ||
      (top.checkIssued(root) && top.verify(root.publicKey)),
  );
}

/**
 * Throws unless [rawBody] is signed by Alexa and recent.
 * @param {Headers} headers
 * @param {string} rawBody
 * @param {object} body the parsed request envelope
 */
export async function verifyAlexaRequest(headers, rawBody, body) {
  const certUrl = headers.get("signaturecertchainurl");
  const sig256 = headers.get("signature-256");
  const sig1 = headers.get("signature");
  if (!certUrl || (!sig256 && !sig1)) throw new Error("missing signature headers");
  if (!validCertUrl(certUrl)) throw new Error("bad cert url");

  const chain = await loadChain(certUrl);
  if (!chainTrusted(chain)) throw new Error("untrusted cert chain");

  const ok = sig256
    ? cryptoVerify("sha256", Buffer.from(rawBody), chain[0].publicKey, Buffer.from(sig256, "base64"))
    : cryptoVerify("sha1", Buffer.from(rawBody), chain[0].publicKey, Buffer.from(sig1, "base64"));
  if (!ok) throw new Error("bad signature");

  const ts = Date.parse(body?.request?.timestamp || "");
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 150_000) throw new Error("stale request");
}
