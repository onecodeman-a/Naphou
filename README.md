# Naphou

Naphou is an Angular web app served by a small Node.js backend. It saves uploads on the host. Sign-in protects private files, notes and management APIs; explicitly enabled share links allow anonymous access to their targets. The built-in server uses HTTP. Use it only on a trusted local network unless placed behind a properly configured TLS reverse proxy. The security-hardening milestone is partial, not an internet-readiness certification.

## Run on your local network

### Sign-in and password security

New installations have **no default password**. Before the first launch, create a private password file **outside the upload folder** (for example using a password manager/editor with restrictive permissions), containing a unique 12–1024 character password on one line. On POSIX systems use `chmod 600 /private/path/admin-password`, then:

```sh
ADMIN_PASSWORD_FILE=/private/path/admin-password npm start
```

Alternatively, create your upload directory and run `npm run change-password -- --folder /path/to/uploads` in an interactive terminal to initialize it securely, then start with that same `--folder`. The secret-file bootstrap requires a change at first sign-in; the interactive setup sets your chosen password directly. Never put passwords in CLI arguments, shell history, source files, or images. Bootstrap is used only when no credential exists; it never overrides an existing password and the mount can be removed afterwards.

Existing SQLite installations keep their credentials and data. If an old installation still uses the legacy default password, reset it with the interactive password CLI before HTTPS deployment mode; that mode refuses to start with the legacy default. No real data is migrated automatically.

The password is stored as a scrypt hash in `saved-files/.dropfiles-data.sqlite` (mode `0600`). Sessions expire after 12 hours and survive server restart. Password changes/resets revoke **all previous sessions** atomically; an in-app change issues a replacement cookie for the current browser. After first-run setup, the password-change API also requires `currentPassword`. Login has bounded per-peer throttling (5 failures trigger a 60-second lockout) and a process-wide 100-attempt/minute limit; forwarded client-IP headers are not trusted. Restarting resets these in-memory limits. Add reverse-proxy abuse controls for public deployments.

To change the password from the server terminal later, run `npm run change-password`. For a non-default upload folder, pass it after `--`:

```sh
npm run change-password -- --folder /path/to/uploads
```

This securely prompts for the new password without echoing it and revokes existing sessions. A running server reads the updated credential without needing a restart. The app's built-in server uses HTTP; use it only on a trusted LAN or localhost. For untrusted networks, place it behind a TLS reverse proxy and prevent direct access to the app port.

### Requirements

- Node.js 24 and npm recommended (tested with Node `24.22.1`, npm `12.2.3`). The old Node 22.5 minimum is insufficient for Angular and unflagged `node:sqlite`; other runtime versions have not been validated here.

### Start the server

From the project directory, install dependencies and build the frontend (only needed the first time, or after frontend changes):

```sh
npm ci
npm run build
```

Find the host computer's LAN IPv4 address. On Linux, for example:

```sh
hostname -I
```

Choose the host computer's address on the same network as the other devices. Avoid Docker/VM addresses. Replace `YOUR_HOST_LAN_IP` below with the address you found:

```sh
npm start -- --bind YOUR_HOST_LAN_IP --port 8000
```

Keep this terminal open while using Naphou. On another device connected to the same local network, visit:

```text
http://YOUR_HOST_LAN_IP:8000
```

Use the host computer's address, not `localhost`, on other devices. If the page cannot be reached, check that both devices are on the same network and that the host firewall allows incoming TCP connections on port 8000.

Stop the server with **Ctrl+C** in its terminal. For host-only access instead, run `npm start` and visit `http://localhost:8000`.

### Smaller production install (optional)

The Angular build and test tools are development dependencies. Build the frontend first, then omit development dependencies from the runtime installation:

```sh
npm ci
npm run build
npm ci --omit=dev
npm start -- --bind YOUR_HOST_LAN_IP --port 8000
```

The generated frontend in `dist/naphou/browser/` remains available, while npm removes development-only packages from `node_modules`. Run tests or rebuild the frontend later by reinstalling all dependencies with `npm ci`.

### Optional settings

Uploads are stored in `saved-files/` by default. Choose another folder with `--folder`:

```sh
npm start -- --bind YOUR_HOST_LAN_IP --port 8000 --folder /path/to/uploads
```

The server defaults to port 8000; change it with `--port`. If you change the port, include it in the URL (unless using port 80).

### Data storage

The server keeps runtime metadata and app status in a SQLite database at `.dropfiles-data.sqlite` inside the configured upload folder (by default, `saved-files/`). It stores the admin credential, active sessions, saved notes and links, indexed file metadata (name, folder, size, image flag, timestamps), and app state such as the selected tab, open folder, and list/tile view. Uploaded files themselves remain on disk.

## Storage plugins and SMB destinations

Local disk is built in. Mounted SMB3 is a trusted server-side plugin under `plugins/smb/`, enabled only through an operator-managed configuration file and an explicit root allowlist. The browser can test connections, edit labels, enable/disable destinations and choose the upload default; it cannot install plugins, enter host paths or retrieve NAS credentials.

Use the Files **Browse / upload destination** selector to select a NAS. Existing files remain on their original provider, and queued uploads cannot silently change destinations. A disconnected or unmounted NAS fails visibly; it never falls back to local writes. Existing local download/share URLs remain local, while NAS URLs carry provider identity.

See [mounted SMB3 setup, safety and recovery](plugins/smb/README.md), [the example configuration](plugins/smb/mounts.example.json), and [the storage-plugin contract](storage/README.md). This is the host-mounted SMB MVP, not a direct SMB hostname/password client. Linux mount verification is required; NAS/Windows servers can supply the share.

SQLite stays local. Optional `--data-dir` / `DATA_DIR` separates metadata from local uploads on fresh installs; existing installations retain the legacy location unless deliberately migrated. Selecting an empty metadata directory while legacy data exists is refused. Startup adds provider/file-ID/operation tables through additive migration 1, retaining existing notes, credentials, shares and the local file index. Back up before upgrading; automated migration/backup tooling and Docker packaging remain separate pending milestones.

Synthetic tests pass, but no real NAS mount, container recreation, live outage/quota test or browser/mobile acceptance walkthrough has been performed. The full Phase 3 gate is not claimed passed.

## Development and tests

```sh
npm ci
npm run build
npm test
```

For development with hot refresh, run:

```sh
npm run dev
```

This starts the backend on `http://127.0.0.1:8000` with Node's watch mode (restarting automatically when server files change) and the Angular dev server with live reload/HMR on `http://localhost:4200`. Open `http://localhost:4200`; `/api` requests are proxied to the backend automatically. Stop both processes with **Ctrl+C**.

Frontend source and unit tests are in `src/`; Node backend integration, security and storage tests are in `server.test.mjs`, `security.test.mjs`, `storage.test.mjs` and `plugins/smb/smb.test.mjs`. `npm test` runs all suites using disposable data and synthetic bootstrap secrets. Build first on a clean checkout: backend tests need the generated Angular files. After changing the frontend for a regular server run, rebuild with `npm run build` before starting/restarting the Node.js server. The server serves the generated app from `dist/naphou/browser/`.

## Features

### Files tab

- Add one or more files by dragging them into the drop area or using **Browse files**. Uploads are saved to the root folder (or the currently open subfolder).
- Duplicate filenames get numbered suffixes; existing files are not overwritten. The server accepts files up to 256 MB each.
- Open a folder in the sidebar to see its contents. Expanding a folder shows its immediate subfolders, not a repeat of the root listing.
- If a folder contains only subfolders, the main pane shows **Subfolders** and a count instead of **Files 0**. Click or tap a row to open it. Long folder names wrap, and file sorting and view controls are hidden. A folder with neither files nor subfolders still shows the empty state.
- When a folder contains both subfolders and files, the main pane lists its immediate subfolders first, followed by the files in **List** or **Tile** view. Sorting by **Name** applies the selected direction within each group. Sorting by size, type, or date reorders only the files; folders stay alphabetical. **Select all files** and the 20-files-per-page limit apply only to files.
- Use **Search** to find saved files in any folder on the selected storage destination. Search matches file names, folder paths, type/extension, size, and created or modified dates (`YYYY-MM-DD`). Searches are case-insensitive. Click **Preview** on a supported result to open it without leaving the search.
- Check **Also search document text** to look inside DOCX, XLSX, text-based PDF, unencrypted EPUB, and classic MOBI files (raw or PalmDOC-compressed). The browser reads eligible files on demand; Naphou does not build a persistent text index or send files to a separate service. Scans have file, size, and time limits, and results are marked if incomplete. Scanned PDFs require OCR elsewhere; DRM-protected books and unsupported MOBI variants are skipped.
- Open supported image previews by clicking their thumbnail. Use the previous/next buttons or left/right arrow keys to browse images.
- Click a saved video or audio file’s play or music icon to open the preview dialog without autoplay. Video previews accept MP4, MOV, WebM, and MKV, and audio previews accept MP3, M4A, WAV, FLAC, and Ogg Vorbis/Opus. Playback depends on both container and codec support in your browser; MOV and MKV support varies by browser. The server does not transcode media.
- Click **DOCX** or **XLSX** for a read-only Office preview. DOCX shows document text and basic tables; XLSX shows visible sheets and stored cell values without evaluating formulas. Formatting, images, and charts are not reproduced. Office previews are limited to 24 MiB and large documents or sheets may be shortened.
- Click **EPUB** or **MOBI** to open a read-only text preview with chapter or page navigation. It supports unencrypted EPUB and classic MOBI (raw or PalmDOC-compressed), up to 24 MiB. Images and book styling aren’t rendered, and large previews may be shortened. Download protected books and unsupported variants instead.
- Click **PDF** to open a saved document in a new tab using your browser’s PDF viewer. Previews require sign-in and work with local disk and mounted SMB. Use **Download** if your browser cannot preview or play the file.
- Download an individual saved file, or select multiple files and choose **Download selected**.
- Select one or more saved files and choose **Move to Trash**. This works on local disk and mounted SMB; the bytes stay on the original destination and public sharing is disabled. Deleting a whole folder still permanently deletes the folder and its contents.
- Select saved files and choose **Move files** to move them into an existing or new subfolder. **Open folder** switches the current folder and lets you upload there.
- Use the gear button by the file view controls to open a modal showing the server's nested folder structure and storage paths. The modal shows where uploads and the SQLite database are kept. File name/size/type metadata is indexed in SQLite when folders are listed and updated on upload, move, and delete.
- The selected tab, open folder, and list/tile view are saved in the server's SQLite database and restored after refresh or server restart. Because the state is stored on the server, it is shared by everyone who signs in.

### Notes tab

- Write a note or paste an `http://` or `https://` URL and choose **Save note**. Entries are shared across devices using the same server. Notes support up to 4000 characters; plain text is stored and rendered as Markdown.
- A link keeps the original link behavior: it opens in a new tab, and **Edit** lets you change its title or URL in a modal.
- A text note shows only its first 120 characters followed by `...` in the list. Click it to open a modal for editing the full Markdown text.
- Choose **Copy** beside a text note to copy its full stored text, including Markdown and line breaks, in one click. It copies neither the truncated preview nor a share link, and does not change the note or its sharing settings. The button briefly shows **Copied** on success. An HTTP-LAN selection fallback is attempted when the browser Clipboard API is unavailable/denied; a failed copy shows a manual-copy instruction rather than a false success.
- Choose **Delete** for one entry or select multiple and use **Delete selected** to move notes and links to Trash after confirmation.
- Notes and links are stored in the SQLite database inside the configured upload folder (by default, `saved-files/.dropfiles-data.sqlite`). They are shared by all subfolders and browser sessions.
- Use the **share icon** on a saved file or note to open the sharing popup. Sharing is off by default. Enabling it shows a link and a **Copy link** button with a warning that anyone with the link can view or download the item without signing in. You can disable the shared link again from the same popup. When sharing is disabled, opening the link requires sign-in and visitors who are not signed in are redirected to the sign-in screen.

### Trash tab

- Check the files, notes, or links you want to act on. Choose **Restore selected** to bring them back or **Delete selected permanently** to remove just the checked items.
- **Delete all permanently** removes every eligible item in Trash, **not just the checked items**. No selection is required. All three actions ask you to confirm the item count before making changes. Cancel leaves Trash unchanged; permanent deletion cannot be undone.
- Restored files return to their original destination and folder without overwriting anything. If the folder is missing, recreate it first. If the name is taken, move or rename the conflicting item first. Restoring does not re-enable public sharing.
- Trash does not expire automatically. Trashed files use space on their original destination until permanently deleted. If a batch only partly succeeds, check the result and the remaining items before retrying. For an offline SMB destination, reconnect it first.
- An entry marked **Needs operator review** was interrupted. It cannot be selected and **Delete all permanently** skips it. Do not manually delete the hidden `.dropfiles-trash` directory: check the associated storage operation and verify the original and trashed copies before taking recovery action.

## Access and privacy

Private APIs require the single admin's session and completion of first-login setup. Anyone with an **enabled share link** can access that item anonymously. This remains a single-admin instance, not multi-user isolation. Existing share links are still predictable path/ID-based URLs: they are **not secret tokens**. Set `PUBLIC_SHARING_ENABLED=false` to make all shares private and reject enabling new public shares without deleting stored flags. Re-enabling it restores previously enabled shares. Random-token/expiry migration is deferred pending owner approval because it would invalidate existing links.

### HTTPS reverse-proxy deployment policy

Do not expose the Node port directly to the internet. Terminate TLS at a managed reverse proxy, restrict backend access with firewall/container networking, and overwrite (never append or pass through) `X-Forwarded-Proto` from the proxy's actual TLS connection. Configure:

```sh
PUBLIC_BASE_URL=https://files.example.com \
REQUIRE_HTTPS=true \
TRUSTED_PROXY=127.0.0.1 \
PUBLIC_SHARING_ENABLED=false \
npm start
```

Replace the origin and proxy address with your actual deployment values; this example does not deploy or enable a public listener. `TRUSTED_PROXY` is a comma-separated list of **exact peer IP addresses**, not a boolean, wildcard, hostname or CIDR. It must name the proxy IP seen by Node, which may differ inside containers. Trusting loopback assumes other local processes are trusted. HTTPS mode requires an HTTPS canonical origin and a proxy list, returns 426 for requests without verified TLS provenance, and sets Secure cookies and HSTS. Arbitrary forwarded Host/IP/proto headers cannot change the configured origin or peer identity. The configured canonical host is allowed alongside the existing local bind host; other Host values fail.

State-changing requests reject mismatched Origin and cross-site Fetch Metadata headers. Auth POSTs (including logout) require `Content-Type: application/json`; other mutations retain their custom upload-header requirement. Non-browser clients without Origin are supported with these content-type/custom-header protections. Explicit additional same-site frontend origins can be listed in `TRUSTED_ORIGINS` as comma-separated HTTP(S) origins (no paths, credentials, queries or wildcards). The development launcher supplies only localhost/127.0.0.1 port 4200 defaults; do not use it publicly. Do not enable permissive CORS at a reverse proxy.

Responses add CSP, anti-framing, no-sniff, no-referrer, no-store and restrictive permissions headers. CSP allows inline styles for Angular bindings, but not inline/eval scripts; Angular's built-in sanitization remains enabled. Shared image pages fetch a separately authorized, streamed image instead of embedding all bytes in HTML. Image previews are sandboxed, and downloads use attachment disposition. `GET /healthz` returns only `{ "ok": true }` after a database read and obeys the Host/HTTPS policy.

Requests have a 16 KiB header cap, 15-second header timeout, 300-second request-body timeout, 30-second socket inactivity timeout and 5-second keep-alive timeout. Slow/idle uploads may be interrupted; the 256 MiB per-file limit is unchanged. Store deployment secrets outside upload storage and keep filesystem access private to the service/operator. Parent and leaf symlinks are rejected; descriptor-based no-follow reads reduce races on platforms supporting that flag, but these checks are **not a sandbox against a hostile process concurrently rewriting the storage tree**. Windows filesystem behavior and a real browser/proxy walkthrough remain unverified.

See `docs/IMPLEMENTATION-STATUS.md` for completed checks and open risks. Remaining public-readiness work includes opaque expiring shares, separate metadata/upload storage, backup/restore verification, deployment validation and dependency-advisory remediation. No independent security audit or public-hosting approval is claimed.
