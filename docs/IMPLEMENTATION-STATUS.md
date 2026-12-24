# Implementation status

## Resume here

- **Milestone:** Phase 0 complete; partial Phase 2 security hardening committed. Storage-plugin foundations and mounted-SMB implementation are now added, including prerequisite additive Phase 1 schema/configuration work. Full Phase 1, Phase 2, Phase 3 live acceptance and public-readiness gates are not complete.
- **Implementation baseline:** `35b185f`; initial source baseline `160194f` on `main`.
- **Recorded:** 2026-12-24.
- **Next task:** Arrange authorized live SMB3/browser acceptance. Opaque-share migration still requires approval; remaining Phase 1 migration/backup/Docker tooling and public-release work remain separately gated. The requested one-click note-text Copy button is implemented and tested after the SMB milestone.
- Production uploads, database, credentials and share flags were not opened or modified. Additive storage migration 1 was exercised only on disposable fixtures; no production migration, dependency upgrade, license change, image publication or deployment performed.
- Implementation commits `35b185f` and `3fe3d1c` were pushed to `origin/main` after the owner's explicit authorization.
- Local planning/progress documents are kept in the ignored `local-planning/` directory and are not part of implementation commits.

## One-click note-text copying

Implemented after committing SMB as `4ef96af`, preserving the owner's requested order:

- A visible **Copy** button beside each text note copies the full stored plain text/Markdown with line breaks and Unicode, not the truncated preview, HTML or share URL. No note mutation, API write or sharing change occurs.
- Clipboard API is preferred; the existing HTTP-LAN selection fallback is shared with link copying. Fallback temporary text is always removed and keyboard focus restored. Clipboard denial/failure shows a manual-copy instruction, never false success.
- Buttons show copying/success feedback, prevent overlapping copies, and reset success after two seconds; timers are cleaned up on component destruction. Note actions wrap on narrow screens with larger touch targets.
- Five new Angular tests verify the actual button click/full text, missing Clipboard API, denied permission fallback, complete failure cleanup, overlap prevention and feedback reset.
- `npm test`: **32 Angular tests and 23 Node tests passed**. `npm run build` and `git diff --check`: **passed**, with the same existing NG8102 template warnings. Runtime/dependencies/schema unchanged by this UI follow-up. Actual mobile/browser clipboard permissions remain a manual acceptance check.
- Documentation consulted: https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/writeText and https://developer.mozilla.org/en-US/docs/Web/API/Document/execCommand . The deprecated selection API is retained only as a best-effort fallback for the app's existing HTTP LAN usage; HTTPS is recommended.

## Storage plugins and mounted SMB milestone

The owner approved a small trusted server-side storage-plugin system and requested SMB next, including the necessary foundations rather than the whole original Phase 1. The ignored local plan was updated before implementation.

### Implemented

- Versioned storage-plugin registry with statically registered factories, capability discovery, built-in local storage and `plugins/smb/`. No arbitrary code/module installation, browser-supplied roots or in-app SMB credentials.
- Shared streaming filesystem contract: health/list/stat, upload/download, delete, rename/move, cancellation, safe duplicate suffixes and typed failures. Current folder/ZIP compatibility uses a declared filesystem-lease capability; future object plugins must add opaque-key-aware services, not pretend objects are host paths.
- Operator `SMB_MOUNTS_FILE` plus exact `ALLOWED_STORAGE_ROOTS` validation. SMB roots cannot overlap metadata/local uploads/one another. Linux mount source, SMB3 dialect, filesystem bind root, read-only flags, descriptor mount ID and post-open mount-table verification are enforced. Directory FDs pin the actual filesystem across mount-point replacement, never an underlying local fallback folder.
- Health probes run in bounded, credential-free child processes; duplicate probes are suppressed, and remote leases/transfers are limited to two per process. Kernel-blocked CIFS calls are not fully cancellable; operator timeout/mount policy still matters.
- SMB uses exclusive streamed/fsynced copies instead of unsupported hard links, with hidden recovery markers guarding non-atomic publication. Incomplete publications cannot be downloaded as complete; pending folders reject reconciliation rather than dropping metadata. No destructive automatic repair.
- Additive **schema migration 1**: `schema_migrations`, `storage_providers`, `storage_files` with stable provider-scoped IDs, and `storage_operations`. Existing local file rows are backfilled and retained compatibly. Rename/move preserve file IDs; identical names across providers stay separate. Legacy auth, notes, links, sessions, state and shares remain.
- Request journal records uncertain/interrupted operations for review. Failed deletion does not remove metadata unless the byte deletion completed. SQL/filesystem operations are not a distributed transaction; interrupted state remains visible rather than claiming automatic recovery.
- Optional local `DATA_DIR` / `--data-dir`, matching password-CLI support and network-filesystem checks. Existing upload-root metadata remains the default. Selecting an empty new metadata directory while legacy data exists is refused; no migration/copy/overwrite occurs implicitly. Bootstrap secrets must remain outside both roots.
- Authenticated generic `/api/storage` settings: labels, enabled state, health, read/write connection test, default upload destination and review count. No NAS paths/sources/credentials in its response; the older local-path settings endpoint remains compatible.
- Provider-aware file APIs, image/raw-share access, ZIP and folder operations. Legacy omitted-provider reads/shares still resolve to local; omitted-provider uploads use the stored default. The UI explicitly pins local uploads too. Changing default never moves existing bytes; cross-provider moves are rejected. NAS share flags can be inspected/revoked from cached metadata during an outage; new file publication does not inherit stale path-share flags.
- Angular destination picker and generic provider settings, unavailable/disabled states, queued-upload safeguards and provider-aware persisted browsing state. Existing note/auth UI remains. Nested folder state/move validation was corrected as part of provider routing.
- Setup, Windows/NAS permission, Linux CIFS, container-bind, recovery and capability documentation in `plugins/smb/README.md`, `storage/README.md` and the root README; placeholder-only sample mount configuration.

### Verification and remaining gate

- Shared local/SMB contract tests use real disposable files with injected synthetic mount metadata, never a production verification bypass.
- Tests cover CRUD/streaming, duplicates/conflicts, folders, symlinks/traversal, cancellation/size limits, source/dialect/bind-root/mount-ID mismatch, read-only mounts, mount-point replacement, interruption guards, quota/permission error mapping and concurrency bounds.
- Metadata tests verify legacy data/auth/session/share retention, provider-scoped stable IDs across rename/move/restart, persisted labels/enabled/default state, no outage-driven metadata deletion, interrupted-operation review and provider-retarget rejection.
- HTTP tests verify private/forced-password-gated settings, sanitized responses, unavailable-default upload refusal without local writes, functioning local files/notes during NAS outage, safe configuration updates and the empty-DATA_DIR safeguard.
- `npm test`: **27 Angular tests and 23 Node tests passed** (including three nested compatibility tests). `npm run build`: **passed**, with the two pre-existing NG8102 warnings. `npm audit --omit=dev`: **0 reported findings**. `git diff --check`: **passed**. Runtime: Node `24.22.1`, npm `12.2.3`. No new dependencies or lockfile changes.
- Production configuration variables are explicitly stripped from test child environments, preventing accidental use of real DATA_DIR or NAS settings.
- **Not performed:** real SMB3 NAS byte-level acceptance, live disconnect/reconnect, actual NAS quota/ACL failures, Windows application-host verification, Docker image/persistence or a browser/mobile walkthrough. Therefore the full Phase 3 acceptance gate remains pending, not passed. Docker, verified migration/backup tooling and MySQL/cloud plugins are not implemented by this milestone.

## Security hardening implemented after Phase 0

The owner explicitly requested security work next, changing the original phase order. This is not a claim that every Phase 2 checkbox or the Phase 1 prerequisites have passed.

### Changes

- Removed new-install default credentials. `ADMIN_PASSWORD_FILE` must contain a 12–1024 character one-line password and resolve outside the upload root. It is consulted only for initialization; existing credentials are preserved even if the original secret mount is gone. The interactive password CLI can also securely initialize an instance. HTTPS mode refuses a legacy default password.
- Password updates and session revocation are one SQLite transaction. In-app changes rotate the current cookie, invalidate all previous sessions and require the current password after forced setup. Password CLI resets revoke sessions and are observed by a running server without restarting it. Expected-credential checks inside write transactions reject stale in-flight logins/password changes after a concurrent reset. Existing session token format and 12-hour expiry remain compatible.
- Added exact Origin checking and cross-site Fetch Metadata rejection before all mutations. Auth POSTs require JSON, including logout, preventing form/plain-text login CSRF. Other mutation routes retain the custom-header defense. CLI requests without Origin remain supported; no permissive CORS added. Auth JSON bodies are bounded at 16 KiB; invalid/null/array bodies are rejected.
- Added validated HTTPS/proxy policy: HTTPS canonical origin, explicit peer IP allowlist, no wildcard/CIDR trust, and exact single `X-Forwarded-Proto: https` only from trusted peers. Secure cookies and HSTS in HTTPS mode; direct HTTP is rejected. Forwarded Host/client-IP headers do not control identity or origin. The configured public Host joins the explicit existing host allowlist.
- Bounded login-failure memory to 1,024 peer entries with expiry and five-failure lockouts. Added 100 attempts/minute process-wide ceiling and Retry-After. Limits use socket peers, never spoofable forwarded client IPs; reverse proxies aggregate their clients and need their own abuse controls.
- Moved URL parsing/decoding behind error handling; malformed paths return 400 without taking down the process. JSON body parsing rejects non-object payloads.
- Checked every download/image/share parent folder for symlinks, not just the final entry. Streams open with no-follow flags and downloads/previews use a checked descriptor, preventing final-link replacement between checking and reading on supporting platforms. Shared image HTML now points to a separately reauthorized streaming response on the same legacy share path (`raw=1`), instead of reading/base64-embedding an entire upload. Revocation applies to the raw endpoint too.
- Added `PUBLIC_SHARING_ENABLED=false`: existing links become private, API reports effective disabled state, and attempts to enable public access fail. Stored flags are retained for explicit operator re-enablement. Default remains compatible with existing installations; no links were invalidated or made public by this implementation.
- Added CSP, no-sniff, no-store, anti-framing, referrer and permissions headers; retained sandboxed image responses and attachment downloads. Inline styles remain allowed for Angular bindings; inline/eval scripts are not. Angular sanitization remains enabled.
- Set explicit HTTP header/body/idle/keep-alive limits and bounded header size. Added `/healthz` with a database probe and only `{ok:true}` output; Host/HTTPS policy still applies. File-stream errors/client disconnects clean up streams.
- Ignored `.env` variants and secret files (not example templates), corrected README/privacy/footer statements, documented secure bootstrap, safe upgrades and proxy settings, and limited development-origin defaults to the dev launcher.

### Verification

Executed on Node `24.22.1` / npm `12.2.3`, only with synthetic disposable fixtures:

- `node --test server.test.mjs security.test.mjs`: **12 passed**, including the 3 existing nested compatibility subtests.
- `npm test`: **22 Angular tests passed; 12 Node tests passed**.
- `npm run build`: **passed**, with the same two pre-existing NG8102 template warnings.
- `git diff --check`: **passed** after changes.
- `npm audit --omit=dev`: **passed, 0 reported production-dependency vulnerabilities** (not a security certification).

Negative tests cover missing/weak/in-upload bootstrap secrets, existing-credential preservation, expired sessions, current-password checks, multiple-session revocation/rotation, online reset, wrong origin/Fetch Metadata/content type, malformed/null/oversized auth input, private API authorization, malformed paths, bad Host, spoofed forwarding headers, HTTPS/proxy failures, Secure/HSTS/logout cookies, concurrent login throttling, stale-credential write rejection, parent/leaf symlinks, encoded traversal, declared oversized uploads, sandbox headers, escaped shared-note active content, global sharing policy and raw-image revocation. Existing file/ZIP/folder/notes/settings/state/restart regressions still pass. No runtime/dependency version changes were made.

Official documentation consulted: Node 24 HTTP timeout/header APIs and filesystem no-follow/descriptor stream APIs, Angular sanitization/CSP guidance, and MDN cookie attributes. References: https://nodejs.org/docs/latest-v24.x/api/http.html ; https://nodejs.org/docs/latest-v24.x/api/fs.html ; https://angular.dev/best-practices/security ; https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Set-Cookie/SameSite . No new dependency selected.

### Still open / deliberately not claimed

- Predictable legacy share links and lack of expiry remain. Replacing them needs owner approval and an explicit compatibility/migration policy; do not label these links secret capabilities.
- Metadata still lives inside upload storage. Dot names remain blocked, but arbitrary non-dot files placed there are ordinary user content. Settings still exposes server paths to the authenticated single admin. Separate directories and backup/restore await Phase 1.
- Filesystem checks are not a sandbox against a hostile local process concurrently replacing parent directories or adding hard links. Keep the upload tree private to the operator/service. Windows behavior is untested. No public browser/proxy deployment or automated CSP browser enforcement test performed; proxy tests use synthetic local HTTP requests.
- Login limits are process-local and reset at restart; scrypt/SQLite are synchronous. No distributed limits or load/concurrency hardening certification. Request timeouts can interrupt very slow uploads.
- Dependency advisories from Phase 0 remain unremediated; no blanket audit fix or major framework upgrade. Docker daemon access is still unavailable; no image/deployment or restore gate verified.
- Opaque-share expiry/revocation migration, full MIME sniffing, broader active-content/browser testing, encrypted backup/provider secrets, data-layout work, operations/recovery and independent security review remain future work. This is **not yet an internet-ready release**.

## Historical Phase 0 findings

The remaining sections record the original baseline before hardening; the current changes and open risks above supersede their security findings.

## Inspection and differences from the plan

Inspected tracked tree, hidden configuration, branch/status, lockfile, Node server and database/auth modules, password and dev scripts, Angular API/component/template and tests. No applicable `AGENTS.md` found in the repository. No existing implementation status, CI workflow, Dockerfile, Compose configuration, provider adapters, migration framework, or license file found in the source tree.

The planned architecture matches current code: Angular 21.2 and a native Node HTTP ES-module server, synchronous built-in SQLite, and filesystem uploads. Existing SQLite/auth/notes must be retained, not rebuilt. Settings is already a separate UI page with folder sizes and storage paths, not just the older modal described in README. It has no provider-management functionality.

### Runtime compatibility

| Item | Observed |
| --- | --- |
| Executed Node / npm | `v24.22.1` / `12.2.3` |
| Locked Angular core / CLI / build | `21.2.26` / `21.2.30` / `21.2.30` |
| Locked TypeScript / RxJS | `5.9.3` / `7.8.2` |
| Locked jsdom / Vitest | `28.1.0` / `4.1.12` |
| Lockfile | v3; install left it unchanged |
| Declared Node minimum | `package.json`: `>=22.5`; lockfile root: stale `>=20` |

The documented Node 22.5 minimum is insufficient. Angular 21 requires `^20.19.0 || ^22.12.0 || ^24.0.0`; built-in `node:sqlite` additionally rules out Node 20. SQLite was added in 22.5 and stopped requiring `--experimental-sqlite` in 22.13. Current scripts do not pass that flag. Use the tested Node 24 release for baseline reproduction; synchronize engine declarations and README in Phase 1. No claim of testing Node 22 or other runtimes.

Official documentation checked (not a dependency or API change):

- https://angular.dev/reference/versions — Angular 21, TypeScript and Node compatibility.
- https://nodejs.org/api/sqlite.html — SQLite history; `sqlite.backup` available since 22.16/23.8. Before implementation, consult version-specific Node 24 documentation rather than assuming every API in current docs exists in the selected runtime.
- https://nodejs.org/api/zlib.html — existing ZIP implementation's `crc32` introduced in 20.15/22.2.

Docker CLI `29.10.2` is installed, but access to `/var/run/docker.sock` is denied. No image build, container persistence, backup/restore, or Docker gate has been verified. Do not change socket permissions or host configuration implicitly.

## Baseline commands and actual results

Executed from the repository on the runtime above:

| Command | Result |
| --- | --- |
| `npm ci` | Passed; 466 packages installed, 467 audited; no lockfile change. npm blocked install scripts for `@parcel/watcher`, `esbuild`, `lmdb`, `msgpackr-extract`; tests/build still worked using installed platform packages. No blanket script approval performed. |
| `npm test` before edits | Passed: 22 Angular tests in 2 files; 2 backend tests. An ignored frontend build already existed. |
| `npm run build` before edits | Passed; output `dist/naphou`. |
| `npm test` after compatibility coverage | Passed: 22 Angular tests; 5 Node tests including 3 nested compatibility subtests. |
| `npm run build` after edits | Passed; initial bundle 234.62 kB, estimated transfer 62.74 kB. |
| `git diff --check` | Passed after test edits. |
| `npm audit --json` | Exit 1: 21 reported findings (1 low, 12 moderate, 5 high, 3 critical), all in development dependency paths. |
| `npm audit --omit=dev` | Passed: 0 reported vulnerabilities. This does not establish application security. |
| `docker version --format '{{.Client.Version}} {{if .Server}}{{.Server.Version}}{{end}}'` | Exit 1: daemon socket permission denied; CLI version available only. |

Both Angular commands emit existing NG8102 warnings at `src/app/dropfiles.html:64` and `:68` (indexed folder-size nullish defaults). Not treated as failures or silently fixed during baseline work.

Audit includes critical findings attributed to `@angular/build`, `vite`, and `cross-spawn`, and high findings in the build/tool chain. Some suggested fixes require a major Angular upgrade; no `npm audit fix --force` or dependency upgrade attempted. Assess advisories and supported fixes separately; keep development servers private. Counts are a dated snapshot, not a permanent guarantee.

One new characterization assertion initially expected HTTP 400 for a wrong nonempty folder-deletion phrase. Actual behavior is HTTP 200 with a renewed `requiresConfirmation` prompt, without deletion. The test now records that existing behavior; no server change was made to force the initial assumption.

### Reproduce safely

On a clean checkout, build **before** backend integration tests, because `server.mjs` requires `dist/naphou/browser/index.html`:

```sh
npm ci
npm run build
npm test
```

`server.test.mjs` spawns the actual server using `process.execPath`, `--bind 127.0.0.1 --port 0 --folder <OS temp>/data`. Fixtures use synthetic passwords, `example.test` URLs, generated note text, small text bytes, and an embedded one-pixel PNG. Tests terminate their children and remove their own temporary directories. The restart test now avoids waiting on an already-exited child during teardown.

Do not use plain `npm start`, `npm run dev`, or the password CLI for baseline testing: their defaults point at the real ignored `saved-files/` folder.

## API compatibility baseline

All mutations below except auth require `X-Dropfiles-Upload: 1`. Private API calls require a session and completion of first-login password change; direct unauthenticated image/download requests redirect to login instead of returning JSON 401.

| Area | Existing routes and verified behavior |
| --- | --- |
| Frontend/auth | `GET /` serves Angular; `GET /api/auth/status`; `POST /api/auth/login`, `/logout`, `/change-password`. Default login requires a new password before private APIs work. Logout invalidates that session. Changed credentials survive restart; old default password fails. |
| Files | `POST /api/files?name=...&folder=...` accepts raw bytes with a content length; duplicate gets ` (1)` suffix. `GET /api/images` returns all files/images and root folders; pagination is client-side (20/page), not server pagination. `GET /api/image`, `/api/download` preserve PNG bytes and attachment behavior. |
| Rename/move/delete | `POST /api/rename` preserves bytes, returns 409 without replacing an occupied name; `/api/group` moves into a new folder; `/api/delete` returns `{moved, failed}` even though it deletes. Preserve that response shape until deliberate API versioning. |
| Folders | `GET/POST /api/folders`, `GET /api/folder-sizes`, `POST /api/folder-delete`; nested creation/upload/download and byte counts verified. Duplicate creation returns 409. Nonempty recursive deletion requires the exact phrase; wrong phrase prompts again; successful deletion removes indexed descendants. |
| ZIP | `POST /api/download-zip` streams a ZIP; existing tests check local/central archive markers, entry count, names and fixture bytes. Not independently extracted by another ZIP reader in this milestone. |
| Notes/links | `GET/POST /api/links` and alias `/api/notes` operate on the combined collection. URL create/update/delete and invalid-scheme rejection; note create/update/delete; blank and 4,001-character rejection; exactly 4,000 accepted. |
| Sharing | `GET/POST /api/share` toggles canonical path keys. `/share/image`, `/share/file`, `/share/note`, `/share/link` are public only when enabled. File/image/note access and note/image revocation tested; enabled note sharing persists over restart. Link-specific public rendering is source-inspected, not separately exercised. |
| State/settings | `GET/PUT /api/state` persists shared tab/folder/view; invalid tab rejected. `GET /api/settings` exposes upload/database paths to the admin. Session, state, links, notes/IDs, shares and file bytes verified across restart. |
| Internal names | Dot-prefixed database, WAL, SHM and temporary names rejected by upload/download/ZIP routes; dot entries absent from listing. This is not an audit of arbitrary non-dot secrets placed in upload storage. |
| Host policy | Requests with an unconfigured Host return 403. Container wildcard bind is currently rejected, so Docker requires an intentional config/host-policy change. |

Known source-level functional limits: nested folder names work in folder creation/listing/upload, but `/api/state` and `/api/group` still use single-segment validation for saved/moved folder paths. Preserve baseline knowledge and cover deliberate fixes rather than accidentally losing nested navigation in the adapter refactor.

## Data inventory and migration status

**Schema migration number: none.** No `schema_migrations` table or numbered migrations exist. Phase 0 does not apply any migration.

Source-defined tables and keys:

- `auth`: singleton `id=1`, scrypt salt/hash and first-change flag.
- `sessions`: SHA-256 token hash key and numeric expiry; 12-hour lifetime.
- `links`: URL primary key; `notes`: autoincrement integer ID.
- `files`: composite `(folder, name)` key, size/image and timestamps; no stable file/provider ID yet.
- `shares`: canonical path key and creation timestamp; no random token/expiry/target ID.
- `app_state` and `app_metadata`: keyed JSON values with timestamps.

File contents stay on disk. Filesystem listing reconciles each folder's SQLite index; not every pre-existing file is necessarily indexed until visited. Logical file locations are upload-root-relative folder plus basename. Share keys encode the folder/name, integer note ID, or URL, not opaque IDs. Rename/move/delete code revokes old file share keys.

Directory-entry inventory found ignored local uploads, `.dropfiles-data.sqlite`, `.dropfiles-links.json`, and `.naphou-auth.json.migrated`. **Legacy JSON really does exist**, contrary to treating its necessity as purely hypothetical. Current source has no JSON import code. Its format, freshness and relationship to SQLite are unverified: production database, credential records, note/link contents, and uploaded bytes were not opened, copied, or changed. No personal filenames or contents are recorded here. A controlled, owner-approved inventory/backup is needed before choosing any importer; never infer the JSON should overwrite SQLite or that it is safely disposable.

## Security and operational risks (not internet-ready)

Source inspection unless explicitly identified as a tested behavior above:

1. Publicly known initial password; no secret-file bootstrap. Password changes update the record without revoking other sessions or requiring the old password. Password CLI requires restart to refresh the in-memory credential record.
2. Secure cookies depend only on the encrypted Node socket; no explicit TLS/proxy policy. HttpOnly/SameSite=Strict/12-hour expiry already exist and must remain.
3. Custom headers protect most mutations, but auth mutations lack Origin/CSRF validation. Login failure map is unbounded across IPs and not shared across restarts; scrypt runs synchronously.
4. Public shares are predictable paths, unexpired, without global disable. Do not replace or invalidate existing owner links without approval.
5. File download/image/share paths validate syntax and reject a symlink final file, but do not walk/check parent folders as upload/ZIP paths do. Parent-symlink containment and filesystem races need negative tests and hardening.
6. `decodeURIComponent(url.pathname)` runs before the route's try/catch. Malformed percent encodings may produce an unhandled rejection. Not sent to any production server.
7. Database/sidecar/temp dot names are hidden/rejected, but upload and metadata roots are still mixed. Arbitrary non-dot secrets/logs placed there are normal files. Settings returns absolute host paths. `.gitignore` lacks a general `.env` exclusion.
8. Image MIME is extension-based, including SVG; direct images have CSP sandboxing, but active-content/MIME and Markdown XSS defenses need dedicated negative tests. Shared image pages read entire files and embed base64 rather than streaming.
9. No readiness/liveness routes, application-specific request-timeout policy, full security-header policy, operation journal or cross-filesystem/database recovery. Filesystem success followed by DB failure can leave orphaned or inconsistent state; failed folder reads must not become destructive reconciliation.
10. No backup/restore tooling, Docker persistence verification, CI, or explicit license. Local-host deployment, reverse proxy, HTTPS, Hostinger capabilities and actual external reachability are unknown; no live deployment inspected or changed.
11. README says every visitor sees uploads and anyone who reaches the server can manage them; auth actually gates private APIs. UI footer incorrectly implies all shared content needs sign-in, while enabled public shares intentionally do not. Correct these statements during hardening/documentation.

Full auth-expiry/rate-limit/CSRF, symlink/encoded-path, active-content, maximum-size upload/cancellation, independent ZIP extraction, browser/mobile walkthrough, migration, SMB/MySQL/cloud, image build and restore gates are **not** claimed passed. They remain phase-specific work, not reasons to mark the application production-ready.

## Proposed smallest safe Phase 1 sequence

1. **Configuration-only slice:** add a tested config module with CLI > environment > legacy defaults; validate bind/port/upload-size and SQLite-only selection (reject unsupported backends, never fall back). Synchronize Node engine metadata/README with tested compatibility. Keep existing no-env `--folder` behavior and in-place database selection. Do not silently move the existing database. Add placeholder-only config documentation and ignore secret files.
2. **Opt-in layout slice:** support explicit local `DATA_DIR`/`SQLITE_PATH` outside `UPLOAD_DIR`, including the password CLI. Add a stopped-app migration command with dry run, exclusive destination creation, consistent SQLite copy, integrity/key/count verification and rollback instructions; retain originals and refuse conflicts. Test only disposable legacy fixtures first. Ask before executing on owner data.
3. **Local adapter/migrations slice:** wrap current file operations without API/UI redesign; introduce numbered additive migrations, stable IDs and one local provider. Test upgrade fixtures and old routes, suffixes, nested folders, share mapping, streaming, containment and failure paths. Do not regenerate note IDs, URL keys, or share flags.
4. **Container/backup slice:** check official Node 24, Docker and SQLite docs before pinning a base digest and APIs. Add multi-stage non-root image, allowlisted container bind/Host config, local-only Compose exposure with separate metadata/upload volumes, health/shutdown and stopped-app backup/restore. Verify a disposable restore and recreation. Docker daemon access must first be supplied through an authorized environment; do not claim a container gate from static files alone.

Complete, test, document, review and commit each bounded phase before moving on. Phase 2 disruptive public-share migration, real data-layout cutover, mounted-SMB design, MySQL environment, registry, OAuth apps, license and any deployment remain owner checkpoints. No later phase has been marked implemented.
