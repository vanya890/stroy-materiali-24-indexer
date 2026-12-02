export const SHOP_HOST = "stroy-materiali-24.ru";
export const SITEMAP_URL = "https://" + SHOP_HOST + "/sitemap.xml";
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_KEY_FILE_URL = "https://stroy-materiali-24.ru/e66cfcbea19449f090b570e2a79c077c.txt";

export const INDEXNOW_BATCH_SIZE = 10_000;
export const LAST_MODIFIED_KEY = "sitemap:last-modified";
export const SITEMAP_ETAG_KEY = "sitemap:etag";
export const SITEMAP_NEXT_POLL_KEY = "sitemap:next-poll-at";
export const SITEMAP_FALLBACK_POLL_MS = 5 * 60 * 1000;
export const SNAPSHOT_KEY = "sitemap:url-snapshot";
export const COOLDOWN_KEY = "indexnow:cooldown-until";
export const RETRY_STATE_KEY = "indexnow:retry-state";
export const PENDING_JOB_KEY = "indexnow:pending-job";
export const KEY_STATUS_KEY = "indexnow:key-status";
export const LAST_SUBMISSION_KEY = "indexnow:last-submission";
export const GITHUB_LEASE_KEY = "indexnow:github-lease";
export const GITHUB_JWKS_KEY = "github:oidc:jwks";
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_AUDIENCE = "insales-indexnow-sender";
export const GITHUB_OIDC_JWKS_URL = GITHUB_OIDC_ISSUER + "/.well-known/jwks";
export const GITHUB_REPOSITORY = "vanya890/stroy-materiali-24-indexer";
export const GITHUB_REPOSITORY_ID = "1478002106";
export const GITHUB_OWNER_ID = "19227465";
export const GITHUB_WORKFLOW_REF = GITHUB_REPOSITORY + "/.github/workflows/indexnow-sender.yml@refs/heads/main";
export const GITHUB_DISPATCH_KEY = "github:dispatch-state";
export const GITHUB_DISPATCH_URL = "https://api.github.com/repos/" + GITHUB_REPOSITORY + "/actions/workflows/indexnow-sender.yml/dispatches";
export const GITHUB_DISPATCH_RETRY_MS = 6 * 60 * 1000;
export const GITHUB_DISPATCH_BACKOFF_BASE_MS = 60 * 1000;
export const GITHUB_DISPATCH_BACKOFF_MAX_MS = 30 * 60 * 1000;
export const GITHUB_LEASE_MS = 4 * 60 * 1000;
export const GITHUB_JWKS_CACHE_MS = 6 * 60 * 60 * 1000;

export const MIN_RATE_LIMIT_WAIT_MS = 10 * 60 * 1000;
export const BASE_RATE_LIMIT_WAIT_MS = 15 * 60 * 1000;
export const MAX_RATE_LIMIT_WAIT_MS = 24 * 60 * 60 * 1000;
export const BASE_TRANSIENT_WAIT_MS = 2 * 60 * 1000;
export const MAX_TRANSIENT_WAIT_MS = 60 * 60 * 1000;
export const BASE_PERMANENT_WAIT_MS = 6 * 60 * 60 * 1000;
export const MAX_PERMANENT_WAIT_MS = 24 * 60 * 60 * 1000;
export const RETRY_COUNTER_RESET_MS = 24 * 60 * 60 * 1000;

const EXPECTED_INDEXNOW_KEY = INDEXNOW_KEY_FILE_URL.split("/").pop().replace(/\.txt$/i, "");

function decodeXmlText(value) {
  if (!value.includes("&")) return value;
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => decodeCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});/g, (_, decimal) => decodeCodePoint(parseInt(decimal, 10)));
}

function decodeCodePoint(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
    return "";
  }
  return String.fromCodePoint(value);
}

function readXmlTag(block, tagName) {
  const openingTag = "<" + tagName + ">";
  const closingTag = "</" + tagName + ">";
  const openingIndex = block.indexOf(openingTag);
  if (openingIndex === -1) return null;

  const valueStart = openingIndex + openingTag.length;
  const closingIndex = block.indexOf(closingTag, valueStart);
  if (closingIndex === -1) return null;

  return decodeXmlText(block.slice(valueStart, closingIndex).trim());
}

/**
 * Parse a standard InSales urlset into a URL -> lastmod snapshot.
 * Only absolute HTTPS URLs on the exact configured hostname are accepted.
 */
export function parseSitemap(xml, expectedHost = SHOP_HOST) {
  if (typeof xml !== "string" || !xml.includes("<urlset")) {
    throw new Error("Sitemap must contain a <urlset> root element");
  }

  const snapshot = {};
  let rejectedUrls = 0;
  let missingLastmod = 0;
  let cursor = 0;

  while (true) {
    const urlStart = xml.indexOf("<url>", cursor);
    if (urlStart === -1) break;

    const urlEnd = xml.indexOf("</url>", urlStart + 5);
    if (urlEnd === -1) {
      throw new Error("Sitemap contains an unterminated <url> element");
    }

    const block = xml.slice(urlStart + 5, urlEnd);
    const rawLocation = readXmlTag(block, "loc");
    const lastmod = readXmlTag(block, "lastmod") || "";

    if (!rawLocation) {
      rejectedUrls += 1;
    } else {
      try {
        const parsed = new URL(rawLocation);
        const hostMatches = parsed.hostname.toLowerCase() === expectedHost.toLowerCase();
        const safeUrl = parsed.protocol === "https:" &&
          hostMatches &&
          !parsed.username &&
          !parsed.password &&
          !parsed.port &&
          !parsed.hash &&
          !/%(?![0-9a-f]{2})/i.test(parsed.href);

        if (!safeUrl) {
          rejectedUrls += 1;
        } else {
          snapshot[parsed.href] = lastmod;
          if (!lastmod) missingLastmod += 1;
        }
      } catch {
        rejectedUrls += 1;
      }
    }

    cursor = urlEnd + 6;
  }

  if (Object.keys(snapshot).length === 0) {
    throw new Error("Sitemap contains no valid URLs for the configured host");
  }

  return { snapshot, rejectedUrls, missingLastmod };
}

/**
 * lastmod is the change signal supplied by InSales.
 * A URL absent from the current Sitemap is treated as deleted.
 */
export function diffSnapshots(previous, current) {
  const changed = [];
  const removed = [];

  for (const [url, lastmod] of Object.entries(current)) {
    if (!Object.hasOwn(previous, url) || previous[url] !== lastmod) {
      changed.push(url);
    }
  }

  for (const url of Object.keys(previous)) {
    if (!Object.hasOwn(current, url)) {
      removed.push(url);
    }
  }

  changed.sort();
  removed.sort();
  return { changed, removed };
}

export function batchUrls(urls, batchSize = INDEXNOW_BATCH_SIZE) {
  if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > INDEXNOW_BATCH_SIZE) {
    throw new Error("Batch size must be an integer between 1 and 10,000");
  }

  const batches = [];
  for (let index = 0; index < urls.length; index += batchSize) {
    batches.push(urls.slice(index, index + batchSize));
  }
  return batches;
}

export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;

  const trimmed = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  const retryAt = Date.parse(trimmed);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - now) : null;
}

export function calculateRetryDelay(kind, attempt, retryAfter = null, now = Date.now()) {
  const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1));
  let base;
  let cap;

  if (kind === "rate_limit") {
    base = BASE_RATE_LIMIT_WAIT_MS;
    cap = MAX_RATE_LIMIT_WAIT_MS;
  } else if (kind === "permanent") {
    base = BASE_PERMANENT_WAIT_MS;
    cap = MAX_PERMANENT_WAIT_MS;
  } else {
    base = BASE_TRANSIENT_WAIT_MS;
    cap = MAX_TRANSIENT_WAIT_MS;
  }

  const exponential = Math.min(base * (2 ** Math.min(safeAttempt - 1, 16)), cap);
  const serverDelay = parseRetryAfter(retryAfter, now) || 0;
  const protocolMinimum = kind === "rate_limit" ? MIN_RATE_LIMIT_WAIT_MS : 0;
  return Math.max(exponential, serverDelay, protocolMinimum);
}

function createHttpError(label, response) {
  let responseText = "";
  const retryAfter = response.headers.get("retry-after");

  return response.text().catch(() => "").then((body) => {
    responseText = String(body || "").slice(0, 300);
    const error = new Error(
      label + " request failed: " + response.status +
      "; Retry-After: " + (retryAfter || "not provided") +
      (responseText ? "; response: " + responseText : "")
    );
    error.status = response.status;
    error.retryAfter = retryAfter;
    error.retryClass = response.status === 429
      ? "rate_limit"
      : (response.status === 408 || response.status === 425 || response.status >= 500)
        ? "transient"
        : "permanent";
    throw error;
  });
}

function markError(error, retryClass) {
  const result = error instanceof Error ? error : new Error(String(error));
  if (!result.retryClass) result.retryClass = retryClass;
  return result;
}

function readRetryState(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function applyRetryPolicy(state, error) {
  const now = Date.now();
  const kind = error.retryClass || "transient";
  const retryState = readRetryState(await state.get(RETRY_STATE_KEY));
  const attemptsKey = kind + "Attempts";
  const lastAtKey = kind + "LastAt";

  let previousAttempts = Number(retryState[attemptsKey]) || 0;
  const previousAt = Number(retryState[lastAtKey]) || 0;
  if (!previousAt || now - previousAt > RETRY_COUNTER_RESET_MS) {
    previousAttempts = 0;
  }

  const attempt = previousAttempts + 1;
  const delayMs = calculateRetryDelay(kind, attempt, error.retryAfter, now);
  const retryAt = now + delayMs;

  const nextRetryState = {
    ...retryState,
    version: 1,
    [attemptsKey]: attempt,
    [lastAtKey]: now,
    lastFailure: {
      at: now,
      kind,
      status: Number(error.status) || null,
      message: String(error.message || error).slice(0, 500),
      retryAt,
      attempt,
    },
  };

  await state.put(RETRY_STATE_KEY, JSON.stringify(nextRetryState));
  await state.put(COOLDOWN_KEY, String(retryAt));

  error.retryAt = retryAt;
  error.retryAttempt = attempt;
  error.retryDelayMs = delayMs;
  return { retryAt, attempt, delayMs, kind };
}

async function loadIndexNowKey(fetchImpl) {
  let response;
  try {
    response = await fetchImpl(INDEXNOW_KEY_FILE_URL, { method: "GET" });
  } catch (error) {
    throw markError(error, "transient");
  }

  if (!response.ok) {
    await createHttpError("IndexNow key file", response);
  }

  const key = (await response.text()).trim();
  if (
    key !== EXPECTED_INDEXNOW_KEY ||
    !/^[a-f0-9]{8,128}$/i.test(key)
  ) {
    throw markError(
      new Error("IndexNow key file content does not match its filename or protocol format"),
      "permanent",
    );
  }
  return key;
}

async function submitBatch(urlList, key, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        host: SHOP_HOST,
        key,
        urlList,
      }),
    });
  } catch (error) {
    throw markError(error, "transient");
  }

  // IndexNow defines 200 (OK) and 202 (Accepted). Other 2xx codes
  // are not treated as a protocol-level confirmation.
  if (response.status !== 200 && response.status !== 202) {
    await createHttpError("IndexNow", response);
  }

  return response.status;
}

function parsePendingJob(raw) {
  let job;
  try {
    job = JSON.parse(raw);
  } catch {
    throw markError(new Error("Stored IndexNow pending job is invalid JSON"), "permanent");
  }

  const valid = job &&
    job.version === 1 &&
    Array.isArray(job.urls) &&
    job.targetSnapshot &&
    typeof job.targetSnapshot === "object" &&
    !Array.isArray(job.targetSnapshot) &&
    typeof job.targetLastModified === "string" &&
    Number.isInteger(job.batchIndex) &&
    job.batchIndex >= 0 &&
    Array.isArray(job.responseStatuses) &&
    job.urls.length > 0 &&
    job.batchIndex <= Math.ceil(job.urls.length / INDEXNOW_BATCH_SIZE);

  if (!valid) {
    throw markError(new Error("Stored IndexNow pending job has an invalid shape"), "permanent");
  }
  return job;
}

async function commitSnapshot(state, snapshot, lastModified, etag = null, nextPollAt = null) {
  // Commit the snapshot and its validators before the informational
  // Last-Modified value. InSales may refresh Last-Modified on each request,
  // so ETag is the only conditional validator when the origin supplies it.
  await state.put(SNAPSHOT_KEY, JSON.stringify(snapshot));

  if (etag) {
    await state.put(SITEMAP_ETAG_KEY, etag);
    await state.delete(SITEMAP_NEXT_POLL_KEY);
  } else {
    await state.delete(SITEMAP_ETAG_KEY);
    const fallbackAt = Number(nextPollAt) || (Date.now() + SITEMAP_FALLBACK_POLL_MS);
    await state.put(SITEMAP_NEXT_POLL_KEY, String(fallbackAt));
  }

  if (lastModified) {
    await state.put(LAST_MODIFIED_KEY, lastModified);
  } else {
    await state.delete(LAST_MODIFIED_KEY);
  }
}

async function finishPendingJob(state, job) {
  const keyStatus = job.responseStatuses.includes(200) ? "verified" : "pending";
  const completedAt = Date.now();
  const batchCount = Math.ceil(job.urls.length / INDEXNOW_BATCH_SIZE);

  await state.put(KEY_STATUS_KEY, keyStatus);
  await state.put(LAST_SUBMISSION_KEY, JSON.stringify({
    at: completedAt,
    httpStatuses: job.responseStatuses,
    acceptedUrlCount: job.urls.length,
    changedCount: job.changedCount || 0,
    removedCount: job.removedCount || 0,
    batchCount,
    keyStatus,
  }));
  await commitSnapshot(
    state,
    job.targetSnapshot,
    job.targetLastModified,
    job.targetEtag || null,
    Number(job.targetNextPollAt) || null,
  );
  await state.delete(PENDING_JOB_KEY);
  await state.delete(GITHUB_DISPATCH_KEY);
  await state.delete(GITHUB_LEASE_KEY);
  await state.delete(COOLDOWN_KEY);
  await state.delete(RETRY_STATE_KEY);

  return {
    status: "submitted",
    initialSync: false,
    acceptedUrlCount: job.urls.length,
    changedCount: job.changedCount || 0,
    removedCount: job.removedCount || 0,
    batchCount,
    httpStatuses: job.responseStatuses,
    keyStatus,
    totalUrls: Object.keys(job.targetSnapshot).length,
  };
}


function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function decodeJwtJson(value) {
  try {
    return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
  } catch {
    throw new Error("GitHub OIDC token contains malformed JSON");
  }
}

/** Verify the GitHub Actions identity token and its repository/workflow claims. */
export async function verifyGitHubOIDCToken(token, jwks, now = Date.now()) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("GitHub OIDC token has an invalid structure");

  const header = decodeJwtJson(parts[0]);
  const claims = decodeJwtJson(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new Error("GitHub OIDC token uses an unsupported signing algorithm");
  }

  const signingKey = Array.isArray(jwks?.keys)
    ? jwks.keys.find(key => key.kid === header.kid && key.kty === "RSA" && key.alg === "RS256")
    : null;
  if (!signingKey) throw new Error("GitHub OIDC signing key was not found");

  let validSignature = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      signingKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    validSignature = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
  } catch {
    throw new Error("GitHub OIDC token signature could not be verified");
  }
  if (!validSignature) throw new Error("GitHub OIDC token signature is invalid");

  const nowSeconds = Math.floor(now / 1000);
  const audienceMatches = claims.aud === GITHUB_OIDC_AUDIENCE ||
    (Array.isArray(claims.aud) && claims.aud.includes(GITHUB_OIDC_AUDIENCE));
  const failedClaims = [];
  if (claims.iss !== GITHUB_OIDC_ISSUER) failedClaims.push("iss");
  if (!audienceMatches) failedClaims.push("aud");
  if (!Number.isFinite(claims.exp) || claims.exp <= nowSeconds) failedClaims.push("exp");
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > nowSeconds + 30)) failedClaims.push("nbf");
  if (claims.repository !== GITHUB_REPOSITORY) failedClaims.push("repository");
  if (String(claims.repository_id) !== GITHUB_REPOSITORY_ID) failedClaims.push("repository_id");
  if (String(claims.repository_owner_id) !== GITHUB_OWNER_ID) failedClaims.push("repository_owner_id");
  if (claims.ref !== "refs/heads/main") failedClaims.push("ref");
  if (claims.workflow_ref !== GITHUB_WORKFLOW_REF) failedClaims.push("workflow_ref");
  const expectedSubject = "repo:vanya890@" + GITHUB_OWNER_ID + "/stroy-materiali-24-indexer@" + GITHUB_REPOSITORY_ID + ":ref:refs/heads/main";
  if (claims.sub !== expectedSubject) failedClaims.push("sub");

  if (failedClaims.length > 0) {
    throw new Error("GitHub OIDC token claims rejected: " + failedClaims.join(", "));
  }
  return claims;
}

async function loadGitHubJwks(state, fetchImpl, now = Date.now()) {
  const cachedRaw = await state.get(GITHUB_JWKS_KEY);
  if (cachedRaw) {
    try {
      const cached = JSON.parse(cachedRaw);
      if (cached.expiresAt > now && Array.isArray(cached.keys) && cached.keys.length > 0) {
        return { keys: cached.keys };
      }
    } catch {
      // Refresh a malformed cache entry from GitHub.
    }
  }

  const response = await fetchImpl(GITHUB_OIDC_JWKS_URL, { method: "GET" });
  if (!response.ok) throw new Error("Unable to load GitHub OIDC signing keys: HTTP " + response.status);
  const jwks = await response.json();
  if (!Array.isArray(jwks?.keys) || jwks.keys.length === 0) {
    throw new Error("GitHub OIDC signing-key response is invalid");
  }
  await state.put(GITHUB_JWKS_KEY, JSON.stringify({
    expiresAt: now + GITHUB_JWKS_CACHE_MS,
    keys: jwks.keys,
  }));
  return jwks;
}

/**
 * Trigger the sender workflow only when a pending batch needs processing.
 * The dispatch checkpoint prevents every minute Cron tick from creating a
 * duplicate workflow while GitHub is starting the previous run.
 */
export async function dispatchGitHubWorkflow(env, fetchImpl = fetch, now = Date.now()) {
  const state = env?.STATE;
  if (!state) throw new Error("Missing Cloudflare KV binding: STATE");
  if (typeof env.GITHUB_DISPATCH_TOKEN !== "string" || !env.GITHUB_DISPATCH_TOKEN.trim()) {
    return { status: "dispatch_unconfigured" };
  }

  const cooldownUntil = Number(await state.get(COOLDOWN_KEY));
  if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
    return { status: "cooldown", retryAt: cooldownUntil };
  }

  const pendingRaw = await state.get(PENDING_JOB_KEY);
  if (pendingRaw === null) {
    await state.delete(GITHUB_DISPATCH_KEY);
    return { status: "idle" };
  }
  const job = parsePendingJob(pendingRaw);

  const leaseRaw = await state.get(GITHUB_LEASE_KEY);
  if (leaseRaw) {
    try {
      const lease = JSON.parse(leaseRaw);
      if (Number(lease.expiresAt) > now) {
        return { status: "leased", retryAt: lease.expiresAt };
      }
    } catch {
      // Ignore malformed leases; claimIndexNowBatch will replace them.
    }
  }

  let previous = {};
  const previousRaw = await state.get(GITHUB_DISPATCH_KEY);
  if (previousRaw) {
    try {
      previous = JSON.parse(previousRaw) || {};
    } catch {
      previous = {};
    }
  }

  const jobId = String(job.createdAt);
  const sameBatch = previous.jobId === jobId && previous.batchIndex === job.batchIndex;
  if (sameBatch && Number(previous.nextAttemptAt) > now) {
    return { status: "dispatch_deferred", retryAt: Number(previous.nextAttemptAt) };
  }

  const attempt = sameBatch ? Math.max(0, Number(previous.attempt) || 0) + 1 : 1;
  const dispatchState = {
    version: 1,
    jobId,
    batchIndex: job.batchIndex,
    attempt,
    status: "dispatching",
    requestedAt: now,
    nextAttemptAt: now + GITHUB_DISPATCH_RETRY_MS,
  };
  // Persist the guard before calling GitHub. If the Worker is interrupted
  // after this write, the next Cron tick retries after the guard expires.
  await state.put(GITHUB_DISPATCH_KEY, JSON.stringify(dispatchState));

  let response;
  try {
    response = await fetchImpl(GITHUB_DISPATCH_URL, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + env.GITHUB_DISPATCH_TOKEN.trim(),
        "User-Agent": "stroy-materiali-24-indexer",
        "X-GitHub-Api-Version": "2026-03-10",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
  } catch (error) {
    const delayMs = Math.min(
      GITHUB_DISPATCH_BACKOFF_BASE_MS * (2 ** Math.min(attempt - 1, 10)),
      GITHUB_DISPATCH_BACKOFF_MAX_MS,
    );
    dispatchState.status = "failed";
    dispatchState.error = String(error.message || error).slice(0, 300);
    dispatchState.nextAttemptAt = now + delayMs;
    await state.put(GITHUB_DISPATCH_KEY, JSON.stringify(dispatchState));
    return { status: "dispatch_retry_scheduled", retryAt: dispatchState.nextAttemptAt, attempt };
  }

  if (response.status !== 204) {
    const retryAfter = response.headers.get("retry-after");
    const serverDelay = parseRetryAfter(retryAfter, now) || 0;
    const backoffDelay = Math.min(
      GITHUB_DISPATCH_BACKOFF_BASE_MS * (2 ** Math.min(attempt - 1, 10)),
      GITHUB_DISPATCH_BACKOFF_MAX_MS,
    );
    const delayMs = Math.max(backoffDelay, serverDelay);
    const responseText = await response.text().catch(() => "");
    dispatchState.status = "failed";
    dispatchState.httpStatus = response.status;
    dispatchState.error = String(responseText).slice(0, 300);
    dispatchState.nextAttemptAt = now + delayMs;
    await state.put(GITHUB_DISPATCH_KEY, JSON.stringify(dispatchState));
    console.error(JSON.stringify({
      event: "github_workflow_dispatch_failed",
      httpStatus: response.status,
      attempt,
      retryAt: new Date(dispatchState.nextAttemptAt).toISOString(),
    }));
    return { status: "dispatch_retry_scheduled", httpStatus: response.status, retryAt: dispatchState.nextAttemptAt, attempt };
  }

  dispatchState.status = "dispatched";
  dispatchState.dispatchedAt = now;
  await state.put(GITHUB_DISPATCH_KEY, JSON.stringify(dispatchState));
  console.log(JSON.stringify({
    event: "github_workflow_dispatched",
    jobId,
    batchIndex: job.batchIndex,
    attempt,
  }));
  return { status: "dispatched", jobId, batchIndex: job.batchIndex, attempt };
}

async function authorizeGitHubRequest(request, state, fetchImpl) {
  const authorization = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) throw new Error("Missing GitHub Actions bearer token");
  const jwks = await loadGitHubJwks(state, fetchImpl);
  return verifyGitHubOIDCToken(match[1], jwks);
}

/** Return one pending batch for the authenticated GitHub Actions sender. */
export async function claimIndexNowBatch(env, fetchImpl = fetch, now = Date.now()) {
  const state = env?.STATE;
  if (!state) throw new Error("Missing Cloudflare KV binding: STATE");

  const cooldownUntil = Number(await state.get(COOLDOWN_KEY));
  if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
    return { status: "cooldown", retryAt: cooldownUntil };
  }

  const pendingRaw = await state.get(PENDING_JOB_KEY);
  if (pendingRaw === null) return { status: "idle" };
  const job = parsePendingJob(pendingRaw);
  const existingLeaseRaw = await state.get(GITHUB_LEASE_KEY);
  if (existingLeaseRaw) {
    try {
      const existingLease = JSON.parse(existingLeaseRaw);
      if (Number(existingLease.expiresAt) > now) {
        return { status: "busy", retryAt: existingLease.expiresAt };
      }
    } catch {
      // Replace a malformed lease; the pending job remains the source of truth.
    }
  }

  let key;
  try {
    key = await loadIndexNowKey(fetchImpl);
  } catch (error) {
    await applyRetryPolicy(state, error);
    throw error;
  }

  const batches = batchUrls(job.urls);
  if (job.batchIndex >= batches.length) {
    return await finishPendingJob(state, job);
  }

  const leaseId = crypto.randomUUID();
  const lease = {
    id: leaseId,
    expiresAt: now + GITHUB_LEASE_MS,
    jobCreatedAt: job.createdAt,
    batchIndex: job.batchIndex,
  };
  await state.put(GITHUB_LEASE_KEY, JSON.stringify(lease));

  return {
    status: "claimed",
    jobId: String(job.createdAt),
    leaseId,
    batchIndex: job.batchIndex,
    batchCount: batches.length,
    host: SHOP_HOST,
    key,
    urlList: batches[job.batchIndex],
  };
}

/** Commit an external IndexNow response without losing the durable pending job. */
export async function acknowledgeIndexNowBatch(env, payload, now = Date.now()) {
  const state = env?.STATE;
  if (!state) throw new Error("Missing Cloudflare KV binding: STATE");

  const leaseRaw = await state.get(GITHUB_LEASE_KEY);
  if (!leaseRaw) return { status: "stale_lease" };

  let lease;
  try {
    lease = JSON.parse(leaseRaw);
  } catch {
    await state.delete(GITHUB_LEASE_KEY);
    return { status: "stale_lease" };
  }

  if (
    lease.id !== payload?.leaseId ||
    String(lease.jobCreatedAt) !== String(payload?.jobId) ||
    lease.batchIndex !== payload?.batchIndex ||
    Number(lease.expiresAt) <= now
  ) {
    return { status: "stale_lease" };
  }

  const pendingRaw = await state.get(PENDING_JOB_KEY);
  if (pendingRaw === null) {
    await state.delete(GITHUB_LEASE_KEY);
    return { status: "stale_job" };
  }
  const job = parsePendingJob(pendingRaw);
  if (String(job.createdAt) !== String(payload.jobId) || job.batchIndex !== payload.batchIndex) {
    await state.delete(GITHUB_LEASE_KEY);
    return { status: "stale_job" };
  }

  const status = Number(payload.status);
  if (status === 200 || status === 202) {
    job.batchIndex += 1;
    job.responseStatuses.push(status);
    job.lastBatchAcceptedAt = now;
    await state.delete(GITHUB_DISPATCH_KEY);
    await state.put(PENDING_JOB_KEY, JSON.stringify(job));
    await state.delete(GITHUB_LEASE_KEY);

    if (job.batchIndex >= Math.ceil(job.urls.length / INDEXNOW_BATCH_SIZE)) {
      return await finishPendingJob(state, job);
    }

    return {
      status: "batch_accepted",
      batchIndex: job.batchIndex,
      batchCount: Math.ceil(job.urls.length / INDEXNOW_BATCH_SIZE),
      acceptedUrlCount: Math.min(job.batchIndex * INDEXNOW_BATCH_SIZE, job.urls.length),
      httpStatus: status,
    };
  }

  const safeStatus = Number.isInteger(status) && status >= 0 && status <= 599 ? status : 0;
  const error = new Error(String(payload.error || "GitHub Actions IndexNow submission failed").slice(0, 500));
  error.status = safeStatus;
  error.retryAfter = typeof payload.retryAfter === "string" ? payload.retryAfter.slice(0, 256) : null;
  error.retryClass = safeStatus === 429
    ? "rate_limit"
    : (safeStatus === 0 || safeStatus === 408 || safeStatus === 425 || safeStatus >= 500)
      ? "transient"
      : "permanent";

  const retry = await applyRetryPolicy(state, error);
  await state.delete(GITHUB_LEASE_KEY);
  await state.delete(GITHUB_DISPATCH_KEY);
  return { status: "retry_scheduled", retry };
}

async function processPendingJob(state, job, fetchImpl) {
  const batches = batchUrls(job.urls);
  if (job.batchIndex >= batches.length) {
    return finishPendingJob(state, job);
  }

  const key = await loadIndexNowKey(fetchImpl);
  const batch = batches[job.batchIndex];
  const responseStatus = await submitBatch(batch, key, fetchImpl);

  job.batchIndex += 1;
  job.responseStatuses.push(responseStatus);
  job.lastBatchAcceptedAt = Date.now();

  // Persist progress after each accepted batch. If a later batch fails,
  // already accepted batches are not submitted again on the next Cron tick.
  await state.put(PENDING_JOB_KEY, JSON.stringify(job));

  if (job.batchIndex >= batches.length) {
    return finishPendingJob(state, job);
  }

  return {
    status: "batch_submitted",
    batchIndex: job.batchIndex,
    batchCount: batches.length,
    acceptedInBatch: batch.length,
    acceptedUrlCount: job.responseStatuses.reduce((sum, code, index) => {
      const start = index * INDEXNOW_BATCH_SIZE;
      return sum + Math.min(INDEXNOW_BATCH_SIZE, Math.max(0, job.urls.length - start));
    }, 0),
    httpStatus: responseStatus,
  };
}

/**
 * One sync pass. The first run establishes a baseline only; IndexNow is for
 * actual changes, not for resubmitting every old URL from the Sitemap.
 */
export async function syncOnce(env, fetchImpl = fetch) {
  const state = env?.STATE;
  if (
    !state ||
    typeof state.get !== "function" ||
    typeof state.put !== "function" ||
    typeof state.delete !== "function"
  ) {
    throw new Error("Missing or incomplete Cloudflare KV binding: STATE");
  }

  const cooldownValue = await state.get(COOLDOWN_KEY);
  const cooldownUntil = Number(cooldownValue);
  if (Number.isFinite(cooldownUntil) && cooldownUntil > Date.now()) {
    return { status: "cooldown", retryAt: cooldownUntil };
  }

  try {
    const pendingRaw = await state.get(PENDING_JOB_KEY);
    if (pendingRaw !== null) {
      const job = parsePendingJob(pendingRaw);
      if (env?.INDEXNOW_SENDER === "github") {
        return {
          status: "pending_external",
          batchIndex: job.batchIndex,
          batchCount: Math.ceil(job.urls.length / INDEXNOW_BATCH_SIZE),
          pendingUrlCount: job.urls.length,
        };
      }
      return await processPendingJob(state, job, fetchImpl);
    }

    const previousEtag = await state.get(SITEMAP_ETAG_KEY);
    if (!previousEtag) {
      const nextPollValue = await state.get(SITEMAP_NEXT_POLL_KEY);
      const nextPollAt = Number(nextPollValue);
      if (Number.isFinite(nextPollAt) && nextPollAt > Date.now()) {
        return { status: "sitemap_poll_deferred", retryAt: nextPollAt };
      }
    }

    // Prefer the origin's ETag. InSales refreshes Last-Modified on otherwise
    // unchanged responses, so If-Modified-Since can cause a full XML download
    // on every Cron tick. If ETag is absent, use a bounded five-minute poll.
    const headers = previousEtag
      ? { "If-None-Match": previousEtag }
      : {};
    let sitemapResponse;
    try {
      sitemapResponse = await fetchImpl(SITEMAP_URL, {
        method: "GET",
        headers,
      });
    } catch (error) {
      throw markError(error, "transient");
    }

    if (sitemapResponse.status === 304) {
      if (!previousEtag) {
        throw markError(new Error("Sitemap returned 304 without a stored ETag checkpoint"), "transient");
      }
      return { status: "not-modified" };
    }

    if (!sitemapResponse.ok) {
      await createHttpError("Sitemap", sitemapResponse);
    }

    const nextEtag = sitemapResponse.headers.get("etag");
    const nextLastModified = sitemapResponse.headers.get("last-modified") || "";
    const nextPollAt = nextEtag ? null : Date.now() + SITEMAP_FALLBACK_POLL_MS;

    const xml = await sitemapResponse.text();
    let parsedSitemap;
    try {
      parsedSitemap = parseSitemap(xml);
    } catch (error) {
      throw markError(error, "transient");
    }

    if (parsedSitemap.rejectedUrls > 0) {
      throw markError(
        new Error("Sitemap contained " + parsedSitemap.rejectedUrls + " rejected URL entries; refusing to infer deletions from an incomplete snapshot"),
        "transient",
      );
    }

    const snapshot = parsedSitemap.snapshot;
    const previousRaw = await state.get(SNAPSHOT_KEY);

    if (previousRaw === null) {
      await commitSnapshot(state, snapshot, nextLastModified, nextEtag, nextPollAt);
      await state.put(KEY_STATUS_KEY, "not_tested");
      // A baseline does not contact IndexNow, so it must not erase the
      // recent rate-limit history. Keep it until a real submission succeeds
      // or the 24-hour retry counter window expires.
      return {
        status: "baseline_initialized",
        initialSync: true,
        totalUrls: Object.keys(snapshot).length,
        submittedCount: 0,
        rejectedCount: parsedSitemap.rejectedUrls,
        missingLastmodCount: parsedSitemap.missingLastmod,
      };
    }

    let previousSnapshot;
    try {
      previousSnapshot = JSON.parse(previousRaw);
    } catch {
      throw markError(new Error("Stored Sitemap snapshot is invalid JSON; checkpoint was not advanced"), "permanent");
    }
    if (!previousSnapshot || typeof previousSnapshot !== "object" || Array.isArray(previousSnapshot)) {
      throw markError(new Error("Stored Sitemap snapshot has an invalid shape; checkpoint was not advanced"), "permanent");
    }

    const changes = diffSnapshots(previousSnapshot, snapshot);
    const urlsToSubmit = changes.changed.concat(changes.removed);

    if (urlsToSubmit.length === 0) {
      await commitSnapshot(state, snapshot, nextLastModified, nextEtag, nextPollAt);
      return {
        status: "sitemap_updated_no_url_changes",
        initialSync: false,
        totalUrls: Object.keys(snapshot).length,
        submittedCount: 0,
        rejectedCount: parsedSitemap.rejectedUrls,
        missingLastmodCount: parsedSitemap.missingLastmod,
      };
    }

    const job = {
      version: 1,
      createdAt: Date.now(),
      targetLastModified: nextLastModified,
      targetEtag: nextEtag || "",
      targetNextPollAt: nextPollAt || 0,
      targetSnapshot: snapshot,
      urls: [...new Set(urlsToSubmit)].sort(),
      batchIndex: 0,
      responseStatuses: [],
      changedCount: changes.changed.length,
      removedCount: changes.removed.length,
      rejectedCount: parsedSitemap.rejectedUrls,
      missingLastmodCount: parsedSitemap.missingLastmod,
    };

    await state.put(PENDING_JOB_KEY, JSON.stringify(job));
    if (env?.INDEXNOW_SENDER === "github") {
      return {
        status: "queued",
        pendingUrlCount: job.urls.length,
        changedCount: job.changedCount,
        removedCount: job.removedCount,
      };
    }
    return await processPendingJob(state, job, fetchImpl);
  } catch (error) {
    const retry = await applyRetryPolicy(state, error);
    console.error(JSON.stringify({
      event: "indexnow_retry_scheduled",
      retryKind: retry.kind,
      retryAttempt: retry.attempt,
      retryAt: new Date(retry.retryAt).toISOString(),
      retryDelayMs: retry.delayMs,
      httpStatus: Number(error.status) || null,
      message: String(error.message || error).slice(0, 500),
    }));
    throw error;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (
      request.method === "POST" &&
      (url.pathname === "/github/claim" || url.pathname === "/github/ack")
    ) {
      const state = env?.STATE;
      if (!state) return Response.json({ error: "Service unavailable" }, { status: 503 });
      try {
        await authorizeGitHubRequest(request, state, fetch);
      } catch (error) {
        console.error(JSON.stringify({
          event: "github_oidc_auth_failed",
          message: String(error.message || error).slice(0, 300),
        }));
        return Response.json({ error: "Unauthorized GitHub Actions identity" }, {
          status: 401,
          headers: { "Cache-Control": "no-store" },
        });
      }

      if (url.pathname === "/github/claim") {
        try {
          const result = await claimIndexNowBatch(env);
          if (result.status === "claimed") {
            console.log(JSON.stringify({
              event: "github_sender_batch_claimed",
              batchIndex: result.batchIndex,
              batchCount: result.batchCount,
              urlCount: result.urlList.length,
            }));
          }
          return Response.json(result, {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          console.error(JSON.stringify({
            event: "github_sender_claim_failed",
            message: String(error.message || error).slice(0, 500),
          }));
          return Response.json({ error: "Unable to claim IndexNow batch" }, { status: 503 });
        }
      }

      let payload;
      try {
        const contentLength = Number(request.headers.get("content-length") || 0);
        if (contentLength > 8192) {
          return Response.json({ error: "Payload too large" }, { status: 413 });
        }
        payload = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
      }
      if (
        !payload ||
        typeof payload.leaseId !== "string" ||
        typeof payload.jobId !== "string" ||
        !Number.isInteger(payload.batchIndex) ||
        !Number.isInteger(payload.status)
      ) {
        return Response.json({ error: "Invalid acknowledgement payload" }, { status: 400 });
      }

      try {
        const result = await acknowledgeIndexNowBatch(env, payload);
        console.log(JSON.stringify({
          event: "github_sender_batch_acknowledged",
          batchIndex: payload.batchIndex,
          httpStatus: payload.status,
          state: result.status,
        }));
        return Response.json(result, {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (error) {
        console.error(JSON.stringify({
          event: "github_sender_ack_failed",
          message: String(error.message || error).slice(0, 500),
        }));
        return Response.json({ error: "Unable to acknowledge IndexNow batch" }, { status: 503 });
      }
    }

    if (request.method === "GET" && url.pathname === "/healthz") {
      return Response.json(
        { ok: true, service: "insales-indexnow", cron: "* * * * *", sender: env?.INDEXNOW_SENDER === "github" ? "github-actions" : "cloudflare", trigger: env?.GITHUB_DISPATCH_TOKEN ? "cloudflare-workflow-dispatch" : "scheduled-fallback" },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  },

  async scheduled(_controller, env) {
    const result = await syncOnce(env);
    if (
      env?.INDEXNOW_SENDER === "github" &&
      (result.status === "queued" || result.status === "pending_external")
    ) {
      const dispatch = await dispatchGitHubWorkflow(env);
      if (!["dispatch_deferred", "leased", "cooldown", "dispatch_unconfigured", "idle"].includes(dispatch.status)) {
        console.log(JSON.stringify({ event: "github_workflow_dispatch_state", ...dispatch }));
      }
    }
    if (result.status === "baseline_initialized") {
      console.log(JSON.stringify({
        event: "indexnow_baseline_initialized",
        ...result,
      }));
    } else if (result.status === "batch_submitted" || result.status === "submitted") {
      console.log(JSON.stringify({
        event: "indexnow_submission",
        ...result,
      }));
    } else if (result.status === "queued" || result.status === "pending_external") {
      console.log(JSON.stringify({
        event: "indexnow_external_queue",
        ...result,
      }));
    } else if (result.status === "sitemap_updated_no_url_changes") {
      console.log(JSON.stringify({
        event: "indexnow_sitemap_checkpoint",
        ...result,
      }));
    }
  },
};
