<p align="right">
  <a href="README.md">Türkçe</a> | <strong>English</strong>
</p>

<p align="center">
  <img src="assets/banner.jpg" alt="KATIP hero artwork — brushed-gold fountain-pen nib and compass emblem over glowing teal and gold orbital citation nodes, flanked by a dark terminal window and a verified PRISMA flowchart card" width="100%" />
</p>

<h1 align="center">KATIP</h1>

<p align="center">
  <strong>Evidence-backed open-source AI academic research CLI built on <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
  Unifies <strong>38 academic sources</strong>, <strong>real CSL bibliography &amp; DOI/hallucination/ISSN verification</strong>, <strong>multi-chapter thesis workspaces</strong>, and <strong>KAEÜ / YÖK Tez / DergiPark Microsoft Word (<code>.docx</code>) export</strong> in one terminal environment — with a native Turkish interface and slash commands designed for rigorous scholarly workflows.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@hypsunk/katip"><img src="https://img.shields.io/badge/npm-%40hypsunk%2Fkatip-18181b?style=flat-square&logo=npm" alt="npm package @hypsunk/katip" /></a>
  <a href="https://github.com/hypsunk/katip/releases/tag/v1.1.1"><img src="https://img.shields.io/badge/version-1.1.1-f59e0b?style=flat-square" alt="Version 1.1.1" /></a>
  <a href="https://github.com/hypsunk/katip/actions/workflows/e2e.yml"><img src="https://img.shields.io/github/actions/workflow/status/hypsunk/katip/e2e.yml?branch=main&style=flat-square&label=CI" alt="GitHub Actions CI" /></a>
  <a href=".nvmrc"><img src="https://img.shields.io/badge/node-%3E%3D22.22.0-16a34a?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.22.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/runtime-Pi-2563eb?style=flat-square" alt="Pi runtime" /></a>
  <a href="#38-academic-sources"><img src="https://img.shields.io/badge/sources-38-0f766e?style=flat-square" alt="38 academic sources" /></a>
  <a href="#complete-command-reference"><img src="https://img.shields.io/badge/commands-29%20%2Fslash-334155?style=flat-square" alt="29 slash commands" /></a>
</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#whats-new-in-v111">What's New</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#38-academic-sources">Sources</a> ·
  <a href="#docx-export--citation-integrity">DOCX &amp; CSL</a> ·
  <a href="#installation--first-time-setup">Installation</a> ·
  <a href="#complete-command-reference">Commands</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#project-structure--development">Development</a>
</p>

> [!NOTE]
> **Turkish-first CLI by design:** KATIP's interactive UI, CLI subcommands, and all 29 `/` slash commands are Turkish (`katip arastir`, `/literatur`, `/tez`, `/kaynak`, `/docx`), while supporting bilingual **Turkish + English** discovery, `tr-TR` and `en-US` CSL locales, and full English academic sources. For the default Turkish README and complete Turkish user manual, see [README.md](README.md) and [REHBER-TR.md](REHBER-TR.md).

---

## Overview

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-hero-light.svg" />
    <img src="assets/katip-hero-dark.svg" alt="KATIP v1.1.1 architectural hero card summarizing 38 sources, 29 slash commands, 15 skills, 3 subagents, and DOCX export" width="100%" />
  </picture>
</p>

---

## What's New in v1.1.1

Source-independence checking and refutation-oriented review release **v1.1.1** adds source-origin declarations to the evidence bundle and gives the `reviewer` agent the job of refuting main findings:

- **Source-origin independence check (`scripts/lib/research/{evidence,schemas,bundle-builder}.mjs`, `extensions/research-tools/engine/research-engine-schemas.ts`, `.katip/agents/verifier.md`):** `kanit_paketi_kur` now accepts an optional `origins: [{ sourceId, originId, basis }]` list. When all supporting sources of a claim (at least two) share one declared origin, the engine writes the non-blocking `W_SINGLE_ORIGIN_SUPPORT` note and an otherwise passing verification verdict becomes `PASS WITH NOTES`; the "Kaynak bağımsızlığı" section of `.verification.md` shows the source–origin–basis table. Origins are declared by the agent, not detected automatically, and output is unchanged when `origins` is omitted.
- **Refutation-oriented review (`.katip/agents/reviewer.md`):** `reviewer` writes the strongest alternative explanation and the condition that would change the conclusion for each main finding; an evidence-based alternative that materially affects the conclusion and is not addressed in the document is `MAJOR`, while `FATAL` is reserved for existing evidence that invalidates the main conclusion — a hypothetical alternative alone is not enough.

## What's New in v1.1.0

Formal verification (TLA-ts `0.0.24`) and hardening release **v1.1.0** resolves all **23 confirmed violations** (`#1–#23`) found across **71/71** TypeScript source files under `src/` (16 `.tla.ts` models: 8 protocol/liveness passes, 8 safety probes) and introduces shared cross-process file locking and atomic writes compatible with Pi's `SettingsManager`:

- **Shared file lock, atomic writes & `.env`/cache (`src/config/{file-lock,json-file,env-file}.ts` — `#2–#5`):** Adds `withFileLockSync` (empty `<resolve(targetPath)>.lock` dir compatible with `proper-lockfile`, external `.owner` dead-PID recovery, reentrancy, Windows `EPERM`/`EACCES`/`EBUSY` retries), `writeFileAtomicallySync` (`openSync("wx")`, `fsyncSync`, POSIX mode preservation, `615 ms` rename retry budget), and `updateJsonFileSync`; protects `syncGlobalEnvKeys` and `saveProjectEnv` (locked CAS + atomic `.gitignore` write), and compares raw UTF-8 text in `readValidatedFallbackEnvCached` to prevent stale reads and `source`/`values` mismatches.
- **Auth gate, URL guard, Pro allowlist & marker cleanup (`src/cli.ts`, `src/system/open-url.ts`, `src/pi/{settings-fast,subagents-cleanup}.ts`, `src/model/catalog.ts` — `#1`, `#6`, `#8`, `#14`):** `hasValidModelAfterSetup` blocks unauthenticated TTY Pi launches on cancelled setup; `sanitizeHttpUrl` rejects empty strings, control chars, and non-`http:`/`https:` schemes; `stripThinkingSuffix` strips thinking suffixes before Pro/allowlist checks; `releaseCorruptAllNullSubagentMarkers` hardens cleanup with `BigIntStats`, `O_NOFOLLOW`, same-dir atomic quarantine, post-`isPidAlive` `verifySnapshot`, safe restore, and `unlinkSync`.
- **JSON config & startup races (`src/pi/{ui-settings,web-access,settings}.ts`, `src/search/commands.ts`, `src/model/{models-json,service-tier,evren}.ts`, `src/docx/settings.ts` — `#7`, `#9–#13`, `#15–#17`, `#23`):** Serializes `ui-settings`, `web-access` (`0o600`), search provider RMW, `settings.json`, `subagentDefaults` (never locked across `await`), credential CAS, `models.json` (`0o600`), `service-tier`, background Evren refreshes (`onlyMissing: true`, `expectedBaseUrl`), and DOCX settings under the shared lock to eliminate lost updates and torn JSON corruption.
- **Strict DOCX preflight & ZIP hardening (`src/commands/docx.ts`, `src/docx/{types,registry,zip-fast}.ts`, `src/docx/plugins/**` — `#18–#22`):** Threads `preflightStrict` so `--on-kontrol --kati` writes zero `.docx`/PNG files on failure (non-strict unchanged); `zip-fast.ts` rejects ASCII control chars (`0x00–0x1f`, `0x7f`) and duplicate fallback entries, prioritizes valid ZIP64 EOCDs, and enforces `MAX_ZIP_ENTRIES` (`65,535`) plus a combined fallback memory budget in `patchZipEntriesFast`.
- **Verification:** `npm run build` (`98` files / `1,879.9 KB`), `npm run typecheck` (`0`), `npm run architecture:check` (`571` files, `0` violations), `node scripts/check-pi-rpc.mjs` (`79` commands), `node scripts/npm-audit.mjs` (`0` advisories), and `npm test` (**`2,001` passed, `0` failed, `3` skipped** / `2,004` tests, `116` suites).

## What's New in v1.0.9

Deep audit, security hardening, and randomized (fuzz) testing release **v1.0.9** resolves 24 `HIGH` findings plus additional defects caught by 4 new deterministic seeded fuzz suites, drives `npm audit` vulnerabilities back to **`0`**, and passes the full test suite (**1,978/1,981 passed, `0` failed**):

- **Research engine, evidence & integrity (`research-*.ts`, `batch-*.ts`, `fetch-content-pubmed.ts`, `scidb-browser-guards.ts`, `scripts/lib/research/*.mjs`):** Enforces `isBlockedCanonicalWrite` (symlink/junction/case and `*-engine` root guards) across all 4 engine tools; refreshes live `binding` in `before_agent_start`; propagates `AbortSignal` across reconcile/scrape without swallowing aborts, flipping `citationAttempted`, tripping breakers, or persisting partial bundles; enforces auth/domain-policy checks and error extraction in PubMed `tool_result`; extracts hardened CDP/fetch/download/traversal guards into `scidb-browser-guards.ts`; validates `does_not_address` passage refs; honors `metadataRetracted` and Retraction Watch (with rank-downgrade guard) on `!item.doi`; unifies integrity enums/ranks in `inventory-biblio.mjs`; supports IEEE `[N]`, ranges, inline code, and nested fences in `output-linter.mjs`; prevents synthetic `ref-N` and dropped-`arxivId` merges; prunes subsumed initials in `author-identity.mjs`; uses `Object.hasOwn` in `normalize-json.mjs`; and fixes `RETRACTED`/`ÇELİŞKİLİ` handling in `quick-scan-schema.mjs`.
- **DOCX, ZIP, Turkish & academic DB adapters (`src/docx/**`, `extensions/docx-export/**`, `science-database-*.ts`, `overlay-picker.ts`, `research-inspector.ts`):** Rejects conflicting DOI/PMID/arXiv matches and preserves `matched.title`; fixes Turkish `İ`/`ı` and NFD `i\u0307` folding across TS and Python (`render_dergipark.py`); honors KAEÜ `thesisMeta`/`derece`/`kurum` and standalone `## SONUÇ`; scans/redacts `etikBeyani`, `cikarCatismasi`, `telifFormu`, `konu`, and `slug` in blind review; passes `integrityReport` and snapshot/restore in `kaeu.ts`/`dergipark.ts`; guards decimal cross-refs (`Tablo 4.1`); fixes `computeColumnWidths` overflow/NaN; enforces LFH/CD filename equality and 128-byte CP437 decoding in `zip-fast.ts`; escapes `lang`, expands self-closing `<w:rPr/>`, and masks XML comments in `ooxml.ts`; parenthesizes implicit-OR/unbalanced queries and guards UTF-16 surrogates across DataCite/ERIC/Zenodo; raises OpenAlex exact & BioC limits to `100`; routes DBLP year filters to SPARQL first with honest REST sampling disclosure; unwraps `<pmc-articleset>` and avoids `retrieved` on 0-section bodies in PubMed/Europe PMC; and fixes negative-modulo wraparound via `wrapSelectionIndex`.
- **Zero-vulnerability supply chain & UI/core hardening (`package.json`, `package-lock.json`, `src/{cli-args,config/env-file,model/catalog}.ts`, `extensions/research-tools/ui/*.ts`):** Adds `"semver": ">=7.8.6"` and `"pi-web-access": { "linkedom": "^0.18.15" }` overrides (`css-what` `8.1.0`, empty `ALLOWED_ADVISORIES`), driving `npm audit --omit=dev` to **`0` vulnerabilities**; blocks UNC/control-char/executable links in `local-links.ts`; fixes fence pairing in `markdown-polish.ts`, `read`/exit/Windows `grep` rendering in `builtin-tool-renderers.ts`, and home-boundary shortening in `header.ts`; fixes multiline whitespace-after-`=` parsing and injected-key detection in `env-file.ts`; restores strict weak ordering transitivity, `snapshotDate` desc, and standard GPT `terra` tier priority in `catalog.ts`; and honors `--` in `cli-args.ts`.
- **Verification & fuzz suites:** Adds 9 phase regression tests and 4 deterministic seeded fuzz suites (`tests/fuzz-{docx-zip,research-lib,db-engine,ui-core}.test.ts`); `npm run build` (`98` files / `1,879.9 KB`), `npm run typecheck` (`0`), `npm run architecture:check` (`567` files, `0` violations), `node scripts/check-pi-rpc.mjs` (`79` commands), `node scripts/npm-audit.mjs` (`0` advisories), and `npm test` (**`1,978` passed, `0` failed, `3` skipped** / `1,981` tests, `116` suites).

## What's New in v1.0.8

Maintenance and CI/CD hardening release **v1.0.8** fixes a Linux `fs-lock` inode-reuse race condition, stabilizes the ZIP DEFLATE regression timing ceiling on shared CI runners, hardens `publish-npm.yml`, and restores full version parity between GitHub Release (`v1.0.8`) and npm (`@hypsunk/katip@1.0.8`):

- **POSIX `fs-lock` directory fd pinning (`extensions/research-tools/databases/fs-lock.ts`, `tests/fs-lock.test.ts`):** Eliminates the Linux `ext4`/`tmpfs` TOCTOU inode-reuse race during lock heartbeats (`runBeat`) by pinning an `O_RDONLY` directory `FileHandle`, verifying `nlink > 0n`, and refreshing mtime via fd-bound `utimes` (`futimens`), while preserving Windows path-based semantics.
- **ZIP DEFLATE anti-DoS CI stability (`tests/zip-xml-audit-regressions.test.ts`):** Relaxes the brittle `< 5 ms` wall-clock threshold affected by GC/scheduling jitter after 50 MB buffer allocation on shared Ubuntu/macOS runners while preserving the `src/docx/zip-fast.ts` `ERR_BUFFER_TOO_LARGE` anti-DoS guarantee.
- **`publish-npm.yml` idempotency & `E409` diagnostics (`.github/workflows/publish-npm.yml`):** Handles npm 12+ JSON array responses from `npm view ... --json` in the idempotency check and emits clear `$GITHUB_STEP_SUMMARY` diagnostics on `E409` staged-publish conflicts.
- **Release parity:** Aligns the Git tag (`v1.0.8`), GitHub Release (`v1.0.8`), and OIDC Trusted Publishing npm package (`@hypsunk/katip@1.0.8`).

## What's New in v1.0.7

Maintenance release **v1.0.7** connects SciDB network/TLS resets (`ECONNRESET`) — which happen before DDoS-Guard/Turnstile can answer — to the visible clearance window:

- **All-mirror `ECONNRESET` → visible window (`extensions/research-tools/databases/science-database-scidb.ts`, `scidb-browser-interactive.ts`):** When the mirror probe or HTTP pass proves every official mirror is reset before DDoS-Guard answers, KATIP opens the visible Chrome window on the persistent profile before the headless browser spends its network budget. The user can enable a system-wide VPN/proxy and reload; the real page is detected automatically, cookies are captured, and the same run continues. Manual CAPTCHAs are still never auto-solved; the window opens once per process.
- **Batch budget & diagnostics (`batch-reconcile-access.ts`, `batch-reconcile-scidb-budget.ts`):** Interactive-clearance headroom grows from 15 s to 90 s; the Sci-Hub fallback is capped at 6 s and every DOI gets an 8 s Sci-Hub headroom (warm DOI 8 → 16 s, cold first DOI 280 → 288 s, stage budget DOI count × 8 s; explicit budgets are preserved). If the window closes or times out, the infra error names `pencere kapatıldı`/`zaman aşımı`.
- **Sci-Hub/Sci-Net DOI→PDF fallback (`science-database-scihub.ts`, `science-database-scidb.ts`):** SciDB DOI lookups try `sci-hub.ru` first; the `sci-net.xyz` redirect is followed, the page's PDF iframe is resolved to an absolute HTTPS URL, and it is returned as `pdfUrl`. If no PDF/CAPTCHA appears, the SciDB path runs. ON by default; `KATIP_SCIHUB_FALLBACK=0` disables it, `KATIP_SCIHUB_MIRROR`/`KATIP_SCIHUB_MIRRORS` manage mirrors.
- **Docs & verification (`README.md`, `README.en.md`, `REHBER-TR.md`, `.env.example`, `tests/science-database-scihub.test.ts`, `tests/scidb-interactive-clearance.test.ts`):** Documented the network-reset window, VPN/proxy guidance, `ERR_CONNECTION_RESET`, and the Sci-Hub fallback; added 7 Sci-Hub + 4 budget + 3 window regression tests (`npm run typecheck` 0 errors; Sci-Hub 7/7; budget 4/4; SciDB/interactive 9/9; SciDB + reconcile 104/104; total 115/115; live `sci-hub.ru` → `sci-net.xyz` resolution ~1.2 s).

## What's New in v1.0.6

Supply-chain hardening and deep 4-track audit release **v1.0.6** upgrades Pi to `1.8.0`, eliminates all local CVEs, replaces copyleft and unmaintained runtime packages with pure MIT / `node:fs` implementations, and closes P0/P1/P2 audit findings across file locking, CSL, ZIP/OOXML, and the Pi `1.8.0` catalog:

- **Pi `1.8.0`, zero-CVE dependency refresh & fail-closed audit gate (`package.json`, `package-lock.json`, `scripts/npm-audit.mjs`):** Upgraded `@earendil-works/pi-*` (`1.4.0 → 1.8.0`), `fast-xml-parser` (`5.12.1`), `undici` (`^8.14.1`), `docx` (`^9.16.2`), `yaml` (`2.9.1`), `@clack/prompts` (`^1.9.0`), `pi-subagents` (`0.90.0`), `pi-web-access` (`0.48.0`), refreshed transitive resolutions (`overrides.minimatch >=11.0.10`), removed the obsolete Pi `1.4.0` `undici` allowlist, and hardened `scripts/npm-audit.mjs` into a fail-closed gate invoking `npm-cli.js` directly (zero `DEP0190`, 16 MiB buffer; **`0` local CVEs**, **`0` Critical/High/Medium** downstream).
- **Zero copyleft runtime, pure-JS MIT CSL & hardened ZIP/OOXML (`src/docx/{zip-fast,ooxml}.ts`, `scripts/lib/research/csl-{formatter,renderers,utils}.mjs`, `science-database-dergipark.ts`):** Replaced `jszip` with zero-dep MIT `fflate` (`^0.8.4`) fallback plus entry-level ZIP64, bounded native `node:zlib` inflate bomb protection, LFH encrypted-flag / EOCD / prototype-pollution hardening, ECMA-376 empty `<w:updateFields/>` + `w:val="on"`, and DergiPark OAI `htmlEntities` decoding. Replaced `@citation-js/*` and `citeproc` (`CPAL-1.0 OR AGPL-1.0`) with a pure-JS MIT CSL formatter (APA 7, İSNAD 2, IEEE, numeric, Vancouver) featuring linear `O(n)` HTML sanitization, Turkish-aware `İ`/`I` folding, editor/translator/status propagation, İSNAD online-first `(YYYY)`, APA 7 cluster disambiguation, Pandoc `[-@key]`, and `render-scrape` `2024a`/`2024b` lookup fixes (**`3 → 0` copyleft/non-permissive runtime licenses**; direct runtime deps **`13 → 10`**).
- **Pure `node:fs` atomic file lock (`extensions/research-tools/databases/fs-lock.ts`):** Removed unmaintained `proper-lockfile` (`@types/proper-lockfile` included) in favor of an atomic `mkdir` + `.recover` stale-recovery lock hardened with immutable `ino` adoption guards, isolated `onCompromised` handling, honest `EBUSY`/`EPERM` checks, monotonic clock-skew fallback, `unref()` heartbeats, `AbortSignal` cancellation, and race-safe `release()`.
- **Pi `1.8.0` catalog, Pro whitelist, web-search providers & TUI alignment (`src/model/catalog.ts`, `src/pi/{settings-fast,web-access}.ts`, `extensions/research-tools/ui/overlay-picker.ts`):** Ranked `google`/`google-vertex` Gemini models ahead of `deep-research-max-preview`, synced open-weight `pro` model allowlists (`kimi-k3.1-pro`, `mimo-v2.6-pro`, `deepseek-v4-pro-0813`), refreshed Pi `1.8.0` provider fallbacks (`opencode-go`, `minimax-cn`, `zai`, `xai`, `moonshotai`, `sol > astra > cyber`, `42/42` provider labels, `qwen-token-plan-individual-cn` fast path), added all 8 new `pi-web-access@0.48.0` search providers (`cloudflare`, `searchapi`, `outcrawl`, `sofya`, `cloro`, `autom`, `specstream`, `tabstack`), added `overlay-picker` focus invalidation, and aligned Pi `1.6+` `Component.render(): readonly string[]` / `pi-schema` contracts.
- **Verification snapshot:** `1,861` passed / `0` failed / `3` skipped (`1,864` tests / `110` suites), `549` source files (`0` architecture violations), `79` Pi RPC commands (empty `stderr`), `0` audit vulnerabilities.

See [RELEASES.md](RELEASES.md) for the complete version history.

---

## How It Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-pipeline-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-pipeline-light.svg" />
    <img src="assets/katip-pipeline-dark.svg" alt="KATIP end-to-end research, verification, and publication pipeline diagram" width="100%" />
  </picture>
</p>

KATIP wraps the [Pi coding agent](https://github.com/earendil-works/pi) with deterministic research machinery (zero model calls inside the verification/export engine itself):

1. **Multi-channel discovery &amp; deduplication** — Runs parallel bilingual TR/EN searches across up to 38 registered scholarly sources (20 default topic channels), records machine-auditable receipts (`outputs/.drafts/.katip-receipts.jsonl` &amp; `channel-ledger.jsonl`), reconciles DOIs/arXiv IDs/ORCIDs/Zenodo concept DOIs, and enforces post-fetch `yearFrom`/`yearTo` filtering.
2. **Stage-gated evidence &amp; subagents** — Orchestrates 3 bundled Pi subagents (`.katip/agents/*.md`): `researcher` (parallel evidence collection + `gorev=kimlik-erisim-uzlastir`), `verifier` (verbatim quote positioning, URL re-fetch, DOI/retraction checks, `.claims.validated.json`), and `reviewer` (adversarial `FATAL`/`MAJOR`/`MINOR` audit). Synthesis drafting always stays on the coordinator agent.
3. **Deterministic rendering, provenance &amp; lint** — Compiles structured `synthesis` or auxiliary JSON payloads into audited Markdown, `.provenance.md` sidecars, `.verification.md` reports, and deduplicated `outputs/.library/references.json` entries — checking citation bounds, heading structure, and placeholder hygiene (`output-linter.mjs`).
4. **Publication-ready DOCX &amp; CSL output** — Exports directly to **KAEÜ Tez** (`kaeu`), **YÖK Tez** (`yok-tez`), and **DergiPark / TR Dizin** (`dergipark`) Word files with real CSL styles, Word `SEQ`/`REF` fields, PRISMA 2020 figures, preflight checks (`--on-kontrol`), blind review scrubbing (`--kor-hakem`), and strict integrity gates (`--dogrula --kati`).

---

## 38 Academic Sources

Every factual claim is routed through real scholarly APIs via `katip_science_database_search`, `katip_kesif_yurut` (20 default topic channels with `domainHint: "auto"` routing), or interactive `/arama` — never fabricated from model memory.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-sources-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-sources-light.svg" />
    <img src="assets/katip-sources-dark.svg" alt="KATIP 38 academic sources ecosystem and citation verification layer" width="100%" />
  </picture>
</p>

| Category | Count | Registered Channels |
| :--- | :---: | :--- |
| **Core Bibliographic Indexes** | 3 | `semanticscholar`, `openalex`, `crossref` |
| **Biomedical &amp; Clinical** | 4 | `pubmed`, `europepmc`, `bioc` *(OA full-text JSON/XML)*, `clinicaltrials` |
| **Preprint Servers** | 7 | `arxiv`, `biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv` |
| **Turkish National Archives** | 4 | `trdizin` *(clean `authorAffiliations`)*, `yoktez`, `dergipark`, `harman` *(ULAKBİM)* |
| **Open Access, Data &amp; Repositories** | 7 | `doaj`, `core` *(v3)*, `openaire`, `datacite`, `osf`, `zenodo`, `iascholar` *(Internet Archive / Fatcat v2)* |
| **Domain &amp; Scholarly Graph** | 5 | `dblp` *(CS)*, `eric` *(Education)*, `lens` *(patents/ORCID)*, `dimensions` *(RCR/FCR DOI metrics; topic search via key)*, `orcid` |
| **Access &amp; Full-Text Resolvers** | 2 | `unpaywall` *(DOI + `UNPAYWALL_EMAIL`)*, `scidb` *(DOI, optional closed-access PDF fallback — not a preprint channel, parallel mirror probe)* |
| **Verification, Citations &amp; Merge** | 6 | `citations` *(sentence context)*, `cited_by` *(4-source forward citations)*, `opencitations`, `integrity` *(Crossref + DataCite + OpenAlex + Retraction Watch)*, `journal_check` *(ISSN checksum &amp; status)*, `merge` *(preprint↔published + ORCID dedup)* |

> Most channels work **without any API key** (`trdizin`, `dergipark`, `yoktez`, `harman`, `arxiv`, `biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv`, `europepmc`, `doaj`, `bioc`, `clinicaltrials`, `dblp`, `eric`, `iascholar`, `orcid`, `cited_by`, `journal_check`).

---

## DOCX Export &amp; Citation Integrity

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-docx-csl-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-docx-csl-light.svg" />
    <img src="assets/katip-docx-csl-dark.svg" alt="KATIP KAEÜ Tez, YÖK Tez, and DergiPark DOCX studio with offline CSL citation styles" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Three Independent DOCX Plugins (<code>docx-export</code>)</h4>
      <ul>
        <li><strong><code>kaeu</code> (default):</strong> First-class Kırşehir Ahi Evran University Thesis Guide layout (A4 30/25 mm, Times New Roman 12 pt, 1.5 spacing, Roman front-matter, Arabic body, three-line numbered tables, Vancouver bibliography). Pure Node.js.</li>
        <li><strong><code>yok-tez</code>:</strong> Generic Turkish YÖK Thesis generator supporting <strong>5 built-in YAML profiles</strong> (<code>kaeu</code>, <code>yok-varsayilan</code>, <code>itu</code>, <code>odtu</code>, <code>hacettepe</code>) plus custom workspace <code>.yaml</code>/<code>.json</code> profiles, with thesis cover branding and live integrity badges. Pure Node.js.</li>
        <li><strong><code>dergipark</code>:</strong> Peer-reviewed TR Dizin / DergiPark journal manuscript generator with dynamic review-type header banners, blind-review scrubbing (<code>--kor-hakem</code>), and embedded PRISMA 2020 PNG charts (<code>python-docx</code>, <code>lxml</code>, <code>matplotlib</code>).</li>
      </ul>
      <sub><code>both</code> and <code>all</code> export separate independent <code>.docx</code> files — formats are never merged into one document.</sub>
    </td>
    <td width="50%" valign="top">
      <h4>Offline CSL &amp; Hallucination / Integrity Gates</h4>
      <ul>
        <li><strong>Shared reference library:</strong> <code>outputs/.library/references.json</code> with BibTeX &amp; CSL-JSON import, DOI/arXiv/Zenodo/URL deduplication, and <code>[@citekey]</code> resolution preserving page locators (<code>[@key, s. 438]</code>).</li>
        <li><strong>5 offline CSL styles (<code>tr-TR</code> / <code>en-US</code>):</strong> <code>apa</code> (APA 7, incl. thesis <code>[Doktora Tezi, Üniversite]</code>), <code>isnad</code> (İSNAD), <code>ieee</code>, <code>vancouver</code>, and <code>numeric</code>.</li>
        <li><strong>Multi-registry integrity gate:</strong> Crossref (with 429/502/503/504 backoff) → DataCite → OpenAlex → optional local Retraction Watch CSV; detects retracted papers, expressions of concern, corrections, DOI metadata mismatches (bilingual TR/EN aware), DOI-less suspected hallucinations, and journal/ISSN issues.</li>
        <li><strong>Multi-chapter thesis workspace:</strong> <code>outputs/.tez/&lt;slug&gt;/</code> with seed transfer from <code>/oneri</code> and <code>/literatur</code>, global bibliography deduplication, cross-reference consistency checks, and upfront profile validation.</li>
      </ul>
    </td>
  </tr>
</table>

> See [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) for the complete DOCX, YAML profile, `SEQ`/`REF`, `--on-kontrol`, `--kor-hakem`, and `--dogrula` guide.

---

## Installation &amp; First-Time Setup

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-onboarding-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-onboarding-light.svg" />
    <img src="assets/katip-onboarding-dark.svg" alt="KATIP 3-step quickstart diagram: Install, Configure, Research" width="100%" />
  </picture>
</p>

### Option 1 — Global npm Install *(Recommended)*

```bash
npm install -g @hypsunk/katip
katip
```

### Requirements

| Component | Status | Notes |
| :--- | :---: | :--- |
| **Node.js `>=22.22.0`** | **Required** | Recommended version pinned in [.nvmrc](.nvmrc): **`24.21.0`** (`24.x`). |
| **Git Bash** *(Git for Windows)* | **Windows only** | Required by Pi shell tools — install [Git for Windows](https://git-scm.com/downloads/win). |
| **Python 3** (`python-docx`, `lxml`, `matplotlib`) | *Optional* | Required **only** for the `dergipark` DOCX plugin and PRISMA 2020 PNG diagram (`pip install python-docx lxml matplotlib`). |

> [!TIP]
> **`kaeu` (default) and `yok-tez` DOCX export run in pure Node.js** — no Python, Pandoc, LibreOffice, or LaTeX installation is required.

### First-Time Setup Wizard &amp; Diagnostics

On first launch, `katip` opens the **7-section setup wizard** automatically (model providers, research access, alphaXiv, packages, preview dependencies, DOCX export, and appearance/animation). Re-run or verify anytime:

```bash
katip kurulum           # 7-section interactive setup wizard
katip kurulum docx      # Configure DOCX format, university profile, citation style & auto-export
katip kurulum onizleme  # Check or install optional preview dependencies
katip durum             # Show active installation, model, and provider summary
katip tani              # Diagnose environment, Retraction Watch cache, 5/5 YAML profiles & CSL XML
katip docx durum        # Inspect active DOCX profile, style, and KAEÜ / YÖK Tez / DergiPark engines
```

### Quick Start Examples

```bash
# Fast 20-channel scan, 3–6 full-text reads, and Turkish synthesis
katip arastir "eğitimde üretken yapay zekâ değerlendirme yöntemleri"

# Systematic literature review (PRISMA 2020 + RoB2 + GRADE + automatic DOCX)
katip literatur "klinik karar destek sistemlerinde büyük dil modelleri kip:sistemli"

# Import BibTeX/CSL-JSON, resolve [@citekey] citations, and run strict DOI integrity checks
katip kaynak ice-aktar kaynaklar.bib
katip kaynak coz outputs/rapor.md --stil isnad --dil tr-TR
katip kaynak dogrula --kati

# Initialize and assemble a multi-chapter thesis seeded from proposal & literature outputs
katip tez baslat ornek-tez --baslik "Tez Başlığı" --profil kaeu --stil vancouver --oneri ornek-oneri --literatur ornek-lit
katip tez birlestir ornek-tez --dogrula

# Export KAEÜ Tez or blind-review DergiPark DOCX with preflight & integrity verification
katip docx uret ornek-tez --tez --bicim kaeu --on-kontrol --dogrula
katip docx uret ornek-lit --bicim dergipark --on-kontrol --kor-hakem --dogrula
```

<details>
  <summary><strong>Option 2 — Install from GitHub Source / Platform Scripts / Windows <code>baslat.bat</code></strong></summary>

  <br />

  ```bash
  git clone https://github.com/hypsunk/katip.git
  cd katip
  npm install
  npm run build
  npm link
  katip
  ```

  - **Windows (PowerShell installer):** `.\scripts\install\install.ps1`
  - **Windows (dedicated window launcher):** `baslat.bat` (or `baslat.bat devam` to resume the last session)
  - **macOS / Linux (shell installer):** `sh scripts/install/install.sh`
  - **Run without global linking:** `npm run dev -- yardim` or `node bin/katip.js yardim`
</details>

<details>
  <summary><strong>Environment Variables (<code>.env</code>) Priority &amp; Optional API Keys</strong></summary>

  <br />

  Configuration loads in strict precedence order:

  ```text
  shell environment  >  project working dir (.env)  >  global ~/.katip/.env
  ```

  | Variable | Purpose |
  | :--- | :--- |
  | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY` | Cloud LLM providers (also supports local/custom gateways: Evren, Magpie, LM Studio, LiteLLM, Ollama) |
  | `UNPAYWALL_EMAIL` | Required by `source: "unpaywall"` DOI open-access resolution (never written to outputs/provenance) |
  | `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY`, `NCBI_API_KEY`, `CROSSREF_MAILTO`, `DATACITE_MAILTO` | Higher rate limits &amp; polite pools on major scholarly indexes |
  | `LENS_API_KEY`, `DIMENSIONS_API_KEY`, `HF_TOKEN` | Optional keys for Lens patent search, Dimensions DSL v2 topic search, and gated Hugging Face datasets |
  | `OPENAIRE_API_TOKEN`, `ZENODO_TOKEN`, `OSF_TOKEN`, `OPENCITATIONS_TOKEN` | Optional bearer tokens for higher page caps / rate limits |
  | `KATIP_SKIP_SCIDB=1`, `ANNAS_ARCHIVE_MIRROR`, `ANNAS_ARCHIVE_COOKIE`, `KATIP_SCIDB_BROWSER=0`, `KATIP_SCIHUB_FALLBACK=0` | Optional closed-access PDF fallback (`scidb`) controls: skip stage, pin mirror, supply user cookie (`node scripts/scidb-cookie.mjs`), and browser fallback ON by default (`KATIP_SCIDB_BROWSER=0` disables; retries `ECONNRESET` and auto-passing JS-challenge navigations; on a manual DDoS-Guard check or an all-mirror `ECONNRESET` reset opens a visible Chrome window on the persistent profile and continues the same run once verified — `KATIP_SCIDB_INTERACTIVE=0` disables; fallback `npm run scidb:clearance`; CAPTCHA is never auto-solved). Sci-Hub/Sci-Net fallback is ON by default (`KATIP_SCIHUB_FALLBACK=0` disables): the DOI is resolved via `sci-hub.ru` → `sci-net.xyz` first, then the SciDB path runs if no PDF is found. |
  | `KATIP_RETRACTION_WATCH=1` | Opt-in local download/caching (~67 MB CSV, 7-day TTL) of Retraction Watch inside `~/.katip/cache/` |
  | `KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE`, `KATIP_DOCX_LOCALE` | Override default DOCX export settings from `~/.katip/agent/settings.json` |
  | `KATIP_HOME`, `NO_COLOR`, `KATIP_NO_SPLASH`, `KATIP_NO_ANIM` | Data directory and terminal UI behavior overrides |

  > Telemetry is always disabled (`PI_TELEMETRY=0`). See [.env.example](.env.example) for the complete template.
</details>

### Updating &amp; Uninstalling

**Update:**
```bash
# Global npm install
npm install -g @hypsunk/katip@latest

# Optional bundled Pi packages
katip guncelle

# From a cloned GitHub checkout
git pull && npm install && npm run build
```

**Uninstall:**
```bash
npm uninstall -g @hypsunk/katip
# Optional: remove stored user configuration, auth, and caches
rm -rf ~/.katip        # PowerShell: Remove-Item -Recurse -Force "$env:USERPROFILE\.katip"
```

---

## Complete Command Reference

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-tui-showcase-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-tui-showcase-light.svg" />
    <img src="assets/katip-tui-showcase-dark.svg" alt="KATIP interactive TUI command guide and 3 specialized subagents (researcher, reviewer, verifier)" width="100%" />
  </picture>
</p>

### Top-Level CLI Commands

| Command | Description |
| :--- | :--- |
| `katip` / `katip sohbet [prompt]` | Launches an interactive research session (`-c`/`--continue` resumes the previous session; `-r`/`--resume` picks one) |
| `katip yardim [--tumu]` | Prints tiered CLI help; `--tumu` lists the complete catalog including `katip gunluk`, `alpha`, and engine subcommands |
| `katip kurulum [docx\|onizleme]` | Runs the 7-section setup wizard (model providers, research access, alphaXiv, packages, preview, DOCX export, appearance/animation) |
| `katip tani` / `katip durum` | Runs environment diagnostics (Retraction Watch cache, 5 YAML profiles, CSL XML, Python/preview deps) or shows current setup summary |
| `katip model <liste\|giris\|cikis\|sec\|katman\|yardim>` | Manages provider credentials (OAuth / API key), default research model, and service tier |
| `katip arastirma <liste\|durum\|kontrol\|kanal_durum\|kanit\|asama\|revize\|teslim>` | Deterministic stage-gated research engine CLI (no model calls): inspects runs/receipts/digests, commits stages, opens revisions, and publishes reports + optional DOCX |
| `katip kaynak <ice-aktar\|liste\|coz\|dogrula>` | Manages `outputs/.library/references.json`, resolves `[@citekey]` with offline CSL (`apa`, `isnad`, `ieee`, `numeric`, `vancouver`), and verifies DOI/hallucination/ISSN integrity |
| `katip tez <baslat\|birlestir\|durum>` | Creates (`--oneri`/`--literatur` seed transfer, upfront `--profil` validation), inspects, and assembles multi-chapter theses under `outputs/.tez/<slug>/` |
| `katip docx <durum\|profiller\|ayarla\|uret>` | Exports `kaeu` (default), `yok-tez`, `dergipark`, `both`, or `all` `.docx` files with built-in/custom YAML profiles (`--rapor`, `--tez`, `--on-kontrol`, `--kor-hakem`, `--dogrula`, `--kati`) |
| `katip ara <durum\|ayarla\|temizle>` | Manages the Pi web-search provider and credentials |
| `katip paketler <liste\|kur\|kaldir>` | Lists, installs, or removes core and optional Pi packages |
| `katip guncelle [paket]` | Updates installed optional Pi packages |
| `katip alpha <login\|logout\|status\|search\|get\|ask\|code\|annotate>` | Delegates to the bundled alphaXiv CLI |

### 15 Research &amp; Writing Workflow `/` Commands

Available inside a session as `/<command>` or directly from your terminal as `katip <command>`:

| Workflow | Output Path | Purpose |
| :--- | :--- | :--- |
| `/arastir <konu>` | `outputs/<slug>-hizli.md` | Fast 20-channel scan, deterministic ranking, 3–6 full-text reads, matrix &amp; synthesis |
| `/derinarastir <konu>` | `outputs/<slug>.md` | Multi-round parallel research (`researcher`, `verifier`, `reviewer`), provenance &amp; auto-DOCX |
| `/literatur <konu> [kip:...]` | `outputs/<slug>.md` | 6-mode literature review (`konu`, `hizli`, `kapsam`, `sistemli`, `kulliyat`, `guncelle`) with PRISMA 2020, RoB2 &amp; GRADE gates |
| `/oneri <konu>` | `outputs/<slug>-oneri.md` | 11-section thesis/research proposal with Ethics &amp; KVKK checklist (seedable into `/tez`) |
| `/tez <konu-veya-slug>` | `outputs/.tez/<slug>/` | Multi-chapter thesis workspace &amp; writing; also supports deterministic `/tez panel\|baslat\|durum\|birlestir\|yardim` |
| `/scrape <konu>` | `outputs/<slug>-scrape.*` | Multi-channel discovery + bulk DOI matrix exporting Markdown, `.bib`, `.json` (CSL-JSON), and `.csv` |
| `/incele <belge>` | `outputs/<slug>-review.md` | Structured adversarial review with `FATAL`/`MAJOR`/`MINOR` findings and revision plan |
| `/denetle <makale-veya-depo>` | `outputs/<slug>-audit.md` | Paper-vs-code claim audit using confined local `read` receipts and `.claims.validated.json` |
| `/tekrarla <makale>` | `outputs/<slug>-reproduction.md` | Reproduction plan (`outputs/.plans/<slug>-reproduction-plan.md`) + approved execution |
| `/tarif <gorev-veya-makale>` | `outputs/<slug>-recipe.md` | Evidence-backed ML training recipe ranking with Hugging Face dataset schema verification |
| `/karsilastir <konu>` | `outputs/<slug>-comparison.md` | Multi-source comparison matrix (consensus, disagreements, confidence, Mermaid diagrams) |
| `/taslak <konu>` | `papers/<slug>.md` | Academic manuscript draft synthesized from workspace evidence, notes, and experiment logs |
| `/deney <fikir>` | `autoresearch.jsonl` | Bounded hypothesis-test loop logging `baseline`/`keep`/`discard`/`crash` metric deltas |
| `/ozetle <kaynak>` | `outputs/<slug>-summary.md` | Windowed paper/PDF/arXiv-HTML summarizer (`--window-size`, `--overlap`, tiered reading) |
| `/gunluk [konu-veya-not]` | `notes/session-logs/*.md` | Persistent chronological session log preserving findings, open questions &amp; next commands |

<details>
  <summary><strong>14 In-Session Extension <code>/</code> Commands, First-Class Pi Tools &amp; Common Flags</strong></summary>

  <br />

  | Extension Command | Purpose |
  | :--- | :--- |
  | `/yardim [--tumu]` | Opens the grouped interactive command picker (`--tumu` includes hidden Pi/alias commands) |
  | `/kisayollar` | Displays the Turkish keyboard shortcut reference card |
  | `/oturum-ozeti` | Shows session artifacts, tool counts, live input/output/`cacheRead`/`cacheWrite` tokens &amp; cost |
  | `/baslat` | Initializes `AGENTS.md` and session-log folders for a research workspace |
  | `/ciktilar` | Interactive artifact browser with preview, system open &amp; context-aware handoff actions |
  | `/sonraki [1-5\|kapat]` | Triggers or dismisses deterministic Next-Steps bar suggestions (`Alt+1..5`) |
  | `/hizmet-katmani` | Displays or changes the model provider's service tier |
  | `/araclar [filtre]` | Lists and inspects all registered research tools (15 KATIP `[eklenti]` + 7 external tools) |
  | `/kurulum` | Opens the interactive configuration flow inside a running session |
  | `/arama [kaynak] [--sayfa <no>] [--oku <n>] [--kaydet] [sorgu]` | Interactive 38-source paginated search with multi-select save to `references.json` |
  | `/arastirma [panel] \| <liste\|durum\|kontrol\|kanal_durum> [slug]` | Model-free research run &amp; receipt inspector overlay |
  | `/kaynak [panel] \| <liste\|ice-aktar\|coz\|dogrula> ...` | Two-column interactive library explorer and model-free CSL/DOI verifier |
  | `/docx <slug\|ayar> ...` | Live DOCX export (with 5-style citation preview &amp; auto-discovery across 12 output types) |
  | `/docx-ayar [...]` | Backward-compatible alias for `/docx ayar` (hidden from default `/` autocomplete) |

  - **First-class Pi tools (15 KATIP `[eklenti]` tools):** `katip_science_database_search`, `katip_kesif_yurut`, `katip_kimlik_uzlastir`, `katip_kaynak_tara`, `katip_arastirma`, `katip_kaynak`, `katip_tez`, `katip_docx_kaeu`, `katip_docx_yok_tez`, `katip_docx_dergipark`, `hf_dataset_info`, `hf_repo_files`, `hf_repo_read_file`, `alpha_annotate_paper`, `alpha_list_annotations` — alongside `subagent` (`researcher`, `reviewer`, `verifier`), `web_search`, `fetch_content`, `get_search_content`, `document_parse`, `document_search`, `document_screenshot`.
  - **Common CLI flags:** `--model <provider/model>`, `--thinking <off|minimal|low|medium|high|xhigh|max>`, `--devam <slug>`, `--export <session.jsonl> [out.html]`, `--cwd <path>`, `--tui-mode <fullscreen|regular>`, `--no-splash`, `--no-anim`, `-p` / `--prompt "<text>"`, `-c` / `--continue`, `-r` / `--resume`.
</details>

---

## Keyboard Shortcuts

Available inside the interactive KATIP TUI (run `/kisayollar` anytime). On macOS, use `Option` (`⌥`) in place of `Alt`.

| Shortcut | Category | Action |
| :---: | :--- | :--- |
| `Alt+1` – `Alt+5` | Quick Access | Execute action 1–5 from the **Next Steps** bar (`/sonraki`) |
| `Alt+H` | Quick Access | Insert `/yardim` command guide into the editor |
| `Alt+O` | Quick Access | Insert `/ciktilar` artifact action hub into the editor |
| `Alt+R` | Quick Access | Insert `/arastirma` run inspector panel into the editor |
| `Alt+K` | Quick Access | Insert `/kaynak` reference library panel into the editor |
| `Alt+Enter` / `Ctrl+J` | Editor | Insert a newline in the prompt editor |
| `Shift+Enter` | Editor | Queue a follow-up message while the agent is running |
| `Tab` | Editor | Autocomplete slash commands, modes, flags, slugs, or file paths |
| `Enter` / `Esc` | Editor | Submit prompt / confirm selection · Cancel active operation or close overlay |
| `Ctrl+O` / `Ctrl+T` | View | Expand/collapse tool &amp; report cards · Toggle model thinking display |

---

## Troubleshooting

<details>
  <summary><strong>Node.js version mismatch (<code>Node &gt;= 22.22.0 required</code>)</strong></summary>

  KATIP requires **Node.js `>=22.22.0`** (ESM / `NodeNext`). The recommended LTS version is pinned in [.nvmrc](.nvmrc) (`24.21.0`). Check with `node -v` and switch via `nvm use` (macOS/Linux) or `nvm-windows` / official installer.
</details>

<details>
  <summary><strong>Windows: shell commands fail or <code>bash</code> not found</strong></summary>

  Pi's shell tools require **Git Bash** on Windows. Install [Git for Windows](https://git-scm.com/downloads/win) with default PATH integration and verify using `katip tani`. Note that Windows' built-in Microsoft Store `python3` alias (exit code `49`) is not a real Python interpreter — install Python 3 from python.org or use `python` / `py -3`.
</details>

<details>
  <summary><strong>Optional DergiPark DOCX or PRISMA 2020 PNG skipped</strong></summary>

  `kaeu` and `yok-tez` exports work out of the box in pure Node.js. If `dergipark` reports missing Python packages, install:
  ```bash
  pip install python-docx lxml matplotlib
  ```
  Then confirm status with `katip docx durum` and `katip tani`.
</details>

<details>
  <summary><strong>API rate limits (HTTP 429) or gated Hugging Face datasets (HTTP 401/403)</strong></summary>

  KATIP applies exponential backoff and OpenAlex/DataCite fallbacks automatically. For heavy literature reviews or `/scrape` runs, add free polite-pool keys to `~/.katip/.env`: `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `NCBI_API_KEY`, `CORE_API_KEY`, `CROSSREF_MAILTO`, and `UNPAYWALL_EMAIL`. For gated Hugging Face datasets (e.g. CheXpert), set `HF_TOKEN` and accept the dataset terms on Hugging Face.
</details>

<details>
  <summary><strong><code>dimensions</code> or <code>unpaywall</code> marked <code>blocked</code></strong></summary>

  `unpaywall` requires `UNPAYWALL_EMAIL` in your shell or `~/.katip/.env`. `dimensions` DOI impact metrics work keyless, while topic/text search via Dimensions DSL v2 requires `DIMENSIONS_API_KEY`. `lens` requires `LENS_API_KEY`. See [.env.example](.env.example).
</details>

---

## Project Structure &amp; Development

<details>
  <summary><strong>Directory layout (<code>src/</code>, <code>extensions/</code>, 15 prompts, 15 skills, 3 subagents)</strong></summary>

  <br />

  ```text
  katip/
  ├── bin/katip.js                 # CLI entrypoint (Node/Pi checks → dist/index.js)
  ├── src/                         # CLI, setup wizard, model runtime, Pi bridge & DOCX core
  ├── extensions/                  # 2 Pi extensions: research-tools/ (38 sources) & docx-export/
  ├── scripts/                     # Build/install/check scripts & deterministic research engine (.mjs)
  ├── prompts/                     # 15 workflow prompt templates (/arastir .. /gunluk)
  ├── skills/                      # 15 bundled skill definitions (SKILL.md)
  ├── .katip/                      # SYSTEM.md, 3 subagents (researcher, reviewer, verifier), themes
  ├── metadata/                    # Command catalog (commands.mjs) & 5 built-in DOCX YAML profiles
  ├── assets/                      # Hero banner (banner.jpg) & 12 dark/light SVG diagrams
  ├── docs/                        # Extended DOCX export documentation
  ├── tests/                       # Unit & integration test suite (node:test, 1,864 tests / 110 suites)
  └── outputs/ papers/ notes/      # Generated workspace artifacts (gitignored)
  ```
</details>

`dist/` is compiled output and must never be edited by hand. After changing code, run:

```bash
npm run dev                        # Run directly from TypeScript source
npm run build                      # Compile src/ to dist/ and bundle extensions into dist/extensions/
npm run typecheck                  # Strict TypeScript check (tsc --noEmit)
npm test                           # Full unit & integration test suite (node:test)
npm run architecture:check         # Verify module boundaries & <= 1,200-line file limit
node scripts/check-pi-rpc.mjs      # Smoke-test Pi RPC extension & command loading
npm pack --dry-run                 # Preview npm tarball contents & 2 MiB release budget
```

### Documentation

| Document | Contents |
| :--- | :--- |
| [README.md](README.md) | Default Turkish README (Türkçe ana sayfa) |
| [REHBER-TR.md](REHBER-TR.md) | Comprehensive Turkish manual: providers, 38 sources, SciDB mirrors &amp; `~/.katip` setup |
| [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) | KAEÜ, YÖK Tez &amp; DergiPark DOCX export guide (YAML profiles, CSL, `SEQ`/`REF`, preflight) |
| [RELEASES.md](RELEASES.md) | Full release notes and changelog history |
| [AGENTS.md](AGENTS.md) | Repository agent contract, provenance rules, and SemVer release policy |
| [.env.example](.env.example) | Complete environment variable template |

---

## License

[MIT](LICENSE) © [hypsunk](https://github.com/hypsunk) · `https://github.com/hypsunk/katip` · `@hypsunk/katip` · `v1.0.8`
