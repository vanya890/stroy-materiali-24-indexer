import test from "node:test";
import assert from "node:assert/strict";
import {
  SHOP_HOST,
  LAST_MODIFIED_KEY,
  SITEMAP_ETAG_KEY,
  SITEMAP_NEXT_POLL_KEY,
  SITEMAP_FALLBACK_POLL_MS,
  SNAPSHOT_KEY,
  COOLDOWN_KEY,
  RETRY_STATE_KEY,
  PENDING_JOB_KEY,
  KEY_STATUS_KEY,
  LAST_SUBMISSION_KEY,
  INDEXNOW_ENDPOINT,
  INDEXNOW_KEY_FILE_URL,
  BASE_RATE_LIMIT_WAIT_MS,
  BASE_TRANSIENT_WAIT_MS,
  parseSitemap,
  diffSnapshots,
  batchUrls,
  parseRetryAfter,
  calculateRetryDelay,
  syncOnce,
} from "../src/index.js";

const KEY = "e66cfcbea19449f090b570e2a79c077c";
const LAST_MODIFIED_A = "Mon, 30 Nov 2026 12:00:00 GMT";
const LAST_MODIFIED_B = "Mon, 30 Nov 2026 12:34:17 GMT";

const sitemap = (rows) =>
  "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" +
  "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">" +
  rows.map(({ loc, lastmod }) =>
    "<url><loc>" + loc + "</loc>" +
    (lastmod ? "<lastmod>" + lastmod + "</lastmod>" : "") +
    "</url>"
  ).join("") +
  "</urlset>";

function createKV(initial = {}) {
  const values = new Map(Object.entries(initial));
  const reads = [];
  const writes = [];
  const deletes = [];
  return {
    values,
    reads,
    writes,
    deletes,
    async get(key) {
      reads.push(key);
      return values.has(key) ? values.get(key) : null;
    },
    async put(key, value) {
      writes.push(key);
      values.set(key, value);
    },
    async delete(key) {
      deletes.push(key);
      values.delete(key);
    },
  };
}

function sitemapResponse(xml, lastModified = LAST_MODIFIED_B) {
  return new Response(xml, {
    status: 200,
    headers: { "last-modified": lastModified },
  });
}

function acceptedResponse(status = 200) {
  return new Response(null, { status });
}

function updateState() {
  return createKV({
    [LAST_MODIFIED_KEY]: LAST_MODIFIED_A,
    [SNAPSHOT_KEY]: JSON.stringify({
      "https://stroy-materiali-24.ru/product/a": "2026-11-01",
      "https://stroy-materiali-24.ru/product/b": "2026-11-02",
    }),
  });
}

function makeUpdateFetch(xml, indexNowHandler = () => acceptedResponse(200)) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "https://" + SHOP_HOST + "/sitemap.xml") {
      return sitemapResponse(xml);
    }
    if (url === INDEXNOW_KEY_FILE_URL) {
      return new Response(KEY, { status: 200 });
    }
    if (url === INDEXNOW_ENDPOINT) {
      return indexNowHandler(url, options, calls.length);
    }
    throw new Error("Unexpected request: " + url);
  };
  return { fetchImpl, calls };
}

test("parseSitemap accepts only absolute HTTPS URLs on the exact configured hostname", () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/penoplast", lastmod: "2026-11-30" },
    { loc: "https://example.com/not-ours", lastmod: "2026-11-30" },
    { loc: "http://stroy-materiali-24.ru/insecure", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru.evil.test/fake", lastmod: "2026-11-30" },
    { loc: "https://user@stroy-materiali-24.ru/private", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru:8443/nonstandard-port", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/bad%XX-escape", lastmod: "2026-11-30" },
  ]);
  const result = parseSitemap(xml);

  assert.deepEqual(Object.keys(result.snapshot), [
    "https://stroy-materiali-24.ru/product/penoplast",
  ]);
  assert.equal(result.rejectedUrls, 6);
});

test("parseSitemap percent-encodes raw Cyrillic paths and decodes XML entities", () => {
  const rawUrl = "https://stroy-materiali-24.ru/blogs/blog/пенопласт";
  const xml = sitemap([
    { loc: rawUrl, lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/page?a=1&amp;b=2", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/page/&#x41;&#66;", lastmod: "2026-11-30" },
  ]);
  const result = parseSitemap(xml);

  assert.deepEqual(Object.keys(result.snapshot), [
    new URL(rawUrl).href,
    "https://stroy-materiali-24.ru/page?a=1&b=2",
    "https://stroy-materiali-24.ru/page/AB",
  ]);
});

test("parseSitemap counts missing lastmod and rejects malformed or empty XML", () => {
  const result = parseSitemap(sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "" },
  ]));
  assert.equal(result.missingLastmod, 1);
  assert.throws(() => parseSitemap("<html>not a sitemap</html>"), /urlset/i);
  assert.throws(() => parseSitemap("<urlset></urlset>"), /no valid URLs/i);
});

test("diffSnapshots detects new and lastmod-changed URLs", () => {
  const previous = {
    "https://stroy-materiali-24.ru/product/a": "2026-11-01",
    "https://stroy-materiali-24.ru/product/b": "2026-11-02",
  };
  const current = {
    "https://stroy-materiali-24.ru/product/a": "2026-11-30",
    "https://stroy-materiali-24.ru/product/b": "2026-11-02",
    "https://stroy-materiali-24.ru/product/c": "2026-11-30",
  };

  assert.deepEqual(diffSnapshots(previous, current), {
    changed: [
      "https://stroy-materiali-24.ru/product/a",
      "https://stroy-materiali-24.ru/product/c",
    ],
    removed: [],
  });
});

test("diffSnapshots reports removed URLs for IndexNow deletion notifications", () => {
  const previous = {
    "https://stroy-materiali-24.ru/product/a": "2026-11-01",
    "https://stroy-materiali-24.ru/product/b": "2026-11-02",
  };
  const current = {
    "https://stroy-materiali-24.ru/product/a": "2026-11-01",
  };

  assert.deepEqual(diffSnapshots(previous, current), {
    changed: [],
    removed: ["https://stroy-materiali-24.ru/product/b"],
  });
});

test("batchUrls never exceeds IndexNow's 10,000 URL maximum", () => {
  const urls = Array.from({ length: 20_001 }, (_, index) =>
    "https://" + SHOP_HOST + "/product/" + index);
  const batches = batchUrls(urls);

  assert.deepEqual(batches.map(batch => batch.length), [10_000, 10_000, 1]);
  assert.equal(batches.flat().length, urls.length);
  assert.throws(() => batchUrls(urls, 0), /between 1 and 10,000/i);
  assert.throws(() => batchUrls(urls, 10_001), /between 1 and 10,000/i);
});

test("parseRetryAfter supports delta-seconds and HTTP dates", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  assert.equal(parseRetryAfter("120", now), 120_000);
  assert.equal(parseRetryAfter("Mon, 30 Nov 2026 12:05:00 GMT", now), 300_000);
  assert.equal(parseRetryAfter("invalid", now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test("429 backoff grows exponentially and never ignores Retry-After or the FAQ minimum", () => {
  const now = Date.now();
  assert.equal(calculateRetryDelay("rate_limit", 1, null, now), BASE_RATE_LIMIT_WAIT_MS);
  assert.equal(calculateRetryDelay("rate_limit", 2, null, now), 30 * 60 * 1000);
  assert.equal(calculateRetryDelay("rate_limit", 3, "3600", now), 60 * 60 * 1000);
  assert.equal(calculateRetryDelay("rate_limit", 1, "60", now), BASE_RATE_LIMIT_WAIT_MS);
});

test("transient and permanent errors have separate increasing cooldown schedules", () => {
  const now = Date.now();
  assert.equal(calculateRetryDelay("transient", 1, null, now), BASE_TRANSIENT_WAIT_MS);
  assert.equal(calculateRetryDelay("transient", 2, null, now), 4 * 60 * 1000);
  assert.equal(calculateRetryDelay("permanent", 1, null, now), 6 * 60 * 60 * 1000);
});

test("a 304 response uses the stored ETag without reading the full URL snapshot or writing KV", async () => {
  const state = createKV({ [SITEMAP_ETAG_KEY]: "stable-etag" });
  let calls = 0;
  const fetchImpl = async (_url, options) => {
    calls += 1;
    assert.equal(options.headers["If-None-Match"], "stable-etag");
    assert.equal(options.headers["If-Modified-Since"], undefined);
    return new Response(null, { status: 304 });
  };

  const result = await syncOnce({ STATE: state }, fetchImpl);

  assert.equal(result.status, "not-modified");
  assert.equal(state.writes.length, 0);
  assert.equal(calls, 1);
  assert.equal(state.reads.includes(SNAPSHOT_KEY), false);
});

test("the first run saves a Sitemap baseline without submitting all old URLs", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = createKV();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") {
      return sitemapResponse(xml);
    }
    throw new Error("Initial baseline must not call IndexNow or load the key file");
  };

  const result = await syncOnce({ STATE: state }, fetchImpl);

  assert.equal(result.status, "baseline_initialized");
  assert.equal(result.initialSync, true);
  assert.equal(result.totalUrls, 2);
  assert.equal(result.submittedCount, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(state.values.get(SNAPSHOT_KEY))), [
    "https://stroy-materiali-24.ru/product/a",
    "https://stroy-materiali-24.ru/product/b",
  ]);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
  assert.equal(state.values.get(KEY_STATUS_KEY), "not_tested");
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
});

test("changed and removed URLs are submitted in one POST and HTTP 200 marks the key verified", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/c", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl, calls } = makeUpdateFetch(xml);

  const result = await syncOnce({ STATE: state }, fetchImpl);

  assert.equal(result.status, "submitted");
  assert.equal(result.initialSync, false);
  assert.equal(result.acceptedUrlCount, 3);
  assert.equal(result.batchCount, 1);
  assert.deepEqual(result.httpStatuses, [200]);
  assert.equal(result.keyStatus, "verified");
  const post = calls.find(call => call.url === INDEXNOW_ENDPOINT);
  assert.ok(post);
  assert.equal(post.options.method, "POST");
  assert.equal(post.options.headers["Content-Type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(post.options.body).urlList, [
    "https://stroy-materiali-24.ru/product/a",
    "https://stroy-materiali-24.ru/product/b",
    "https://stroy-materiali-24.ru/product/c",
  ]);
  assert.equal(state.values.get(KEY_STATUS_KEY), "verified");
  assert.deepEqual(JSON.parse(state.values.get(LAST_SUBMISSION_KEY)).httpStatuses, [200]);
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
});

test("HTTP 202 is accepted, advances the checkpoint and records pending key verification", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml, () => acceptedResponse(202));

  const result = await syncOnce({ STATE: state }, fetchImpl);

  assert.equal(result.status, "submitted");
  assert.deepEqual(result.httpStatuses, [202]);
  assert.equal(result.keyStatus, "pending");
  assert.equal(state.values.get(KEY_STATUS_KEY), "pending");
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
});

test("a 429 response preserves pending URLs and schedules the documented conservative backoff", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml, () =>
    new Response("rate limited", { status: 429 }),
  );

  const startedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /IndexNow request failed: 429/);

  const retryState = JSON.parse(state.values.get(RETRY_STATE_KEY));
  const cooldownUntil = Number(state.values.get(COOLDOWN_KEY));
  assert.equal(retryState.rate_limitAttempts, 1);
  assert.ok(cooldownUntil >= startedAt + BASE_RATE_LIMIT_WAIT_MS);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_A);
  assert.equal(state.values.has(SNAPSHOT_KEY), true);
  assert.equal(state.values.has(PENDING_JOB_KEY), true);
  assert.equal(state.values.has(LAST_SUBMISSION_KEY), false);
});

test("a second 429 doubles the pause instead of retrying at the same interval", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  state.values.set(RETRY_STATE_KEY, JSON.stringify({
    version: 1,
    rate_limitAttempts: 1,
    rate_limitLastAt: Date.now(),
  }));
  const { fetchImpl } = makeUpdateFetch(xml, () =>
    new Response("rate limited", { status: 429 }),
  );

  const startedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /IndexNow request failed: 429/);

  const retryState = JSON.parse(state.values.get(RETRY_STATE_KEY));
  assert.equal(retryState.rate_limitAttempts, 2);
  assert.ok(Number(state.values.get(COOLDOWN_KEY)) >= startedAt + 30 * 60 * 1000);
});

test("IndexNow Retry-After longer than the local backoff is always respected", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml, () =>
    new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } }),
  );

  const startedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /Retry-After: 3600/);
  assert.ok(Number(state.values.get(COOLDOWN_KEY)) >= startedAt + 60 * 60 * 1000);
});

test("a 503 response uses transient backoff and the cooldown blocks all network calls", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml, () =>
    new Response("temporarily unavailable", { status: 503 }),
  );

  const startedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /IndexNow request failed: 503/);
  const retryState = JSON.parse(state.values.get(RETRY_STATE_KEY));
  assert.equal(retryState.transientAttempts, 1);
  assert.ok(Number(state.values.get(COOLDOWN_KEY)) >= startedAt + BASE_TRANSIENT_WAIT_MS);

  let networkCalls = 0;
  const cooldownResult = await syncOnce({ STATE: state }, async () => {
    networkCalls += 1;
    throw new Error("must not be called");
  });
  assert.equal(cooldownResult.status, "cooldown");
  assert.equal(networkCalls, 0);
});

test("a 403 key error receives a long configuration-error pause", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml, () =>
    new Response("invalid key", { status: 403 }),
  );

  const startedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /IndexNow request failed: 403/);
  const retryState = JSON.parse(state.values.get(RETRY_STATE_KEY));
  assert.equal(retryState.permanentAttempts, 1);
  assert.ok(Number(state.values.get(COOLDOWN_KEY)) >= startedAt + 6 * 60 * 60 * 1000);
});

test("multi-batch jobs resume after a failed second batch without resending the accepted first batch", async () => {
  const rows = Array.from({ length: 10_001 }, (_, index) => ({
    loc: "https://stroy-materiali-24.ru/product/" + index,
    lastmod: "2026-11-30",
  }));
  const xml = sitemap(rows);
  const state = updateState();
  const calls = [];
  let indexNowRequestCount = 0;
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") return sitemapResponse(xml);
    if (url === INDEXNOW_KEY_FILE_URL) return new Response(KEY, { status: 200 });
    if (url === INDEXNOW_ENDPOINT) {
      indexNowRequestCount += 1;
      if (indexNowRequestCount === 1) return acceptedResponse(200);
      return new Response("rate limited", { status: 429 });
    }
    throw new Error("Unexpected request: " + url);
  };

  const firstBatch = await syncOnce({ STATE: state }, fetchImpl);
  assert.equal(firstBatch.status, "batch_submitted");
  assert.equal(firstBatch.acceptedInBatch, 10_000);
  assert.equal(state.values.has(PENDING_JOB_KEY), true);

  const secondBatchStartedAt = Date.now();
  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /IndexNow request failed: 429/);
  assert.equal(indexNowRequestCount, 2);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_A);
  assert.equal(JSON.parse(state.values.get(PENDING_JOB_KEY)).batchIndex, 1);

  state.values.set(COOLDOWN_KEY, String(secondBatchStartedAt - 1));
  const retryResult = await syncOnce({ STATE: state }, async (url, options = {}) => {
    calls.push({ url, options });
    if (url === INDEXNOW_KEY_FILE_URL) return new Response(KEY, { status: 200 });
    if (url === INDEXNOW_ENDPOINT) {
      indexNowRequestCount += 1;
      return acceptedResponse(200);
    }
    throw new Error("Sitemap must not be refetched while a pending job exists");
  });

  assert.equal(retryResult.status, "submitted");
  assert.equal(indexNowRequestCount, 3);
  assert.deepEqual(retryResult.httpStatuses, [200, 200]);
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
});

test("an invalid key file pauses as a permanent configuration error before posting", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://stroy-materiali-24.ru/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  let postCalls = 0;
  const fetchImpl = async (url) => {
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") return sitemapResponse(xml);
    if (url === INDEXNOW_KEY_FILE_URL) return new Response("wrong-key", { status: 200 });
    if (url === INDEXNOW_ENDPOINT) postCalls += 1;
    return acceptedResponse(200);
  };

  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /does not match its filename/);
  assert.equal(postCalls, 0);
  assert.equal(JSON.parse(state.values.get(RETRY_STATE_KEY)).permanentAttempts, 1);
  assert.equal(state.values.has(PENDING_JOB_KEY), true);
});

test("a Sitemap with rejected entries is not used to infer page deletions", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-30" },
    { loc: "https://other-host.test/product/b", lastmod: "2026-11-30" },
  ]);
  const state = updateState();
  const { fetchImpl } = makeUpdateFetch(xml);

  await assert.rejects(() => syncOnce({ STATE: state }, fetchImpl), /refusing to infer deletions/);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_A);
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
  assert.equal(JSON.parse(state.values.get(RETRY_STATE_KEY)).transientAttempts, 1);
});

test("a changed Sitemap with no URL diffs advances the validator without an IndexNow request", async () => {
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/product/a", lastmod: "2026-11-01" },
  ]);
  const state = updateState();
  state.values.set(SNAPSHOT_KEY, JSON.stringify({
    "https://stroy-materiali-24.ru/product/a": "2026-11-01",
  }));
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") return sitemapResponse(xml);
    throw new Error("No IndexNow request is needed");
  };

  const result = await syncOnce({ STATE: state }, fetchImpl);
  assert.equal(result.status, "sitemap_updated_no_url_changes");
  assert.equal(calls.length, 1);
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
});

test("a 304 response without any stored checkpoint is treated as a transient inconsistency", async () => {
  const state = createKV();
  await assert.rejects(
    () => syncOnce({ STATE: state }, async () => new Response(null, { status: 304 })),
    /304 without a stored ETag checkpoint/,
  );
  assert.equal(JSON.parse(state.values.get(RETRY_STATE_KEY)).transientAttempts, 1);
});


test("initial baseline preserves expired rate-limit history until a real submission succeeds", async () => {
  const priorRetryState = JSON.stringify({
    version: 1,
    rate_limitAttempts: 2,
    rate_limitLastAt: Date.now() - 5 * 60 * 1000,
  });
  const expiredCooldown = String(Date.now() - 1);
  const state = createKV({
    [RETRY_STATE_KEY]: priorRetryState,
    [COOLDOWN_KEY]: expiredCooldown,
  });
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/blogs/blog/new-article", lastmod: "2026-11-30" },
  ]);
  const fetchImpl = async (url) => {
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") return sitemapResponse(xml);
    throw new Error("Baseline initialization must not contact IndexNow");
  };

  const result = await syncOnce({ STATE: state }, fetchImpl);

  assert.equal(result.status, "baseline_initialized");
  assert.equal(state.values.get(RETRY_STATE_KEY), priorRetryState);
  assert.equal(state.values.get(COOLDOWN_KEY), expiredCooldown);
  assert.equal(state.values.get(KEY_STATUS_KEY), "not_tested");
});


test("ETag is stored and reused verbatim as the conditional Sitemap validator", async () => {
  const state = createKV();
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/blogs/blog/article", lastmod: "2026-11-30" },
  ]);
  let firstCall = true;
  const fetchImpl = async (_url, options = {}) => {
    if (firstCall) {
      firstCall = false;
      assert.deepEqual(options.headers, {});
      return new Response(xml, {
        status: 200,
        headers: { etag: "unquoted-origin-etag", "last-modified": LAST_MODIFIED_B },
      });
    }
    assert.equal(options.headers["If-None-Match"], "unquoted-origin-etag");
    assert.equal(options.headers["If-Modified-Since"], undefined);
    return new Response(null, { status: 304 });
  };

  const baseline = await syncOnce({ STATE: state }, fetchImpl);
  assert.equal(baseline.status, "baseline_initialized");
  assert.equal(state.values.get(SITEMAP_ETAG_KEY), "unquoted-origin-etag");
  assert.equal(state.values.has(SITEMAP_NEXT_POLL_KEY), false);

  const unchanged = await syncOnce({ STATE: state }, fetchImpl);
  assert.equal(unchanged.status, "not-modified");
});

test("Sitemap polling backs off for five minutes when InSales omits ETag", async () => {
  const state = createKV();
  const xml = sitemap([
    { loc: "https://stroy-materiali-24.ru/blogs/blog/article", lastmod: "2026-11-30" },
  ]);
  const startedAt = Date.now();
  let networkCalls = 0;
  const fetchImpl = async () => {
    networkCalls += 1;
    return sitemapResponse(xml);
  };

  const baseline = await syncOnce({ STATE: state }, fetchImpl);
  assert.equal(baseline.status, "baseline_initialized");
  assert.equal(state.values.has(SITEMAP_ETAG_KEY), false);
  assert.ok(Number(state.values.get(SITEMAP_NEXT_POLL_KEY)) >= startedAt + SITEMAP_FALLBACK_POLL_MS);

  const deferred = await syncOnce({ STATE: state }, async () => {
    networkCalls += 1;
    throw new Error("Sitemap must not be fetched during the fallback interval");
  });
  assert.equal(deferred.status, "sitemap_poll_deferred");
  assert.equal(networkCalls, 1);
});


test("legacy pending jobs resume and commit safely using the five-minute ETag fallback", async () => {
  const legacyJob = {
    version: 1,
    createdAt: Date.now() - 60_000,
    targetLastModified: LAST_MODIFIED_B,
    targetSnapshot: {
      "https://stroy-materiali-24.ru/blogs/blog/article": "2026-11-30",
    },
    urls: ["https://stroy-materiali-24.ru/blogs/blog/article"],
    batchIndex: 0,
    responseStatuses: [],
    changedCount: 1,
    removedCount: 0,
  };
  const state = createKV({
    [PENDING_JOB_KEY]: JSON.stringify(legacyJob),
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({url, options});
    if (url === INDEXNOW_KEY_FILE_URL) return new Response(KEY, {status:200});
    if (url === INDEXNOW_ENDPOINT) return acceptedResponse(200);
    throw new Error("Legacy pending job must resume without fetching Sitemap");
  };

  const result = await syncOnce({STATE:state}, fetchImpl);

  assert.equal(result.status, "submitted");
  assert.deepEqual(result.httpStatuses, [200]);
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
  assert.equal(state.values.has(SITEMAP_ETAG_KEY), false);
  assert.ok(Number(state.values.get(SITEMAP_NEXT_POLL_KEY)) > Date.now());
  assert.equal(state.values.get(LAST_MODIFIED_KEY), LAST_MODIFIED_B);
  assert.equal(calls.some(call => call.url === "https://"+SHOP_HOST+"/sitemap.xml"), false);
});
