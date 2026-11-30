# Architecture and operational design

## Goal

Notify IndexNow participants about real InSales content changes without repeatedly submitting the complete historical catalogue. Cloudflare discovers changes; GitHub-hosted runners submit them to IndexNow so the outbound request does not originate from Cloudflare Workers.

## Data flow

1. A once-per-minute Cloudflare Cron Trigger invokes the Worker for Sitemap discovery and queue maintenance.
2. The Worker checks the persisted retry deadline. During cooldown it performs no external requests.
3. If an IndexNow job is pending, the Worker leaves it untouched for GitHub Actions and does not read a newer Sitemap until the pending job is completed.
4. Otherwise, it requests the Sitemap with `If-None-Match` using the stored ETag.
5. A `304 Not Modified` response ends the run without reading the full URL snapshot. If the origin does not expose ETag to the Worker, the Sitemap is fetched at most once every five minutes.
6. On `200 OK`, the Worker parses the Sitemap and validates every URL against the exact HTTPS hostname `stroy-materiali-24.ru`.
7. The first run saves the current Sitemap as a baseline only. It does not submit every old URL to IndexNow.
8. Later snapshots are compared with the stored URL -> `lastmod` map. New and lastmod-changed URLs are queued; URLs absent from a valid current Sitemap are queued as deletion notifications.
9. URLs are normalized by the WHATWG URL parser, which percent-encodes non-ASCII path/query characters.
10. The pending job is persisted before any submission. One batch contains at most 10,000 URLs.
11. When a pending job or next batch is ready, the Cloudflare Worker calls GitHub REST API `workflow_dispatch`. GitHub Actions obtains a short-lived OIDC token and calls the Worker claim endpoint. The five-minute GitHub schedule is retained only as a temporary fallback until `GITHUB_DISPATCH_TOKEN` is configured.
12. The Worker verifies the token signature against GitHub OIDC JWKS and validates the exact repository name and immutable repository ID, `main` ref, workflow file, subject and audience. The reverse GitHub-to-Worker path uses OIDC and does not need a shared bearer secret.
13. The Worker returns one leased batch. The GitHub-hosted runner sends the IndexNow POST, then acknowledges the HTTP result to the Worker.
14. On HTTP 200/202, the Worker advances the persisted batch cursor and clears the previous dispatch checkpoint. The next minute Cron tick triggers the next batch. On 429 or another failure, it preserves the pending batch, clears the dispatch checkpoint and applies the existing Retry-After/backoff policy.
15. After all batches receive protocol acceptance (200 or 202), the Worker commits the new snapshot and its ETag or five-minute fallback polling deadline. `Last-Modified` is stored for diagnostics only.

## IndexNow response semantics

- `200`: the endpoint received the submitted URLs.
- `202`: the URLs were accepted, but key ownership validation is pending. This is tracked as `indexnow:key-status = pending`; the accepted URLs are checkpointed to avoid repeatedly resubmitting unchanged pages.
- `429`: rate limited / potential spam. The pending job remains unchanged.
- `400`, `403`, `422`: request, key, URL, or host validation error.

A successful protocol response is not a guarantee of crawling or indexing by a search engine.

## State

Workers KV namespace: `insales-indexnow-state`.

- `sitemap:etag`: the ETag HTTP validator, when exposed by InSales to the Worker.
- `sitemap:next-poll-at`: next allowed full Sitemap fetch when ETag is unavailable; five-minute interval.
- `sitemap:last-modified`: informational InSales `Last-Modified` header; not used as a conditional validator because it may refresh without content changes.
- `sitemap:url-snapshot`: JSON object mapping canonical URL to lastmod.
- `indexnow:pending-job`: immutable target snapshot, URL queue, response history and next batch index.
- `indexnow:cooldown-until`: Unix timestamp in milliseconds.
- `indexnow:retry-state`: consecutive failure counters by class and last failure details.
- `indexnow:key-status`: `not_tested` after baseline, `verified` after HTTP 200, or `pending` after HTTP 202.
- `indexnow:last-submission`: accepted URL count, batch count, timestamp and HTTP statuses.
- `indexnow:github-lease`: one active GitHub sender lease with job id, batch index and expiry.
- `github:dispatch-state`: job ID, batch index, attempt count, dispatch status and next retry time, preventing repeated workflow dispatches on each minute Cron tick.
- `github:oidc:jwks`: cached public signing keys used to validate GitHub Actions OIDC tokens.

## Retry behavior and recovery

All retry deadlines are persisted. The minute Cloudflare Cron continues Sitemap discovery, but GitHub Actions is triggered only when a pending batch is ready. A dispatch checkpoint prevents repeated workflow runs while GitHub starts or processes the current batch.

- 429: 15-minute base, then exponential backoff (30 minutes, 1 hour, 2 hours, etc.) capped at 24 hours. A longer server `Retry-After` always wins.
- Network failures and HTTP 408/425/5xx: 2-minute base, exponential to a 1-hour cap.
- Permanent request/configuration failures: 6-hour base, exponential to a 24-hour cap.
- A per-class failure counter resets after more than 24 hours without another failure of that class.
- Baseline-only Sitemap processing does not clear an expired retry counter or cooldown. Rate-limit history is cleared only after an IndexNow batch is accepted.
- A sender lease lasts four minutes. GitHub Actions has a three-minute job timeout and serializes runs with workflow concurrency. If a runner disappears before acknowledgement, the lease expires and a later Cloudflare Cron tick can dispatch a replacement run.
- GitHub workflow dispatch requests use a repository-scoped Fine-grained PAT stored only as the Cloudflare Worker Secret `GITHUB_DISPATCH_TOKEN`. The required GitHub permission is `Actions: write`; the token is not stored in Git or exposed to the Action runner.
- If IndexNow accepted a request but the acknowledgement could not be persisted, a later run can submit that batch again. Delivery is at-least-once, not strict exactly-once.

Workers KV is eventually consistent across edge locations (changes may take 60 seconds or more to propagate). The GitHub Actions concurrency group prevents overlapping sender workflows, but it does not turn KV into a globally transactional database. A Durable Object coordinator is the next step if strict global serialization is required.

## Sitemap safety

- An empty or malformed Sitemap is rejected.
- URL entries on another host, HTTP URLs, credentials, or fragments are rejected.
- If any URL entry is rejected, the Worker refuses to infer deletions from that snapshot.
- XML named and numeric entities are decoded before URL validation.
- URLs with missing `lastmod` are counted and logged in snapshot events. A page changed more than once while InSales reports the same day-level `lastmod` cannot be distinguished from Sitemap data alone.

## Security

- The key is publicly hosted at the exact root URL configured for the shop.
- The Worker fetches and validates the key file only when it has a pending URL batch.
- The key is not duplicated into Worker settings, source code, or a Cloudflare Secret.
- `GET /healthz` exposes only service health and sender mode.
- `POST /github/claim` and `POST /github/ack` are protected by GitHub Actions OIDC. Tokens are signature-verified and restricted to the exact repository, `main` ref and sender workflow. Requests without a valid token are rejected with HTTP 401.
- The GitHub Fine-grained PAT used only for `workflow_dispatch` is stored as the Cloudflare Worker Secret `GITHUB_DISPATCH_TOKEN`; it is never stored in the repository, Worker source, plain-text variables or logs.
- GitHub Actions uses OIDC to authenticate back to the Worker; no second shared bearer secret is required for this direction.
- Only absolute HTTPS URLs on `stroy-materiali-24.ru` are submitted.

## Observed store characteristics (2026-11-30)

- Sitemap URL: `https://stroy-materiali-24.ru/sitemap.xml`.
- HTTP status: 200.
- Content length measured from body: 870,638 bytes.
- URLs: 4,537 total, including 1,553 product URLs.
- Every observed URL had a `lastmod`.
- Observed `lastmod` values use day-level precision.
- InSales may refresh `Last-Modified` on an unchanged Sitemap response, so it is not used as the conditional validator.
- The origin's ETag returned HTTP 304 for a matching `If-None-Match` value in direct HTTP checks. Earlier Worker-side fetches did not consistently expose ETag, so the Worker falls back to a five-minute polling interval when absent.
- Key file returns HTTP 200 as `text/plain`; its 32-byte body exactly matches the 32-character filename key.

## Free-plan budget model

A minute trigger has 1,440 invocations per day. At the observed configuration this is 1.44% of the 100,000 daily Workers Free request cap, assuming no other Workers consume the account quota. The normal unchanged path uses three KV reads per minute when ETag is available (cooldown, pending job and ETag), or up to 4,320 reads/day. Without ETag it performs one additional poll-deadline read and downloads the Sitemap at most once every five minutes. During IndexNow cooldown it uses one KV read per minute. The Free KV allowances are 100,000 reads and 1,000 writes per day.

Free Cron CPU time is limited to 10 ms per invocation. The unchanged path reads only small KV keys and issues a conditional HTTP request when ETag is available. Full Sitemap parsing occurs only after an ETag change or at the five-minute fallback poll. The deployed execution time should still be monitored.
