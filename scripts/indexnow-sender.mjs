import { pathToFileURL } from "node:url";

const WORKER_URL = "https://insales-indexnow.vanya-kuzyk1.workers.dev";
const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
const OIDC_AUDIENCE = "insales-indexnow-sender";

async function readJson(response, label) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(label + " returned invalid JSON (HTTP " + response.status + ")");
  }
  if (!response.ok) {
    throw new Error(label + " failed (HTTP " + response.status + "): " + JSON.stringify(payload).slice(0, 500));
  }
  return payload;
}

async function getGitHubOIDCToken(env, fetchImpl) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("GitHub Actions OIDC is unavailable; check job permissions id-token: write");
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", OIDC_AUDIENCE);
  const response = await fetchImpl(url, {
    headers: { Authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  const payload = await readJson(response, "GitHub OIDC token request");
  if (typeof payload.value !== "string" || payload.value.length < 100) {
    throw new Error("GitHub OIDC token response did not contain a valid token");
  }
  return payload.value;
}

/** One workflow invocation claims and submits at most one durable IndexNow batch. */
export async function runSender({
  env = process.env,
  fetchImpl = fetch,
  log = message => console.log(message),
} = {}) {
  const token = await getGitHubOIDCToken(env, fetchImpl);
  const tokenClaims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  log("GitHub OIDC identity: " + JSON.stringify({
    iss: tokenClaims.iss,
    aud: tokenClaims.aud,
    sub: tokenClaims.sub,
    repository: tokenClaims.repository,
    ref: tokenClaims.ref,
    workflow_ref: tokenClaims.workflow_ref,
    exp: tokenClaims.exp,
    nbf: tokenClaims.nbf,
  }));
  const authorization = { Authorization: "Bearer " + token };

  const claimResponse = await fetchImpl(WORKER_URL + "/github/claim", {
    method: "POST",
    headers: authorization,
  });
  const claim = await readJson(claimResponse, "Cloudflare queue claim");

  if (claim.status !== "claimed") {
    log("IndexNow queue: " + claim.status + (claim.retryAt ? " until " + new Date(claim.retryAt).toISOString() : ""));
    return claim;
  }

  if (
    typeof claim.leaseId !== "string" ||
    typeof claim.jobId !== "string" ||
    !Number.isInteger(claim.batchIndex) ||
    !Array.isArray(claim.urlList) ||
    claim.urlList.length === 0 ||
    claim.urlList.length > 10_000 ||
    claim.host !== "stroy-materiali-24.ru" ||
    typeof claim.key !== "string"
  ) {
    throw new Error("Cloudflare returned an invalid IndexNow batch");
  }

  let status = 0;
  let retryAfter = null;
  let error = "";
  try {
    const response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        host: claim.host,
        key: claim.key,
        urlList: claim.urlList,
      }),
    });
    status = response.status;
    retryAfter = response.headers.get("retry-after");
    if (status !== 200 && status !== 202) {
      error = (await response.text().catch(() => "")).slice(0, 500) || "IndexNow rejected the batch";
    }
  } catch (caught) {
    status = Number(caught?.status) || 0;
    retryAfter = typeof caught?.retryAfter === "string" ? caught.retryAfter : null;
    error = String(caught?.message || caught).slice(0, 500);
  }

  const acknowledgementResponse = await fetchImpl(WORKER_URL + "/github/ack", {
    method: "POST",
    headers: {
      ...authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jobId: claim.jobId,
      leaseId: claim.leaseId,
      batchIndex: claim.batchIndex,
      status,
      retryAfter,
      error,
    }),
  });
  const acknowledgement = await readJson(acknowledgementResponse, "Cloudflare queue acknowledgement");

  if (status !== 200 && status !== 202) {
    log("IndexNow batch rejected: HTTP " + (status || "network error") + "; queue retained; state=" + acknowledgement.status);
    throw new Error("IndexNow batch was not accepted (HTTP " + (status || "network error") + ")");
  }

  log("IndexNow batch accepted: HTTP " + status + "; " + claim.urlList.length + " URLs; " + acknowledgement.status);
  return acknowledgement;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSender().catch(error => {
    console.error(error.message || String(error));
    process.exitCode = 1;
  });
}
