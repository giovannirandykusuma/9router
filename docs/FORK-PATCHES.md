# Personal OAuth reliability fork

This branch started from upstream **v0.5.86** (`39e36d3d`) and previously integrated stable upstream **v0.5.119** (`1855aa44`) over deployed fork `a74154a`, retaining reports, key/account isolation, MCP, and other custom patches. Upstream's v0.5.119 tag left its dashboard package at 0.5.116. That integration corrected the app package to 0.5.119, the fully integrated release, without changing the independently versioned CLI package. `/api/version` compares that app release against npm and separately returns `buildVersion` when the container supplies a matching `<app>-fork-<full Git SHA>` via `APP_VERSION`; absent, malformed, or mismatched build metadata is reported as null. The dashboard uses the same app package version. Use the Git revision and image digest to identify the exact fork build. It is an independently maintained selection of upstream pull-request changes, not an upstream release or an endorsement of unmerged PRs.

## v0.6.3 integration (not deployed)

Merged upstream `v0.6.3` (`44e0aa4ffabc1ea8665b12a5de2a5bfb127a9cfd`) into `personal/upstream-0.6.2`
(`95c59013`). No DB schema change. New devDependency `subset-font ^2.10.0` (released 2026-12-01, checked with
`npm view subset-font`; only used by `npm run icons:subset`, not by `npm run build` or the Dockerfile). Conflicts:

- `chatCore.js`, `streamHandler.js` (request lifetime): kept the fork's `createActiveRequestTracker` (`src/lib/activeRequests.js`, one owned handle per request, no age-based expiry, idempotent `finish`) and `try/finally` ownership in `handleChatCore`; streams hand ownership to the controller. Dropped upstream's `pending.touch()` and 15-minute idle timeout (reasoning streams can run longer). Took upstream's `onTerminal` plumbing (`stream.js`/`streamingHandler.js` call it at `[DONE]`/`message_stop`/Responses terminal) and wired it to the fork's `finishPending`, so the live count drops as soon as the model finishes; later `handleComplete`/`handleDisconnect` finishes are no-ops. `createStreamController` accepts both `onComplete` and upstream's `onFinish`/`onActivity`; the fork's first-byte watchdog (`armFirstChunk`) is untouched. `nonStreamingHandler.js` and `sseToJsonHandler.js`: kept the fork versions (`pricingSnapshot`, debit semantics; the `finally` in `handleChatCore` owns release). Took upstream's `customPromptPairs` argument.
- `usageRepo.js`: kept the fork tracker instead of upstream's `pendingGroups`; added `getActiveProviders()` (served by the tracker) and the activity event (`statsEmitter "activity"`) fired when a provider's first request starts / last request ends, plus upstream's 10 s error-highlight timer.
- `usage/stream/route.js`: took upstream's `cleanup`/`fail` (stream errors so EventSource reconnects) and `activity` frames. `sse-concurrency.test.js` updated for the new frames and error semantics.
- `UsageStats.js`, `usage/page.js`: took upstream's skeletons, memoised components and rAF-batched live updates; kept the fork's `ActiveRequestsCard`, live flag and `activeRequests`-driven topology (`MemoProviderTopology` gets `activeRequests`, `live`, `lastProvider`, `errorProvider`).
- `ProviderTopology.js`: kept the fork's `StormEdge`/live counts; took upstream's node-measurement persistence (`onNodesChange`/`measured`), `MeasurementGuard` and fit-view debounce. Upstream's per-edge `TopologyEdge` dropped again.
- `settingsRepo.js`: kept `contextWindowOverrides` (152ec9a2) next to upstream's custom-prompt settings.
- `chat.js`, `keyAccess.js`: kept the fork's `enforceApiKeyLimits` and all fail-closed allowlist logic; took upstream's compact-model handling (both the original and compact model are authorised) and `isRestrictedKeyModelAllowed`, extended with the fork's resource-scope and `pruneComboModelsForKey` checks so model tests and chat use one rule.
- Key editor (`EndpointPageClient.js`, `KeyAccessControls.js`, `KeyLimitFields.js`, `keyAccessDraft.js`): took upstream's single-Save editor and nested picker and re-added the fork's fields. `KeyLimitFields` has the per-key RPM input (`rpmLimit`, validated; empty = unlimited). `KeyAccessControls` has the provider and account allowlists (`allowedProviders`, `allowedConnections`, deleted accounts stay visible). `keyEditPatch` diffs `rpmLimit`, `limit`, `expiresAt`, name, note and the whole access object (model + provider + account lists); an untouched Save sends an empty patch, and any access change sends all three lists so none is dropped. The list shows the fork's key-scope summary, RPM line and 30-day usage line. Tests: `api-key-access-draft.test.js` (rpmLimit/accessAllow round trip).
- `golden-url-header.test.js.snap`: regenerated with `-u`, then restored linux platform values and the previous random ids; only the 0.6.3 version headers differ.

Test updates: `app-version` (0.6.3), `v1-model-lookup-3588` (the discovery options added by the fork's scoped discovery), `provider-topology`, `sse-concurrency`.

## v0.6.2 integration (not deployed)

Merged upstream `v0.6.2` (`467e8ed720641e9fb1fbb22545c56036c10078be`) into `personal/upstream-0.6.1`
(`5a8f8cac`). No DB schema change. Conflicts:

- `open-sse/executors/codex.js`: the only conflict was the comment above `classifyCodexBootstrapFrame`. Kept upstream's keepalive-hold and time-bounded bootstrap together with the fork's 413 handling, encrypted-content recovery, strict defaults, quota recovery and startup 429/`rate_limit_error` failover, plus the fork's `CODEX_SSE_CONTEXT_OVERFLOW_PATTERNS`.
- `ProviderTopology.js`: kept the fork's live request counts and `StormEdge` strands and took upstream's router aura/icon/label/badge animations. The router animation follows the fork's motion policy (hidden tab or reduced motion). Upstream's per-edge `TopologyEdge` was dropped because `StormEdge` replaces it. Upstream's CSS in `globals.css` merged cleanly.
- `src/lib/oauth/utils/server.js`: kept both the MCP-gateway session helpers and upstream's Google AI plan and ChatGPT loopback proxies.
- `golden-url-header.test.js.snap`: regenerated; diffs are the 0.6.2 version headers, the new chatgpt entry and the fork's `sdk-cli` Claude User-Agent. Four pre-existing cline/codebuddy cases still fail on macOS (host platform values); they pass on linux.

Kept: `CLAUDE_CODE_ENTRYPOINT = "sdk-cli"`, the fork's `gpt-6.2-astra`/`gpt-6.2-sol` Lite shape, upstream's `gpt-6.3-astra` and `[1m]`. `CODEX_CLI_VERSION` is `0.177.1`.
Test updates: Codex version strings, `app-version` (0.6.2), and `codex-gpt6-lite` (v0.6.2 backfilled pricing for gpt-6.2-sol/astra).
Known fork-base failure: `unit/v1-model-lookup-3588.test.js` (extra `skipDynamicFetch`/`targetIdentifier` args); it fails on `5a8f8cac` too.

## v0.6.1 integration (2026-12-12, not deployed)

Merged upstream `v0.6.1` (`2fb8f56fc8c3ea1a6c583e13a6dd46f8788563ce`) into fork base
`a8718d67dec7421c34885763497593f6bc1372a0`. `9router-app`, the dashboard and `/api/version`
report **0.6.1**; the CLI follows its separate upstream version. The fork's optional
`buildVersion` and manual-dispatch-only `.github/workflows/fork-image.yml` remain intact.
The older patch catalog below is historical where this section supersedes it.

### Kept, adopted, and removed

| Decision | Files and reason |
| --- | --- |
| Keep MCP Gateway and OAuth discovery (#3803/#3804) | `src/lib/db/schema.js`, migrations `002`/`003`, `/api/mcp-gateway`, MCP key/grant storage and MCP usage detail stay on the fork. Path-based resource/issuer discovery still supports providers such as Mobbin. |
| Keep fail-closed provider and individual-account key access (#4826) | The original `accessAllow` array and object forms remain valid. `src/shared/utils/keyAccess.js`, `src/sse/services/keyAccess.js` and `auth.js` preserve the intersection with model/combo grants. No rewriting or broadening existing rows. Codex and Claude 429-lock probes receive the same allowed IDs and auth type on both foreground and background paths and pass strict-proxy settings through refresh and usage reads. If a configured proxy cannot be resolved, keep the lock without making a refresh or usage request. |
| Keep RPM, adopt upstream usage limits and expiry | `src/lib/apiKeyLimits.js` only enforces per-process `rpmLimit` (429 + `Retry-After`). The Endpoint editor saves RPM alongside upstream USD/token limits, reset period, expiry and note. `apiKeysRepo.js` and migration `005-key-limits.js` bump the fork to schema **5** and add `note`, `limitType`, `limitValue`, `limitReset`, `expiresAt`. Leave all retired daily/monthly token, monthly request and monthly budget columns on disk; the code no longer reads/enforces them. |
| Keep Usage Reports, MCP usage, 30-day estimates and live concurrency | `src/shared/components/UsageReports.js`, the guarded report/XLSX APIs, `UsageStats.js`, and the Storm graph keep their fork behavior under the new dashboard styles. For inference keys, adopt upstream `KeyLimitStatus` and remove duplicate legacy limit meters; preserve the separate indexed 30-day summaries and MCP-specific breakdown (#4755 adapted). |
| Keep Codex resilience; adopt upstream bootstrap | `open-sse/executors/codex.js` uses upstream handshake buffering (including `response.metadata`), failover and single-eligible-account retries. Upstream now recognizes the status-less typed `rate_limit_error`; its fixture remains covered. Retain same-account encrypted-history recovery (#2667) and a non-fallback JSON 413 for startup context overflow (#3386). Hold normal errors/output as upstream specifies; keep the exact legacy plain-text capacity markers. |
| Keep other operational fork features | Cache affinity (#4078); exact model-context overrides (#3595); `/v1/images/edits`; `TRUSTED_PROXY_IPS`; stream first-byte watchdog (#3556); Pi provider/model/alias/nested-combo limits and metadata (#4278); RTK diagnostic preservation from the 0.5.131 integration; Gemini property-name-safe tool schema traversal. |
| Drop superseded copies only | #2622: use upstream's reasoning-only deltas and reasoning-item close; no literal think tags are injected. #3984: upstream covers the overlapping native usage and capture paths; keep the fork's client re-emit and canonical logging where the pristine regression cases still fail. #4069: take upstream schema sanitization; keep the fork's optional-parameter translation and nested-vs-native strict defaults (not equivalent on pristine upstream). #4278: upstream owns display-name preservation; keep configured/malformed-file safeguards and capability-derived limits. Claude Haiku now uses upstream's canonical long-context pricing tier, with fork cache-inclusive threshold normalization and editable scalar pricing. |
| Remove unused fork features | Delete the `capsProfile` editor, API, loaders and custom thinking wires; retain upstream `customModels.caps`. Drop the `ocg/gemini-4-argon-contributor` transport and model. Leave upstream Argon models in place, plus the fork's existing Argon-specific output cap and pricing for the remaining model. |
| Add Claude OAuth #5999 fix | `open-sse/providers/shared.js` restores `sdk-cli`. The existing finalizer strips client billing lines, rebuilds the final line and signs it again with `cch`. Tests assert both absent and supplied client billing lines on a synthetic 30-tool payload. Upstream TLS transport, signed thinking, betas, and identity flow are not changed by this fix. |

### Conflict resolutions (18)

| Paths | Resolution |
| --- | --- |
| `open-sse/executors/codex.js` | Upstream startup classifier/handshake replay and schema sanitizer; fork 413, encrypted recovery, exact legacy capacity markers and strict defaults. |
| `open-sse/providers/capabilities.js` | Merge upstream provider entries and declared model caps with fork context overrides and provider-specific corrections; remove the separate profile layer. |
| `open-sse/providers/pricing.js` | Use upstream long-context tier and provider additions; retain fork Argon rates and scalar editor serialization. |
| `package.json` | Upstream version/dependency updates plus fork `exceljs`/`luxon` and scoped ExcelJS `uuid` override. |
| `dashboard/endpoint/EndpointPageClient.js`, `endpoint/components/KeyAccessControls.js` | Use upstream key card/editor styling and limit controls; retain independent provider/account selectors, RPM and 30-day summaries. |
| `dashboard/usage/components/ProviderTopology.js`, `src/shared/components/UsageStats.js` | New usage layout/surfaces, fork live counts and bounded Storm strands, key grouping and MCP attribution. |
| `src/app/api/keys/route.js`, `src/app/api/keys/[id]/route.js` | Upstream key validation/note/expiry/usage-meter API plus RPM and full fork access policy. |
| `src/lib/db/index.js`, `repos/apiKeysRepo.js`, `schema.js` | Export/import the new limit fields and RPM with validated scope, preserve durable attribution and MCP tables, union schema at v5. |
| `src/sse/services/auth.js`, `keyAccess.js` | Reconcile upstream foreground/background probes and limit denials with fork account isolation and strict proxies. |
| `tests/unit/codex-stream-bootstrap.test.js`, `codex-tool-normalization.test.js`, `key-access-migration.test.js` | Upstream bootstrap cases plus fork 413; upstream sanitizer cases with the fork Astra registry's Responses Lite expectation; fork scope/backup cases plus v4→v5 fixture. |

### Review follow-up

| Finding | Origin and correction |
| --- | --- |
| Live catalog used an excluded connection | **Pre-existing at `a8718d67`.** Existing `/v1/models` and detail routes filtered only after live discovery. v0.6.1 added MiniMax to the affected resolvers. Both routes now check key denial first and filter provider/account connections before using tokens or running a resolver. |
| Retired limit fields lost on JSON backup/restore | **Introduced by the v0.6.1 fork integration.** The base serialized and restored those fields. The new backup-only serializer/importer round-trips all eight without exposing them to runtime enforcement. |
| Auth, RPM and attribution disagreed on the caller's key | **Pre-existing at `a8718d67`.** The guard and scope check supported Bearer, `x-api-key`, `x-goog-api-key` and `?key=`, while the normal inference handler and native Gemini used smaller, different sets. All paths now resolve the same key and reject disagreeing credentials before inference. A supplied key must be valid even on loopback; anonymous loopback behavior is unchanged when the client omits a key. |
| Native Gemini TTS didn't contribute to the usage meter | **Pre-existing usage omission at `a8718d67`; the upstream spend meter made it a v0.6.1 quota gap.** Successful native JSON/SSE calls now record provider-reported usage under the resolved key, once per completed response. Streaming forwards the original bytes with bounded side parsing. If usage is missing or too large to inspect, no token counts are invented; USD accounting needs configured model pricing. |

Post-review verification: the fork gate passed **709 tests** (2 skipped), the focused run passed
**172 tests**, production build succeeded, and all 29 changed JavaScript files passed ESLint with
zero warnings. The full run passed **5,605 tests** and reproduced only 49 documented pristine
assertion failures and the same three suite errors.

### Re-review follow-up (`14034a71`)

- Audited the inference rewrites in `next.config.mjs`. The versioned, Codex and `/responses`
  rewrites already enter the public inference-key guard. The exact `/systemone` alias now does too;
  anonymous requests from a trusted loopback peer remain allowed when enabled.
- The voice catalog no longer makes a request-origin-derived HTTP call to the dashboard. Both
  surfaces use the same server-side voice service; `/v1/audio/voices` selects an active credential
  within the caller's provider/account grants before contacting a provider.
- Model-only and combo-only grants now narrow live catalog discovery before resolvers can use or
  refresh credentials. Detail requests contact only the matching provider for an allowed model;
  combo detail uses the local combo record and does not perform discovery.
- Paid endpoints attribute available provider tokens or units to the calling key and selected
  connection. Web search/fetch record their configured per-query USD estimates where available;
  media records can carry provider credits, reported audio seconds or accepted video jobs, not an
  invented monetary cost. Token/USD-limited keys receive a non-retryable 403 where the relevant
  measure is not available; exhausted keys still receive 429. An allowed USD-capped dedicated
  search cannot silently fall back to unmetered chat search. USD-capped flat-rate queries must
  check the cap and commit their estimated per-attempt debit in one SQLite transaction before
  dispatch; a storage failure returns 503 without contacting the provider. The deferred-write
  `sql.js` fallback cannot acknowledge that debit and also returns 503. Failed upstream attempts
  are not refunded because billing is unknown. The cap checks prior usage and is not an invoice limit.
- Gemini native JSON/SSE forwards unchanged bytes and skips inline audio while scanning bounded
  usage metadata. The meter writes observed usage once at completion, client cancellation, or a
  read error, and preserves the provider-reported total without inventing an input/output split.
  Native Gemini TTS denies USD-capped keys before dispatch: missing, partial, or late metadata cannot
  guarantee a USD debit. For token-capped keys, missing counts instead debit a conservative input
  estimate. If that required write fails, later capped calls are blocked until the same debit is
  saved and the quota is rechecked. Pending retries are process-local, not durable across restart.
  Uncapped calls retain best-effort accounting, with USD estimates when priced.

The first independent re-review of this follow-up accepted the routing and scoping changes but
rejected optional Gemini metadata as a hard-cap source and best-effort persistence as a debit.
Those findings drove the USD denial, estimated token fallback, and required writes above.

**Production security:** `ENABLE_REQUEST_LOGS` is currently unset in production and must stay off.
Enabling it writes unredacted headers, including credentials, to request logs.

**Dependency advisory:** `npm audit --omit=dev` flags `exceljs@4.4.0` → `unzipper@0.10.14`
([GHSA-2756-j7rr-9464](https://github.com/advisories/GHSA-2756-j7rr-9464), high severity).
Application reachability is export-only: `src/lib/usage-reports/export.js` uses
`ExcelJS.stream.xlsx.WorkbookWriter` to write XLSX output from report rows. It does not read or
extract user-provided workbooks or ZIP files, so the affected extraction path is not reachable
through the current export. The dependency remains affected; reassess before adding any import.

Verified at `01482297`: the fork gate passed **744 tests** (2 skipped), all **244 targeted
tests** passed across 20 suites, and `npm run build` succeeded in an isolated scratch checkout.
ESLint reported no errors and two inherited anonymous-default-export warnings. No deployment or
image publication was performed.

### Round 3: soft chat caps and known USD prices (`7e8d0faa`)

Chat and Responses token/USD limits are **soft caps**: accounting is best effort, with no
reservation. Concurrent requests, failed writes, and mid-stream disconnects can overshoot the
cap. For USD-capped model calls, the gateway now rejects missing pricing with 403 and lookup
errors with 503 before dispatch. It carries the validated dispatch-time price into usage accounting
instead of looking it up after the response, so a later pricing outage or edit cannot silently
turn an admitted request into a zero-cost one. Explicit zero rates remain valid.

Paid non-chat paths that admit capped requests require a committed debit; flat-rate search and
fetch commit it before dispatch, and buffered token-priced USD requests await their usage write.
Image generation rejects USD caps because its billing is not reliably metered. Uncapped search,
fetch, TTS, STT and video write usage in the background and do not delay the response.
New unpriced or otherwise unknown costs are stored as SQL `NULL`; Usage Reports and XLSX leave
those values blank rather than counting them as free. Historical zeroes are left unchanged.

Verified at `32eb6f4d`: fork gate **756 passed, 2 skipped**; **343 targeted tests** passed
across 16 suites; ESLint and the isolated production build passed. No deployment or publication.

### Round 4: custom-node prices and capped Gemini response release (`5ca8b733`)

USD-capped calls to compatible and other user-defined provider nodes require an explicitly
configured exact provider/model quote. Global model names, wildcard rates, and free-namespace
rules cannot supply that quote. The committed usage record uses the same dispatch-time snapshot;
explicit zero rates are valid. Token-capped and uncapped pricing and reporting are unchanged.

Native Gemini TTS with a token cap buffers JSON or SSE before releasing any audio, then commits
reported usage or the conservative input estimate. A write failure returns 503 without the audio;
interrupted or oversized bodies also return errors without partial audio. Buffering is limited to
32 MiB, 8,192 chunks, and the configured Gemini fetch timeout applied to body reading. Uncapped
Gemini still streams immediately. Native Gemini USD caps remain unsupported.

Verified at `e2f14bb4`: fork gate **763 passed, 2 skipped**; **350 targeted tests** passed
across 16 suites; ESLint and the isolated production build passed. No deployment or publication.

### Verification and operational impact

- App and test dependency installs succeeded with the documented `--ignore-scripts` commands.
  Fork gate: **680 passed, 2 skipped** (58 suites); the v4 fixture checks all four inference rows
  plus MCP instance, key and grant rows. The RPM test admits 60 requests and rejects the 61st.
  Both Claude entrypoint cases fail before the fix and pass after it.
- Full suite on Node 26.10.0 / Vitest 4.1.11: fork **5,584 passed, 50 failed, 14 expected failures,
  104 skipped, 1 todo**; pristine **5,156 passed, 51 failed, 14 expected failures, 104 skipped, 1 todo**.
  49 fork failures match the pristine full run; the remaining priority-reorder timing failure
  reproduces unchanged on pristine in a standalone rerun. Both reproduce the same three suite
  errors listed below. The two pristine Claude forwarding failures pass in this fork.
- Production build passed. In an isolated browser against the built loopback app, a synthetic key's
  RPM edit preserved its weekly token cap and all scope fields; Reports rendered and downloaded
  a valid XLSX; the live panel displayed nine synthetic requests bounded into eight Storm strands.
- ESLint passed with zero warnings on the 47 changed files in the DB, key route, auth/probe,
  Codex/Claude integration and unit-test scope. The broad changed-JavaScript run is **not clean**:
  139 errors / 54 warnings (vs. 142 / 55 on corresponding pristine files), with no new diagnostic
  types by path/rule/message. It includes inherited React and Next.js lint failures.
- Existing scoped keys keep their policies and RPM. Admins see a new limit/expiry editor instead of
  the legacy budget controls. No legacy quota values become upstream quotas automatically. New
  usage limits apply as usage is recorded, so concurrent in-flight requests can overshoot; RPM is
  measured per process. Startup retry behavior now follows upstream's single-account policy.
  No real credentials, VPS access, image publishing or deployment were used.

<details>
<summary>Pristine v0.6.1 failure list (51 full-run assertions, 1 reproduced flake, 3 suite errors)</summary>

- `translator/golden-url-header.test.js` (7)
  - GOLDEN buildHeaders (default executor providers) cline → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) clinepass → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) codebuddy-cn → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) codebuddy-intl → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) kimi → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) minimax-code → headers (apiKey / oauth)
  - GOLDEN buildHeaders (default executor providers) minimax-code-global → headers (apiKey / oauth)
- `unit/claude-header-forwarding.test.js` (2)
  - proxyAwareFetch — api.anthropic.com routing routes api.anthropic.com to gotScraping (non-streaming) and returns ok response
  - proxyAwareFetch — api.anthropic.com routing falls back gracefully when got-scraping throws on non-streaming path
- `unit/codex-refresh-token.test.js` (4)
  - Codex Refresh Token refreshCodexToken should return new refresh_token when server provides one (token rotation)
  - Codex Refresh Token refreshCodexToken should keep old refresh_token when server does not return new one
  - Codex Refresh Token CodexExecutor credential lifecycle should refresh Codex credentials and preserve omitted id_token
  - Codex Refresh Token CodexExecutor credential lifecycle should de-duplicate concurrent refreshes for the same Codex connection
- `unit/codex-settings-refresh.test.js` (1)
  - Codex settings refresh keeps an unmatched active URL in the custom endpoint slot
- `unit/combo-autoswitch.test.js` (2)
  - detectRequiredCapabilities web_search tool -> search
  - reorderByCapabilities keeps order when no model matches
- `unit/combo-credit-fallback.test.js` (1)
  - combo credit fallback routes a 400 response correctly: Bad request
- `unit/headroom-responses-format.test.js` (1)
  - compressWithHeadroom openai-responses format (#1998) skips Responses tool/reasoning history instead of collapsing it into a message (#2132)
- `unit/kiro-external-idp.test.js` (1)
  - Kiro external_idp (CLIProxyAPI) import and refresh refreshes Microsoft external_idp tokens with form-encoded OAuth body
- `unit/mimo-free.live.test.js` (2)
  - MiMo Free bootstrap (live) bootstrap returns 200 with JWT
  - MiMo Free anti-abuse gate (live) chat WITH Chrome User-Agent → 200
- `unit/oauth-cursor-auto-import.test.js` (8)
  - GET /api/oauth/cursor/auto-import returns not-found when no macOS cursor db paths are accessible
  - GET /api/oauth/cursor/auto-import returns descriptive error if macOS db file exists but cannot be opened
  - GET /api/oauth/cursor/auto-import extracts tokens using exact keys
  - GET /api/oauth/cursor/auto-import unwraps JSON-encoded string values
  - GET /api/oauth/cursor/auto-import falls back to fuzzy key matching on macOS when exact keys are missing
  - GET /api/oauth/cursor/auto-import returns login-prompt error when tokens are missing even after fallback
  - GET /api/oauth/cursor/auto-import linux uses single hardcoded path and original error message
  - GET /api/oauth/cursor/auto-import unsupported platform returns 400
- `unit/openai-to-claude.test.js` (1)
  - openaiToClaudeResponse omits empty Read pages tool argument before emitting Claude input deltas
- `unit/qoder-proxy-replay.test.js` (6)
  - Qoder signed inference transport does not replay a signed POST after proxy response loss (null)
  - Qoder signed inference transport does not replay a signed POST after proxy response loss ({"strictProxy":false})
  - Qoder signed inference transport generates a fresh COSY identity when the caller retries after transport failure
  - Qoder signed inference transport still supports successful inference with proxy=true
  - Qoder signed inference transport still supports successful inference with proxy=false
  - Qoder signed inference transport preserves caller cancellation without replaying the request
- `unit/request-details-tab.test.js` (1)
  - backupDbLite — excludes requestDetails, keeps critical data backup file omits requestDetails rows but keeps other tables
- `unit/security-audit.test.js` (1)
  - AUDIT-002: API key masking byApiKey object keys should use masked key, not raw key
- `unit/token-refresh-generic.test.js` (7)
  - refreshAccessToken — config-driven profiles iflow: Basic Auth header from clientId:clientSecret, form body keeps client_secret
  - refreshAccessToken — config-driven profiles github: omits client_secret when config has none
  - refreshAccessToken — config-driven profiles kimi: merges X-Msh-* headers from credentials.providerSpecificData.deviceId
  - refreshAccessToken — config-driven profiles claude: JSON body, client_id only (no client_secret)
  - refreshAccessToken — config-driven profiles returns null on non-ok response
  - refreshAccessToken — config-driven profiles dedupes concurrent calls with same refresh token (same dedupKey)
  - Cline refresh uses the extension JSON refresh contract
- `unit/translator-request-normalization.test.js` (4)
  - request normalization claudeToOpenAIRequest flattens text-only content arrays into string
  - request normalization filterToOpenAIFormat flattens text-only arrays to string
  - request normalization translateRequest keeps /v1/messages Claude->OpenAI text payloads string-safe
  - request normalization parseSSELine supports provider raw NDJSON stream lines
- `unit/xai-oauth-service.test.js` (2)
  - xai/oauth service generates dashboard auth data with CLIProxyAPI PKCE size and discovered endpoints
  - xai/oauth service exchanges dashboard codes against the discovered xAI token endpoint

Also reproduced on pristine, in run 4 of the standalone DB test file: `unit/db-sqlite-vs-lowdb.test.js`
— `providerConnections: CRUD + reorder by priority` (`expected 'a' to be 'c'`). The test assumes
the create and update JavaScript timestamps differ, but they can tie at millisecond resolution.

Suite errors: `unit/db-benchmark.test.js`, `unit/embeddings.cloud.test.js`, `unit/nvidia-params.test.js`.

</details>

## Included changes

| Upstream PR | Scope in this fork |
| --- | --- |
| (fork Usage Reports) | Admin-session-only Reports tab and XLSX export, sharing stable inference-key/date/IANA-timezone/provider/account/exact-model filters and a captured usage-row cutoff. Schema v4 adds durable key ID/name attribution with exact-match historical backfill. Unknown token evidence remains unknown; cached/reasoning subsets are not counted twice. MCP tool calls excluded. Saved historical costs are estimates, not subscription bills. Maximum366calendar days; aggregated Excel remains downloadable regardless of request count, including By API Key totals. Separate detailed Excel includes individual requests up to50,000rows, with explicit contents labels. No raw API secrets, prompts, response bodies or provider credentials in reports. Account display names are included and may themselves be email addresses; review workbooks before sharing. |
| [#4826](https://github.com/decolua/9router/pull/4826) (adapted, hardened) | Per-inference-key provider and individual account allowlists, intersected with existing exact model/combo grants. Account IDs are a global allowlist (not dynamically grouped by provider), so deletion, deactivation, lookup failure, rate limits, affinity, and explicit preferred accounts cannot widen access. Covers chat/combo fallback, media, search/fetch credential fallback, Gemini-native TTS, and System One/router calls. Existing unrestricted and legacy model/combo-only keys keep their behavior. Dashboard exposes independent provider/account selections and missing-account IDs. Excludes PR request-history attribution changes. |
| [#4755](https://github.com/decolua/9router/pull/4755) (adapted) + fork MCP usage detail | Live normal-key cards and validated usage deep links; separate indexed 30d dashboard summaries (not the hot auth path), distinct MCP key names/types and gateway-card counts/top tools. MCP call metadata stores only duration and bounded single-line error detail; auth warnings are key-free and throttled. No schema change. |
| [#2622](https://github.com/decolua/9router/pull/2622) | Preserve reasoning display without literal think tags. |
| [#3984](https://github.com/decolua/9router/pull/3984) | Claude cache accounting and client usage details; additional regression cases. |
| [#4069](https://github.com/decolua/9router/pull/4069) | Preserve optional function-tool arguments through Chat → Responses → Codex. |
| [#3827](https://github.com/decolua/9router/pull/3827) | **Superseded in v0.5.95** — upstream now gates xhigh for claude-adaptive itself (all Claude except 4.6 models). Fork version of `thinkingLevels.js`/`thinkingUnified.js` dropped in favour of upstream during the v0.5.95 merge. |
| [#4078](https://github.com/decolua/9router/pull/4078) | Opt-in per-conversation account selection, with integration coverage for exclusions, model locks, preferred accounts, and interleaving. |
| [#3386](https://github.com/decolua/9router/pull/3386) | Codex SSE context overflow detection and non-fallback HTTP 413. **Excludes unrelated model-list changes.** |
| [#2667](https://github.com/decolua/9router/pull/2667) | One same-account retry for specifically rejected encrypted reasoning history. |
| [#4278](https://github.com/decolua/9router/pull/4278) | Preserve Pi model limits, metadata, and custom provider settings. **v0.5.111 merge:** retain model/alias/nested-combo capability defaults instead of upstream's hardcoded fallback limits, while adopting upstream's preservation of hand-set display names when the dashboard sends `name === id`. Preserve string-form existing model entries as well. Regression tests cover ID-only saves, explicit cap/name edits, provider metadata, aliases, nested combos, malformed configs, and the placeholder-name case. |
| [#3556](https://github.com/decolua/9router/pull/3556) | Adapted first-byte watchdog with lifecycle tests. **Keeps the existing 200-second prefill deadline**, not the proposed 30 seconds. Clears timers on EOF/cancel and only switches to stall timing after nonempty bytes. |
| [#3595](https://github.com/decolua/9router/pull/3595) | Model-context dashboard, persisted exact provider/model overrides, capability propagation, validation, and reset-to-current-default semantics. **Excludes glob/global overrides and all unrelated compatibility, statistics, schema, and retry changes.** |
| [#4241](https://github.com/decolua/9router/pull/4241) | Per-API-key limits (RPM, daily/monthly tokens incl. input/output, monthly requests, monthly USD budget; HTTP 429 + `Retry-After`) and usage meters on Endpoint/Usage pages. **Merged with upstream v0.5.99 per-key access control** (both column sets in `apiKeys`, both survive export/import). Also wired into the System One handler, which postdates the PR. |
| [#3803](https://github.com/decolua/9router/pull/3803) + [#3804](https://github.com/decolua/9router/pull/3804) | MCP Gateway: aggregate remote/stdio MCP servers behind `/api/mcp-gateway` (Streamable HTTP + SSE) with gateway keys and per-key instance/tool grants; upstream OAuth (DCR, CIMD, manual client) with server-side token storage and refresh. Cherry-picked as commits (PR branches are based on v0.5.65). **Fork fix:** RFC 9728 path-inserted resource metadata and RFC 8414 path-issuer discovery (needed for Mobbin / Supabase-hosted AS). Set `MCP_GATEWAY_OAUTH_PUBLIC_URL` to the public origin. Schema version 3. |
| [#4507](https://github.com/decolua/9router/pull/4507) (adapted) + fork OpenCode Go lane | Gemini 4 Argon. `gemini-4-argon` capabilities/pricing from #4507 with `maxOutput` corrected to Google's live `outputTokenLimit` 32768 (PR said 1M), plus `gemini-4-argon` in the Gemini API-key model list. **Fork:** `ocg/gemini-4-argon-contributor` via a Gemini-native OpenCode Go transport (`/inference/go/v1/models/{id}:generateContent`, `x-goog-api-key`) — the zen chat/messages/responses lanes return `ModelProtocolUnsupported` for it. Antigravity (#4816) is not included: Argon is Ultra/Enterprise-only there. **v0.5.104 merge:** upstream now ships Argon (gemini/vertex/antigravity-high); the fork keeps upstream's entry (incl. audio/video input) but overrides `maxOutput` to the live-verified 32768 (upstream 65536), and keeps the OpenCode Go Argon lane alongside upstream's `claude-haiku-5-5`. |
| (fork) | `TRUSTED_PROXY_IPS` (exact IPs, comma-separated): trust X-Real-IP / X-Forwarded-For from a configured proxy hop besides loopback. Needed when Caddy on the host reaches a Docker-published port, where the peer is the bridge gateway (`172.17.0.1`); without it all clients share one login-lockout bucket. Also `.github/workflows/fork-image.yml`: off-VPS image build + regression gate, pushed to GHCR. |

## Verification

```sh
npm install --ignore-scripts
npm --prefix tests install --ignore-scripts --legacy-peer-deps
sh scripts/test-oauth-fork.sh
npm run build
```

The focused test runner is pinned to Vitest 4.1.11. Tests use synthetic credentials and streams, not live provider accounts. Initial unfiltered verification: **184 passed, 1 failed**. The one failure, `GLM-5.2 also gets reasoning_effort (supported from 5.2 onward)`, reproduces identically on pristine v0.5.86 (64 passed, 1 failed in that upstream file). It is not modified or hidden; the OAuth deployment gate explicitly excludes only this unrelated baseline case. No benchmark or model-quality improvement is guaranteed.

Optional Docker build arguments `CLAUDE_CLI_VERSION` and `CODEX_CLI_VERSION` override the upstream constants at build time. Record the exact Git commit, versions, and image ID for each deployment.

## v0.5.112 upgrade verification

- Preserves the deployed `e2e5514c` fork and all reports, account/key isolation, MCP, Argon, and OAuth patches.
- Fork-only correction: Gemini type-predicate traversal visits schema nodes, not property-name maps, preserving tool arguments named `items`, `properties`, and `required`. Covered by `gemini-schema-property-names.test.js` in the image gate.
- Local fork gate: 602 passed, 3 skipped; initial v0.5.112 focused tests: 154 passed. Production build, native report-worker packaging/checkpoint tests, and synthetic 300k-row responsiveness benchmark passed before the traversal-only correction; release CI rebuilds the final source.
- Full suite before the correction: 4562 passed, 27 failed, 98 skipped. All failures are either existing fork baseline failures or the same seven golden-header mismatches independently reproduced on pristine upstream v0.5.112; no merge-only failures. The existing embeddings.cloud suite load error also persists. No snapshot failures were hidden or regenerated into the commit.

## Operational notes

- Key scopes: restricted + no selections denies everything. A nonempty provider/account selection can stand alone; a nonempty model/combo list further restricts it. Selecting accounts allows ONLY those IDs across all providers. Clearing the final account intentionally removes the account restriction; removing an account from the provider inventory does not. Corrupt persisted object policies deny everything. Credentialless provider shortcuts (including Ollama's default-localhost TTS fallback) are denied when specific accounts are selected. Video status polling has no verified model identity, so model/combo-restricted and empty-policy keys are denied; provider/account-only policies are checked against credential scope. Rollback to pre-scope code denies scoped keys (the old reader treats the new JSON object as an empty list), rather than broadening them.
- Cache affinity is opt-in via `providerStrategies.<provider>.fallbackStrategy = "cache-affinity"` or the dashboard. It is routing affinity, not storage of prompts. Existing fill-first behavior is unchanged unless enabled.
- Model-context overrides are exact canonical `provider/model` keys and alter only total context metadata. They do not alter `maxOutput`; reset deletes the override so future registered defaults remain authoritative.
- Stable explicit `prompt_cache_key` values are preferred. Without one, request-prefix changes (including compaction) can change account selection. Native Responses bodies without a key are not covered by the prefix fallback in this version.
- Higher reasoning effort may cost more and take longer. Model capabilities must be checked against the actual upstream account/model.
- The first-byte watchdog runs in stream piping; it does not add a deadline to every executor's pre-stream work. Existing fetch and provider-specific timeouts remain relevant.
- Invalid encrypted-content recovery removes only rejected top-level reasoning ciphertext on a retry; it cannot preserve reasoning state that the provider refuses to decrypt.
- Usage Reports backfills only key ID/name attribution for unambiguous exact current inference-key matches. It does not reprice or fabricate historical token evidence; unmatched/deleted-before-migration keys remain unattributed. Other historical usage fields are not rewritten.
- Reports use isolated workers with native SQLite runtimes. Admission is bounded to one active worker/two queued per process, a60-second total deadline and64MiB encoded response limit. Native allocations are not bounded by the JavaScript heap limit; synthetic benchmarks measured roughly505MiB Node /688MiB Bun process RSS. Routine native WAL checkpoints are non-blocking PASSIVE so report readers do not stall inference; shutdown still truncates, and WAL allocation can remain reusable between checkpoints. When the gateway uses the SQL.js fallback, Reports and XLSX export return an actionable503 rather than risking stale data or blocking inference; gateway operation and other dashboard tabs are unchanged.
- Reports always require an authenticated dashboard session, even with general login disabled. Account display names may contain email addresses even though raw email/credential columns are excluded. Saved cost can be zero when pricing was unavailable; zero is not evidence of a free upstream request. The XLSX writer is server-only; names are string cells, never formulas. ExcelJS's uuid dependency is scoped to patched11.1.1. Report ranges/export caps intentionally reject oversize requests instead of truncating. The cutoff stabilizes new inserts; it is not an immutable archive against administrator deletion/import.
- Per-key token/budget limits are computed from `usageHistory` after responses complete, so concurrent in-flight requests can overshoot slightly; RPM is exact per process. Limit checks fail open on internal errors. Windows follow server local time.
- CLI fingerprint updating must build this pinned fork revision rather than re-cloning an upstream tag and losing these patches.
- This repository contains source only. Keep provider credentials, environment files, request logs, databases, deployment backups, and private host configuration outside it.

## Updating

Retain individual commits and upstream PR links. Rebase onto a reviewed upstream version, remove patches superseded upstream, rerun regression/build checks, and deploy with a database backup and rollback image. Do not automatically merge every upstream commit or PR.
