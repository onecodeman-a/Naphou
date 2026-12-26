# Mounted SMB3 storage plugin

This trusted, bundled **server-side** storage plugin uses a share already mounted by the Linux host. It does not connect to SMB servers, mount shares, collect NAS credentials, install code or accept arbitrary paths from the browser. Windows/NAS SMB servers are supported through a Linux SMB3 client mount; native Windows application-host mount verification is not implemented.

## Interactive setup on Ubuntu

On the Linux host running Naphou, install `cifs-utils` (`sudo apt install cifs-utils`), then run from the project directory:

```sh
sudo bash scripts/setup-smb.sh
```

Use a dedicated NAS account with read/create/modify/delete access only to the intended share. The script asks for the Linux app user, NAS host and share, destination ID, mount directory name, and NAS credentials. It reads the password without echoing it and creates `/etc/naphou/<mount-directory>.credentials` as a root-owned `0600` file. If that file already exists with the correct permissions, it is reused. The script mounts and checks the share, registers it in `/etc/naphou/smb-mounts.json`, writes `/etc/naphou/smb.env`, and optionally adds an `/etc/fstab` entry. It does not install or restart the app service.

- **systemd:** Add `EnvironmentFile=/etc/naphou/smb.env` under `[Service]` in the service or a drop-in (replace an old SMB environment file if present). Then reload systemd and restart the service. For a user service, use `systemctl --user daemon-reload` and `systemctl --user restart naphou`.
- **Manual start:** Load the settings with `set -a; . /etc/naphou/smb.env; set +a`, then start Naphou with your usual command and arguments.

In Naphou, open **Settings → Storage destinations → Test connection** to verify write access, then select the destination in **Files**. If you already configured a share manually and it works, you don't need to rerun setup for that share.

## Manual host setup (operator action, not performed by the app)

1. Create a dedicated NAS/Windows share or app directory and a restricted service account. Grant only the read/create/modify/delete permissions needed within that location. Windows share permissions **and** NTFS permissions must permit those operations; NAS ACLs must agree with the mounted UID/GID. Do not use a NAS administrator account.
2. Enable SMB3 (prefer 3.1.1) and encryption where supported. Do not expose SMB to the public internet; use a trusted LAN/VPN.
3. Install the host's maintained `cifs-utils` package. Create a root-readable credentials file outside application/upload storage, e.g. `/etc/naphou/smb.credentials`, using a secure editor:

   ```ini
   username=REPLACE_WITH_SERVICE_ACCOUNT
   password=REPLACE_WITH_SECRET
   # domain=OPTIONAL_DOMAIN
   ```

   Protect it with mode `0600`. Never put the password in shell arguments, Compose files, repository files, frontend settings or application metadata.
4. Create an appropriate mount point, then mount from the host (replace share, account IDs and paths):

   ```sh
   sudo mount -t cifs //NAS_HOST/Naphou /storage/nas \
     -o credentials=/etc/naphou/smb.credentials,vers=3.1.1,seal,uid=1000,gid=1000,file_mode=0600,dir_mode=0700,nosuid,nodev,noexec,soft
   ```

   `seal` requires server encryption support. Use the actual application UID/GID, not necessarily 1000. Mount read/write only when intended. Prefer finite-failure (`soft`) behavior rather than unbounded `hard` mounts; assess your host/NAS documentation and backup strategy. This app cannot cancel a kernel syscall blocked inside a network filesystem.
5. Verify the mounted share with the host's mount tools and a disposable test file as the application user. Arrange host startup ordering so the real mount is established before the app starts. An untriggered automount/directory alone is not enough.

## Register the destination

Create a private operator-managed JSON configuration file outside uploads, e.g. `/etc/naphou/smb-mounts.json`:

```json
[
  {
    "id": "nas",
    "label": "Home NAS",
    "root": "/storage/nas",
    "source": "//NAS_HOST/Naphou",
    "mountRoot": "/"
  }
]
```

`source` must match the CIFS source in the process's Linux mount table. `mountRoot` is the filesystem root shown in `/proc/self/mountinfo`, not the host mount point: normally `/`; a bind mount of a share subdirectory might report `/naphou`. Pin that subdirectory explicitly so rebinding the same provider ID to different data is rejected. IDs must be stable lowercase identifiers; reusing an ID with a different root/source/bind root fails startup. Use a new ID or a separately verified migration instead.

Start the app with explicit server-side allowlisting:

```sh
SMB_MOUNTS_FILE=/etc/naphou/smb-mounts.json \
ALLOWED_STORAGE_ROOTS='["/storage/nas"]' \
npm start -- --folder /local/uploads
```

The local upload root must remain local. Do **not** point `--folder` at the NAS to activate this plugin. SMB roots must be exact, individually allowlisted absolute paths, without overlaps with one another, local uploads or metadata. At most 16 destinations are accepted. No credential/module-path/hostname form is accepted by the settings API.

### SQLite and existing installations

SQLite always stays on local disk. By default, the existing local database location is retained for compatibility. Fresh installs can separate it using `--data-dir /local/data` or `DATA_DIR=/local/data`; CLI takes precedence over the environment. The password CLI accepts the same `--data-dir`/`DATA_DIR` and existing `--folder` options. Bootstrap secrets must resolve outside both directories.

If an old SQLite database exists under uploads, selecting an empty new `DATA_DIR` is refused rather than silently creating a new instance. Back up, stop writes, copy/verify the existing metadata deliberately and retain originals before changing that setting. Automated copy/verify/restore tooling is still a Phase 1 task; this plugin does not migrate real data for you.

Startup applies **additive migration 1**: provider registrations, provider-scoped stable file IDs, an operation journal and a migration ledger. Existing file/path records, credentials, notes, links, state and share keys remain. Legacy local files are backfilled into the new index; the old local `files` table remains compatible. Remote file metadata is stored only in local SQLite.

## Settings and use

After signing in and completing password setup:

- Settings lists available destinations, labels, enabled state, health and the upload default.
- **Test connection** verifies listing and a small exclusive hidden write/fsync/delete probe. Labels can be edited, providers enabled/disabled, and a healthy writable destination selected as default. Choose a different default before disabling the current one.
- Files provides a **Browse / upload destination** selector. It scopes folder browsing, previews, upload, rename/move, ZIP and deletion. Queued files must be saved or removed before switching; a default change does not retarget queued uploads.
- Existing files remain on their provider. File URLs and share keys include `provider=nas`; old URLs without a provider still refer to local files. Upload requests without an explicit provider use the stored upload default. The UI sends an explicit provider even for local uploads, preventing a later default change from silently redirecting them.
- Moving/renaming stays within one provider. Cross-provider moves are deliberately rejected rather than copying/deleting implicitly.

Disabling a provider blocks access, including its public shares, but does not delete bytes, metadata or share flags. Removing a registration makes its URLs unavailable; it never redirects them to local storage. Local notes/authentication remain available during NAS outages.

## Mount safety, failures and recovery

The plugin checks the filesystem type, SMB3 dialect, expected source, bind root and read-only flags. It opens a directory descriptor, validates its mount ID via `/proc/self/fdinfo`, then rechecks the mount table. Operations use the pinned descriptor path: a lazy unmount cannot redirect an in-flight request into the underlying empty local directory. Subsequent requests fail when verification fails. Do not give hostile local processes control over the storage tree or mount namespace; this is not a sandbox against arbitrary host tampering.

No more than two remote leases/transfers run concurrently in one application process, preserving capacity for local operations. Additional SMB requests wait for a free lease instead of failing immediately (bounded queue; abandoned requests are cancelled), so a short burst of preview downloads no longer produces busy errors by itself. Health checks use isolated, credential-free Node child processes with four-second timeouts, so a stuck health syscall does not occupy the main process's filesystem thread pool. The registry bounds health checks and suppresses duplicate probes. Kernel-blocked operations/worker termination can outlast application cancellation; the host still needs sound SMB timeout settings and monitoring.

SMB publishing uses exclusive streamed copies, not hard links (which many SMB shares do not support). A hidden `.dropfiles-pending-*` marker guards non-atomic publication. Pending/incomplete files cannot be downloaded as complete, and a folder with pending markers rejects reconciliation rather than deleting metadata from an incomplete listing. Successful copies are fsynced; normal failures clean up exclusively created partial output. Interrupted operations are retained as `needs-review` on restart; no destructive automatic repair occurs.

Rename uses the share's native rename so it stays a metadata operation and does not copy file bytes. It still refuses to replace an occupied name.

Within-provider moves first use Linux `renameat2(RENAME_NOREPLACE)`, so same-share moves transfer no file contents. An isolated `python3` helper invokes the syscall using inherited directory descriptors from the verified lease; keep Python 3 available in the service/container PATH for this fast path. Destination conflicts are handled atomically with the existing numbered duplicate-name policy. Missing helper/syscall support, unsupported filesystem flags, or cross-filesystem moves fall back to the guarded streamed copy-and-delete path. Permission, connection and uncertain helper failures do not trigger a copy retry. Native moves report progress when each rename completes; copy fallback retains live byte progress. Refreshing still interrupts an active batch, without rolling back completed files.

If a marker persists, stop conflicting writes, inspect its small JSON target name and the corresponding file on the actual mounted share, consult the operation journal/backups, then deliberately retry, restore or remove a confirmed partial upload and its marker. Never blindly delete markers, unrelated files or metadata: a quota/outage may have interrupted cleanup. Completed operation history is retained; retention/automated reconciliation is not implemented yet.

Read-only/permission, quota/disk-full, unavailable mount, busy and pending-transfer failures have sanitized actionable messages. A failed remote listing is not evidence that files were deleted. Failed deletes retain metadata unless the byte deletion completed. Filesystem and SQLite changes are not one distributed transaction; uncertain failures remain visible for operator review.

## Containers

Mount SMB on the Linux host, then bind only the approved mount into an unprivileged container. Do not grant mount capabilities, use `--privileged`, or put credentials in the image. Prefer Docker's explicit `--mount type=bind,src=/storage/nas,dst=/storage/nas`; mount verification still rejects an ordinary unmounted directory. Mount IDs and bind roots are checked **inside** the container namespace. `/proc/self/mountinfo`, `/proc/self/fdinfo` and `/proc/self/fd` must be available to the service.

Docker's default private bind propagation may retain the original network mount after a host remount. Recreate the container deliberately or configure/review appropriate propagation; do not assume that a newly mounted host share is automatically visible. Docker Desktop/native Windows behavior is not certified. Container image/persistence gates remain separate, unimplemented Phase 1 work.

## Verification and limitations

Default tests use disposable local directories and injected synthetic mount inspection; **there is no environment/configuration bypass of production mount verification**. They cover the shared local/SMB contract, disconnection/reconnection checks, pinned-directory replacement, source/dialect/mount-ID mismatch, read-only mounts, non-atomic recovery guards, cancellation, quota error mapping and provider-scoped metadata. HTTP tests verify private settings and no local fallback with an unmounted default NAS. UI tests verify destination identity, generic settings and queued-file safety.

A real authorized SMB3 share, NAS quota/permission/disconnect testing, and a desktop/mobile browser walkthrough are still required before marking the full Phase 3 gate passed. No host mount, live credentials, infrastructure change or real data migration was performed by the implementation agent.

References consulted: [Linux CIFS usage](https://docs.kernel.org/admin-guide/cifs/usage.html), [mount.cifs](https://www.man7.org/linux/man-pages/man8/mount.cifs.8.html), [mountinfo format](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html), [Node 24 filesystem APIs](https://nodejs.org/docs/latest-v24.x/api/fs.html), [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/).
