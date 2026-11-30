# stroy-materiali-24-indexer

IndexNow integration for stroy-materiali-24.ru.

Cloudflare Worker discovers InSales Sitemap changes and stores a durable pending queue in Workers KV. GitHub Actions submits one queued batch per run from a GitHub-hosted runner. The sender authenticates to the Worker using GitHub Actions OIDC; no PAT or shared bearer secret is required.

See the project documentation and source files in this repository.
