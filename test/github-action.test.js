import test from "node:test";
import assert from "node:assert/strict";
import { runSender } from "../scripts/indexnow-sender.mjs";

const OIDC_URL = "https://token.actions.githubusercontent.com";
const TOKEN = "test." + "x".repeat(200);

function makeEnv() {
  return {
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL + "/id-token?ignored=value",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-request-token",
  };
}

test("GitHub sender obtains OIDC, submits exactly one claimed batch and acknowledges HTTP 202", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith(OIDC_URL + "/id-token")) {
      assert.equal(new URL(String(url)).searchParams.get("audience"), "insales-indexnow-sender");
      assert.equal(options.headers.Authorization, "Bearer runner-request-token");
      return Response.json({ value: TOKEN });
    }
    if (url.endsWith("/github/claim")) {
      assert.equal(options.headers.Authorization, "Bearer " + TOKEN);
      return Response.json({
        status: "claimed",
        jobId: "12345",
        leaseId: "lease-1",
        batchIndex: 0,
        host: "stroy-materiali-24.ru",
        key: "e66cfcbea19449f090b570e2a79c077c",
        urlList: ["https://stroy-materiali-24.ru/blogs/blog/new"],
      });
    }
    if (url === "https://api.indexnow.org/indexnow") {
      const body = JSON.parse(options.body);
      assert.equal(body.host, "stroy-materiali-24.ru");
      assert.equal(body.key, "e66cfcbea19449f090b570e2a79c077c");
      assert.equal(body.urlList.length, 1);
      return new Response(null, { status: 202 });
    }
    if (url.endsWith("/github/ack")) {
      const body = JSON.parse(options.body);
      assert.equal(body.jobId, "12345");
      assert.equal(body.leaseId, "lease-1");
      assert.equal(body.status, 202);
      return Response.json({ status: "submitted", keyStatus: "pending" });
    }
    throw new Error("Unexpected request: " + url);
  };
  const logs = [];
  const result = await runSender({ env: makeEnv(), fetchImpl, log: value => logs.push(value) });
  assert.equal(result.status, "submitted");
  assert.equal(calls.filter(call => call.url === "https://api.indexnow.org/indexnow").length, 1);
  assert.equal(calls.filter(call => call.url.endsWith("/github/ack")).length, 1);
  assert.match(logs[0], /HTTP 202/);
});

test("GitHub sender acknowledges 429 and fails the workflow without discarding the queue", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith(OIDC_URL + "/id-token")) return Response.json({ value: TOKEN });
    if (url.endsWith("/github/claim")) {
      return Response.json({
        status: "claimed",
        jobId: "12345",
        leaseId: "lease-2",
        batchIndex: 0,
        host: "stroy-materiali-24.ru",
        key: "e66cfcbea19449f090b570e2a79c077c",
        urlList: ["https://stroy-materiali-24.ru/blogs/blog/new"],
      });
    }
    if (url === "https://api.indexnow.org/indexnow") {
      return new Response("rate limited", { status: 429, headers: { "retry-after": "3600" } });
    }
    if (url.endsWith("/github/ack")) {
      const body = JSON.parse(options.body);
      assert.equal(body.status, 429);
      assert.equal(body.retryAfter, "3600");
      return Response.json({ status: "retry_scheduled" });
    }
    throw new Error("Unexpected request: " + url);
  };
  await assert.rejects(
    runSender({ env: makeEnv(), fetchImpl, log: () => {} }),
    /not accepted/i,
  );
  assert.equal(calls.filter(call => call.url.endsWith("/github/ack")).length, 1);
});

test("GitHub sender does not submit when the queue is empty", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push(String(url));
    if (String(url).startsWith(OIDC_URL + "/id-token")) return Response.json({ value: TOKEN });
    if (url.endsWith("/github/claim")) return Response.json({ status: "idle" });
    throw new Error("Unexpected request: " + url);
  };
  const result = await runSender({ env: makeEnv(), fetchImpl, log: () => {} });
  assert.equal(result.status, "idle");
  assert.equal(calls.some(url => url === "https://api.indexnow.org/indexnow"), false);
});
