import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  SHOP_HOST,
  PENDING_JOB_KEY,
  COOLDOWN_KEY,
  RETRY_STATE_KEY,
  SNAPSHOT_KEY,
  KEY_STATUS_KEY,
  LAST_SUBMISSION_KEY,
  GITHUB_LEASE_KEY,
  GITHUB_DISPATCH_KEY,
  GITHUB_DISPATCH_URL,
  GITHUB_DISPATCH_RETRY_MS,
  GITHUB_JWKS_KEY,
  verifyGitHubOIDCToken,
  claimIndexNowBatch,
  acknowledgeIndexNowBatch,
  dispatchGitHubWorkflow,
  syncOnce,
} from "../src/index.js";
import worker from "../src/index.js";

const NOW = Date.parse("2026-11-30T16:00:00Z");
const KEY = "e66cfcbea19449f090b570e2a79c077c";
const REPO = "vanya890/stroy-materiali-24-indexer";
const WORKFLOW = REPO + "/.github/workflows/indexnow-sender.yml@refs/heads/main";

function createKV(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async get(key) { return values.has(key) ? values.get(key) : null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
}

function pendingJob(urls = ["https://stroy-materiali-24.ru/blogs/blog/new"]) {
  return {
    version: 1,
    createdAt: NOW - 1000,
    targetLastModified: "Mon, 30 Nov 2026 15:00:00 GMT",
    targetEtag: '"etag-next"',
    targetNextPollAt: 0,
    targetSnapshot: { "https://stroy-materiali-24.ru/": "2026-11-30" },
    urls,
    batchIndex: 0,
    responseStatuses: [],
    changedCount: urls.length,
    removedCount: 0,
  };
}

function makeToken(claimOverrides = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://token.actions.githubusercontent.com",
    aud: "insales-indexnow-sender",
    sub: "repo:vanya890@19227465/stroy-materiali-24-indexer@1478002106:ref:refs/heads/main",
    repository: REPO,
    repository_id: "1478002106",
    repository_owner_id: "19227465",
    ref: "refs/heads/main",
    workflow_ref: WORKFLOW,
    iat: Math.floor(NOW / 1000) - 30,
    nbf: Math.floor(NOW / 1000) - 30,
    exp: Math.floor(NOW / 1000) + 300,
    ...claimOverrides,
  })).toString("base64url");
  const input = header + "." + payload;
  const signature = sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return { token: input + "." + signature, jwks: { keys: [jwk] } };
}

function mockFetch(url) {
  if (url === "https://stroy-materiali-24.ru/e66cfcbea19449f090b570e2a79c077c.txt") {
    return Promise.resolve(new Response(KEY, { status: 200 }));
  }
  throw new Error("Unexpected fetch: " + url);
}

test("GitHub OIDC token is accepted only for the expected repository, workflow, ref and audience", async () => {
  const valid = makeToken();
  const claims = await verifyGitHubOIDCToken(valid.token, valid.jwks, NOW);
  assert.equal(claims.repository, REPO);
  for (const overrides of [
    { repository: "attacker/other" },
    { repository_id: "999999" },
    { repository_owner_id: "999999" },
    { workflow_ref: "attacker/other.yml@refs/heads/main" },
    { ref: "refs/heads/feature" },
    { aud: "wrong-audience" },
    { exp: Math.floor(NOW / 1000) - 1 },
  ]) {
    const invalid = makeToken(overrides);
    await assert.rejects(
      verifyGitHubOIDCToken(invalid.token, invalid.jwks, NOW),
      /GitHub OIDC token/i,
    );
  }
});

test("claim returns one pending batch and creates a short lease without sending to IndexNow", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const env = { STATE: state };
  const result = await claimIndexNowBatch(env, mockFetch, NOW);
  assert.equal(result.status, "claimed");
  assert.equal(result.host, SHOP_HOST);
  assert.equal(result.key, KEY);
  assert.deepEqual(result.urlList, job.urls);
  assert.equal(result.batchIndex, 0);
  assert.ok(result.leaseId);
  assert.ok(JSON.parse(state.values.get(GITHUB_LEASE_KEY)).expiresAt > NOW);
});

test("claim respects the existing 429 cooldown and does not lease the pending job", async () => {
  const state = createKV({
    [PENDING_JOB_KEY]: JSON.stringify(pendingJob()),
    [COOLDOWN_KEY]: String(NOW + 60_000),
  });
  const result = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  assert.equal(result.status, "cooldown");
  assert.equal(result.retryAt, NOW + 60_000);
  assert.equal(state.values.has(GITHUB_LEASE_KEY), false);
});

test("a second claim is blocked while the first GitHub Actions lease is active", async () => {
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(pendingJob()) });
  const first = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  const second = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW + 1000);
  assert.equal(second.status, "busy");
  assert.equal(second.retryAt, JSON.parse(state.values.get(GITHUB_LEASE_KEY)).expiresAt);
  assert.equal(first.leaseId, JSON.parse(state.values.get(GITHUB_LEASE_KEY)).id);
});

test("HTTP 200 acknowledgement advances the queue and finalizes the snapshot", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const claim = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  const result = await acknowledgeIndexNowBatch({ STATE: state }, {
    jobId: String(job.createdAt),
    batchIndex: 0,
    leaseId: claim.leaseId,
    status: 200,
  }, NOW + 1000);
  assert.equal(result.status, "submitted");
  assert.equal(result.keyStatus, "verified");
  assert.equal(state.values.has(PENDING_JOB_KEY), false);
  assert.equal(state.values.has(GITHUB_LEASE_KEY), false);
  assert.equal(state.values.get(KEY_STATUS_KEY), "verified");
  assert.ok(state.values.has(LAST_SUBMISSION_KEY));
  assert.deepEqual(JSON.parse(state.values.get(SNAPSHOT_KEY)), job.targetSnapshot);
  assert.equal(state.values.has(COOLDOWN_KEY), false);
  assert.equal(state.values.has(RETRY_STATE_KEY), false);
});

test("HTTP 202 acknowledgement is accepted but keeps key ownership pending", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const claim = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  const result = await acknowledgeIndexNowBatch({ STATE: state }, {
    jobId: String(job.createdAt),
    batchIndex: 0,
    leaseId: claim.leaseId,
    status: 202,
  }, NOW + 1000);
  assert.equal(result.status, "submitted");
  assert.equal(result.keyStatus, "pending");
});

test("429 acknowledgement retains the queue, records Retry-After and releases the lease", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const claim = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  const result = await acknowledgeIndexNowBatch({ STATE: state }, {
    jobId: String(job.createdAt),
    batchIndex: 0,
    leaseId: claim.leaseId,
    status: 429,
    retryAfter: "3600",
  }, NOW + 1000);
  assert.equal(result.status, "retry_scheduled");
  assert.equal(result.retry.kind, "rate_limit");
  assert.equal(result.retry.delayMs, 60 * 60 * 1000);
  assert.equal(JSON.parse(state.values.get(PENDING_JOB_KEY)).batchIndex, 0);
  assert.equal(state.values.has(GITHUB_LEASE_KEY), false);
});

test("expired leases can be reclaimed without advancing the batch", async () => {
  const job = pendingJob();
  const state = createKV({
    [PENDING_JOB_KEY]: JSON.stringify(job),
    [GITHUB_LEASE_KEY]: JSON.stringify({ id: "expired", expiresAt: NOW - 1, jobCreatedAt: job.createdAt, batchIndex: 0 }),
  });
  const claim = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  assert.equal(claim.status, "claimed");
  assert.notEqual(claim.leaseId, "expired");
});

test("GitHub sender mode queues Sitemap changes but never posts to IndexNow from Cloudflare", async () => {
  const state = createKV({
    [SNAPSHOT_KEY]: JSON.stringify({ "https://stroy-materiali-24.ru/product/old": "2026-11-01" }),
  });
  const xml = "<urlset><url><loc>https://stroy-materiali-24.ru/product/new</loc><lastmod>2026-11-30</lastmod></url></urlset>";
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === "https://stroy-materiali-24.ru/sitemap.xml") {
      return new Response(xml, { status: 200, headers: { etag: '"etag"' } });
    }
    throw new Error("Cloudflare sender must not call IndexNow or key endpoint");
  };
  const result = await syncOnce({ STATE: state, INDEXNOW_SENDER: "github" }, fetchImpl);
  assert.equal(result.status, "queued");
  assert.equal(calls.length, 1);
  assert.equal(calls[0], "https://stroy-materiali-24.ru/sitemap.xml");
  assert.deepEqual(JSON.parse(state.values.get(PENDING_JOB_KEY)).urls, [
    "https://stroy-materiali-24.ru/product/new",
    "https://stroy-materiali-24.ru/product/old",
  ]);
});

test("public sender endpoints reject requests without a GitHub OIDC bearer token", async () => {
  const state = createKV();
  const response = await worker.fetch(new Request("https://worker.example/github/claim", {
    method: "POST",
  }), { STATE: state });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Unauthorized GitHub Actions identity" });
});

test("health endpoint identifies GitHub Actions as the configured sender", async () => {
  const response = await worker.fetch(new Request("https://worker.example/healthz"), {
    INDEXNOW_SENDER: "github",
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).sender, "github-actions");
});

test("GitHub sender advances multi-batch jobs without repeating an accepted first batch", async () => {
  const urls = Array.from({ length: 10_001 }, (_, index) =>
    "https://stroy-materiali-24.ru/product/" + index);
  const job = pendingJob(urls);
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const first = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW);
  assert.equal(first.urlList.length, 10_000);
  const firstAck = await acknowledgeIndexNowBatch({ STATE: state }, {
    jobId: first.jobId,
    leaseId: first.leaseId,
    batchIndex: 0,
    status: 200,
  }, NOW + 1000);
  assert.equal(firstAck.status, "batch_accepted");
  assert.equal(JSON.parse(state.values.get(PENDING_JOB_KEY)).batchIndex, 1);

  const second = await claimIndexNowBatch({ STATE: state }, mockFetch, NOW + 2000);
  assert.equal(second.urlList.length, 1);
  assert.equal(second.urlList[0], urls[10_000]);
  const secondAck = await acknowledgeIndexNowBatch({ STATE: state }, {
    jobId: second.jobId,
    leaseId: second.leaseId,
    batchIndex: 1,
    status: 200,
  }, NOW + 3000);
  assert.equal(secondAck.status, "submitted");
  assert.equal(secondAck.acceptedUrlCount, 10_001);
});

test("Cloudflare dispatches GitHub Actions only once for a pending batch", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const calls = [];
  const env = { STATE: state, GITHUB_DISPATCH_TOKEN: "test-token" };
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 204 });
  };

  const first = await dispatchGitHubWorkflow(env, fetchImpl, NOW);
  assert.equal(first.status, "dispatched");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GITHUB_DISPATCH_URL);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["User-Agent"], "stroy-materiali-24-indexer");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-token");
  assert.deepEqual(JSON.parse(calls[0].options.body), { ref: "main" });
  const saved = JSON.parse(state.values.get(GITHUB_DISPATCH_KEY));
  assert.equal(saved.status, "dispatched");
  assert.equal(saved.jobId, String(job.createdAt));
  assert.equal(saved.batchIndex, 0);
  assert.equal(saved.nextAttemptAt, NOW + GITHUB_DISPATCH_RETRY_MS);

  const second = await dispatchGitHubWorkflow(env, fetchImpl, NOW + 1000);
  assert.equal(second.status, "dispatch_deferred");
  assert.equal(calls.length, 1);
});

test("Cloudflare dispatches the next batch as soon as the batch cursor advances", async () => {
  const job = pendingJob(Array.from({ length: 10_001 }, (_, index) => "https://stroy-materiali-24.ru/" + index));
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const env = { STATE: state, GITHUB_DISPATCH_TOKEN: "test-token" };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };

  await dispatchGitHubWorkflow(env, fetchImpl, NOW);
  job.batchIndex = 1;
  await state.put(PENDING_JOB_KEY, JSON.stringify(job));
  const result = await dispatchGitHubWorkflow(env, fetchImpl, NOW + 1000);
  assert.equal(result.status, "dispatched");
  assert.equal(result.batchIndex, 1);
  assert.equal(calls, 2);
});

test("Cloudflare does not dispatch while a GitHub sender lease is active", async () => {
  const job = pendingJob();
  const state = createKV({
    [PENDING_JOB_KEY]: JSON.stringify(job),
    [GITHUB_LEASE_KEY]: JSON.stringify({ id: "active", expiresAt: NOW + 60_000 }),
  });
  const result = await dispatchGitHubWorkflow({
    STATE: state,
    GITHUB_DISPATCH_TOKEN: "test-token",
  }, async () => {
    throw new Error("An active lease must prevent another dispatch");
  }, NOW);
  assert.equal(result.status, "leased");
});

test("Cloudflare respects GitHub Retry-After when workflow dispatch is rate limited", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const result = await dispatchGitHubWorkflow({
    STATE: state,
    GITHUB_DISPATCH_TOKEN: "test-token",
  }, async () => new Response("rate limited", {
    status: 429,
    headers: { "retry-after": "120" },
  }), NOW);
  assert.equal(result.status, "dispatch_retry_scheduled");
  assert.equal(result.httpStatus, 429);
  assert.equal(result.retryAt, NOW + 120_000);
  assert.equal(JSON.parse(state.values.get(GITHUB_DISPATCH_KEY)).status, "failed");
});

test("Cloudflare keeps the current queue intact when the GitHub dispatch token is not configured", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const result = await dispatchGitHubWorkflow({ STATE: state }, async () => {
    throw new Error("No token should mean no outbound request");
  }, NOW);
  assert.equal(result.status, "dispatch_unconfigured");
  assert.equal(state.values.has(PENDING_JOB_KEY), true);
  assert.equal(state.values.has(GITHUB_DISPATCH_KEY), false);
});

test("Cloudflare scheduled handler triggers GitHub Actions when a pending batch exists", async () => {
  const job = pendingJob();
  const state = createKV({ [PENDING_JOB_KEY]: JSON.stringify(job) });
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 204 });
  };
  try {
    await worker.scheduled({}, {
      STATE: state,
      INDEXNOW_SENDER: "github",
      GITHUB_DISPATCH_TOKEN: "test-token",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GITHUB_DISPATCH_URL);
  assert.equal(JSON.parse(state.values.get(GITHUB_DISPATCH_KEY)).status, "dispatched");
});
