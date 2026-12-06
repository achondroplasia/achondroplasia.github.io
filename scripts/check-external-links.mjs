/* Reports off-site links in dist/ as ok, blocked, or dead. Many journals and
   agencies refuse automated clients (401/403/405/429/999, or a Cloudflare/
   Akamai/Imperva challenge); those are "blocked" and never fail the run.
   Before calling anything dead we retry once with a plain script UA, so a
   transient drop or a false 404 does not break the weekly gate.
   "Dead" means a hard 404/410 after the retry, a hostname that no longer
   resolves, or a refused connection. An unreachable host that still resolves
   is unverifiable from here, so it is listed as blocked, not dead - the
   30 Nov 2026 false alarm was one such connection drop.
   Run after `npm run build`. Exits 1 only when a link is definitely dead. */
import fs from "node:fs";
import path from "node:path";

const DIST = path.resolve("dist");
const CONCURRENCY = 8;
const REQUEST_TIMEOUT = 25000;
/* All attempts for one link share this budget. One slow host can hold one
   worker for a while, but the other workers keep sweeping. */
const LINK_BUDGET = 60000;

/* Identify the checker honestly. Several government sites (FDA, Canada.ca)
   reject browser-impersonating automated requests with a redirect to an
   apology page or a transport error, which used to look like a dead link.
   A descriptive UA with a contact URL gets the real status. */
const UA =
  "achondroplasia-guide-link-check/1.0 (+https://achondroplasia.github.io; contact via GitHub issues)";
/* Retry suspicious results once as an obvious script. Some sites answer a
   browser-ish UA with 404 but serve the real page to curl. */
const PLAIN_UA = "curl/8.7.1";

/* Sites that answer a live page with an error status. GARD is a single-page
   app whose server returns 404 for every disease page, then renders it. */
const FALSE_ERRORS = [/^https:\/\/rarediseases\.info\.nih\.gov\/diseases\//];

/* Statuses that mean "go away, robot" rather than "this page is gone". */
const REFUSAL_STATUSES = [401, 403, 405, 429, 999];
/* Fingerprints of bot interstitials. */
const CHALLENGE_MARKERS = [
  /just a moment/i,
  /attention required/i,
  /access denied/i,
  /cf-error/i,
  /captcha/i,
  /checking your browser/i,
];
/* Wording a real "not found" page uses, as opposed to a rendered app shell. */
const NOT_FOUND_MARKERS = [/page not found/i, /\bnot found\b/i];

const where = new Map(); // url -> Set(pages)
for (const file of fs.readdirSync(DIST).filter((f) => f.endsWith(".html"))) {
  const html = fs.readFileSync(path.join(DIST, file), "utf8");
  for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/g)) {
    const url = m[1].replace(/&amp;/g, "&");
    if (url.includes("achondroplasia.github.io")) continue;
    if (!where.has(url)) where.set(url, new Set());
    where.get(url).add(file.replace(/\.html$/, ""));
  }
}

const is2xx = (status) => status >= 200 && status < 300;

function isChallenge(status, headers, body) {
  if (headers?.get("cf-mitigated")) return true;
  if (status === 403 && /cloudflare/i.test(headers?.get("server") || "")) return true;
  return CHALLENGE_MARKERS.some((re) => re.test(body || ""));
}

function isRefusal(status, headers, body) {
  if (REFUSAL_STATUSES.includes(status)) return true;
  /* 404/410 are judged by whether they render a real page, below. Their
     bodies often mention captcha/access-denied in scripts and footers. */
  if (status === 404 || status === 410) return false;
  /* A challenge interstitial can arrive as 200 or 503, not only 403. */
  return status >= 400 && isChallenge(status, headers, body);
}

/* A 404 that still renders a real page (soft 404, SPA route). */
function isRealPage(contentType, body) {
  if (!body || body.length <= 2000) return false;
  const looksHtml =
    /html/i.test(contentType || "") ||
    /^\s*<!doctype html/i.test(body) ||
    /<html[\s>]/i.test(body);
  if (!looksHtml) return false;
  return !NOT_FOUND_MARKERS.some((re) => re.test(body));
}

async function attempt(url, method, userAgent, deadline) {
  const remaining = Math.min(REQUEST_TIMEOUT, deadline - Date.now());
  if (remaining <= 500) return { error: "timeout" };
  try {
    const res = await fetch(url, {
      method,
      redirect: "follow",
      signal: AbortSignal.timeout(remaining),
      headers: {
        "User-Agent": userAgent,
        Accept: userAgent === PLAIN_UA ? "*/*" : "text/html,application/xhtml+xml,*/*",
      },
    });
    let body = "";
    if (!is2xx(res.status)) {
      /* Only error/challenge bodies matter. Keep a bounded slice. */
      try {
        body = (await res.text()).slice(0, 200000);
      } catch {
        body = "";
      }
    }
    return { status: res.status, headers: res.headers, body };
  } catch (e) {
    const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
    /* Keep the transport code (ENOTFOUND, ECONNREFUSED, ETIMEDOUT, ...):
       the classifier needs it to tell a broken link from a block. */
    const code = String(e?.cause?.code || e?.code || "").toUpperCase();
    return {
      error: aborted ? "timeout" : "unreachable",
      code: /^[A-Z][A-Z0-9_]+$/.test(code) ? code : "",
    };
  }
}

const label = (r) => (r.error ? r.error : String(r.status));

function refusalNote(r) {
  if (r.error) return null;
  return isChallenge(r.status, r.headers, r.body) ? "challenge" : null;
}

const evidence = (first, retry, note) =>
  `${label(first)} -> ${label(retry)}${note ? ` (${note})` : ""}`;

async function check(url) {
  if (FALSE_ERRORS.some((re) => re.test(url))) {
    return { bucket: "blocked", evidence: "known false 404 (GARD SPA)" };
  }

  const deadline = Date.now() + LINK_BUDGET;

  /* HEAD first (cheaper, and some servers reject GET bots), then GET
     whenever HEAD is not a clean 2xx. */
  const head = await attempt(url, "HEAD", UA, deadline);
  if (!head.error && is2xx(head.status)) return { bucket: "ok" };

  /* Honest, descriptive UA for the real request. */
  const first = await attempt(url, "GET", UA, deadline);
  if (!first.error && is2xx(first.status)) return { bucket: "ok" };

  /* One plain-UA retry before calling anything dead. */
  const retry = await attempt(url, "GET", PLAIN_UA, deadline);
  if (!retry.error && is2xx(retry.status)) return { bucket: "ok" };

  if (!retry.error) {
    if (isRefusal(retry.status, retry.headers, retry.body)) {
      return {
        bucket: "blocked",
        evidence: evidence(first, retry, refusalNote(retry) || refusalNote(first)),
      };
    }
    /* Still an error status, but it renders a real page for a plain UA. */
    if ([404, 410].includes(retry.status) && isRealPage(retry.headers?.get("content-type"), retry.body)) {
      return {
        bucket: "blocked",
        evidence: evidence(first, retry, "real page content"),
      };
    }
  }

  /* Transport failures get one more chance to be proven dead. Three
     requests across two UAs already ran, so only a deterministic failure
     counts: the hostname no longer resolves, or the server actively refuses
     the connection. A timeout, reset or TLS hang on a host that still
     resolves is unverifiable from here (geo/IP blocking, rate limiting, a
     flaky route), and calling it dead is exactly the 30 Nov 2026 false
     alarm, so it stays visible in the blocked list instead. */
  if (first.error || retry.error) {
    const code = retry.code || first.code || "";
    const broken = /ENOTFOUND|ENODATA|EAI_AGAIN|EAI_NONAME|ECONNREFUSED/.test(code);
    return broken
      ? { bucket: "dead", evidence: `${evidence(first, retry)} (${code})` }
      : {
          bucket: "blocked",
          evidence: `${evidence(first, retry)} (unreachable from here${code ? `: ${code}` : ""}; host resolves)`,
        };
  }

  /* A hard 404/410 (or another unexpected error status) after the retry. */
  return { bucket: "dead", evidence: evidence(first, retry) };
}

const urls = [...where.keys()];
const results = new Map();
let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < urls.length) {
      const url = urls[next++];
      results.set(url, await check(url));
    }
  })
);

const bucket = (name) => urls.filter((u) => results.get(u).bucket === name);
const ok = bucket("ok");
const blocked = bucket("blocked");
const dead = bucket("dead");
const line = (u) => {
  const result = results.get(u);
  const tag = result.bucket === "ok" ? "ok" : `${result.bucket}: ${result.evidence}`;
  return `  [${tag}] ${u}  (on: ${[...where.get(u)].join(", ")})`;
};

console.log(
  `Checked ${urls.length} external links: ${ok.length} ok, ${blocked.length} blocked, ${dead.length} dead.`
);
if (blocked.length) {
  console.log(
    `\nunverified - blocked by site (probably fine, check by hand occasionally):\n${blocked.map(line).join("\n")}`
  );
}
if (dead.length) {
  console.log(`\nDead or unreachable:\n${dead.map(line).join("\n")}`);
  process.exit(1);
}
