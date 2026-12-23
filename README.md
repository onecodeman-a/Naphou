# Naphou

Naphou is an Angular web app served by a small Node.js backend. It saves uploads on the host and shows saved images to every visitor. Access is protected by a sign-in, but the built-in server uses HTTP, so use it only on a trusted local network unless placed behind a properly configured TLS reverse proxy.

## Run on your local network

### Sign-in and password security

The first launch creates the `admin` account with the temporary password `naphou`. You must change it at first sign-in; choose a password with at least 12 characters. The password is stored as a scrypt hash in `saved-files/.naphou-auth.json` (mode `0600`), not in the repository. Sessions are held in memory and expire after 12 hours. Login is rate-limited.

To change the password from the server terminal later, run `npm run change-password`. For a non-default upload folder, pass it after `--`:

```sh
npm run change-password -- --folder /path/to/uploads
```

This securely prompts for the new password without echoing it. Restart Naphou after changing it with the script so the running server reloads the credential file. The app's built-in server uses HTTP; use it only on a trusted LAN or localhost. For untrusted networks, place it behind a TLS reverse proxy and prevent direct access to the app port.

### Requirements

- Node.js 20 or newer and npm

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

### Optional settings

Uploads are stored in `saved-files/` by default. Choose another folder with `--folder`:

```sh
npm start -- --bind YOUR_HOST_LAN_IP --port 8000 --folder /path/to/uploads
```

The server defaults to port 8000; change it with `--port`. If you change the port, include it in the URL (unless using port 80).

## Development and tests

```sh
npm ci
npm test
npm run build
```

Frontend source and unit tests are in `src/`; Node backend integration tests are in `server.test.mjs`. `npm test` runs both suites. After changing the frontend, rebuild with `npm run build` before starting/restarting the Node.js server. The server serves the generated app from `dist/naphou/browser/`.

## Features

### Files tab

- Add one or more files by dragging them into the drop area or using **Browse files**. Uploads are saved to the shared folder (or the currently open subfolder).
- Duplicate filenames get numbered suffixes; existing files are not overwritten. The server accepts files up to 256 MB each.
- Browse saved files in **List** or **Tile** view. The list is paginated at 20 files per page, and image thumbnails load lazily.
- Open supported image previews by clicking their thumbnail. Use the previous/next buttons or left/right arrow keys to browse images; click outside the preview or use its close button to dismiss it. Non-images cannot be previewed.
- Download an individual saved file, or select multiple files and choose **Download selected**.
- Select saved files and choose **Delete selected** to permanently remove them from the server after confirmation. This cannot be undone.
- Select saved files and choose **Move files** to move them into an existing or new subfolder. **Open folder** switches the current folder and lets you upload there.
- Use the gear button by the file view controls to open a modal showing the server's nested folder structure and storage paths. The modal shows where uploads and the `.dropfiles-links.json` file are kept. File name/size/type details are derived from the on-disk files; no separate file metadata database is used.
- The selected tab, open folder, and list/tile view are remembered in that browser and restored after refresh. This preference is local to each browser; it does not affect other visitors.

### Links tab

- Paste an `http://` or `https://` URL and choose **Save link**. Links are shared across devices using the same server and open in a new tab.
- Choose **Edit** on a link to change its title or URL in a modal. Choose **Delete** for one link or select multiple and use **Delete selected**. Deletions require confirmation and cannot be undone.
- Links are stored in `.dropfiles-links.json` inside the configured upload folder (by default, `saved-files/`). They are shared by all subfolders and browser sessions.

## Access and privacy

This app is intended for a trusted local network, not public hosting. Anyone who can reach the server can browse, download, upload, move, or permanently delete files and can view or edit saved links. Use firewall rules and network access accordingly.
