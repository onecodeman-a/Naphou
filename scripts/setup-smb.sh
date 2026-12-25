#!/usr/bin/env bash
# Run on the Ubuntu host, not inside the browser or a container.
set -euo pipefail

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
ask() { IFS= read -r -p "$1" "$2" || fail 'Input cancelled.'; }

[[ $EUID == 0 && -t 0 ]] || fail 'Run interactively: sudo bash scripts/setup-smb.sh'
command -v mount.cifs >/dev/null || fail 'Install CIFS support first: sudo apt install cifs-utils'
command -v python3 >/dev/null || fail 'Install python3 first: sudo apt install python3'

ask "Linux user running Naphou [${SUDO_USER:-}]: " app_user
app_user=${app_user:-${SUDO_USER:-}}
[[ -n $app_user ]] || fail 'A Linux user is required.'
app_uid=$(id -u -- "$app_user") || fail 'Unknown Linux user.'
app_gid=$(id -g -- "$app_user")
[[ $app_uid != 0 ]] || fail 'Use a non-root Naphou user.'
ask 'NAS hostname or IPv4 address: ' host
ask 'SMB share name: ' share
ask 'Destination ID (lowercase, e.g. nas-storage): ' provider
ask "Mount directory name under /storage [$provider]: " mount_name
mount_name=${mount_name:-$provider}
ask "Display label [$share]: " label
label=${label:-$share}
[[ $host =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || fail 'Use a hostname or IPv4 address.'
[[ -n $share && $share != */* && $share != *\\* && ! $share =~ [[:cntrl:]] ]] || fail 'Enter just the share name, not a network path.'
[[ $provider =~ ^[a-z][a-z0-9-]{0,47}$ && $provider != local ]] || fail 'Invalid destination ID.'
[[ $mount_name =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]] || fail 'Invalid mount directory name.'
[[ ${#label} -le 80 && $label =~ [^[:space:]] ]] || fail 'Display label must be 1–80 characters.'
ask 'Persist this mount in /etc/fstab? [y/N]: ' persist

config_dir=/etc/naphou
config=$config_dir/smb-mounts.json
credentials=$config_dir/$mount_name.credentials
root=/storage/$mount_name
source=//$host/$share
# For hosts already configured manually, choose the same ID and path, or leave
# the existing setup alone. A different provider must have its own mount point.
[[ ! -L $config_dir && ! -L /storage && ! -L $root ]] || fail 'Setup directories must not be symlinks.'
install -d -o root -g "$app_gid" -m 0750 "$config_dir"
[[ -d /storage ]] || install -d -o root -g root -m 0755 /storage
[[ ! -L $credentials && ! -L $config && ! -L $config_dir/smb.env ]] || fail 'Setup files must not be symlinks.'

fstab_mount=$(findmnt --fstab -rn -M "$root" -o TARGET || true)
if [[ -n $fstab_mount ]] && ! findmnt --fstab -rn -M "$root" -S "$source" -t cifs -o TARGET | grep -Fxq "$root"; then
  fail "A different /etc/fstab entry already uses $root. Resolve it before continuing."
fi

verified_mount() {
  findmnt -rn -M "$root" -S "$source" -t cifs,smb3 -o FSROOT,OPTIONS |
    grep -Eq '^/ .*\bvers=3(\.[0-9]+)*([,[:space:]]|$)'
}
if findmnt -rn -M "$root" >/dev/null && ! verified_mount; then
  fail "A different filesystem is already mounted at $root."
fi

if [[ -e $credentials ]]; then
  [[ -f $credentials && $(stat -c '%u:%a' -- "$credentials") == 0:600 ]] || fail "$credentials must be a regular root-owned file with mode 600."
  printf 'Reusing %s.\n' "$credentials"
else
  ask 'NAS username (use a dedicated, restricted account): ' nas_user
  [[ -n $nas_user ]] || fail 'A NAS username is required.'
  ask 'NAS domain (optional): ' domain
  IFS= read -rs -p 'NAS password (hidden): ' password || fail 'Input cancelled.'
  printf '\n'
  [[ -n $password ]] || fail 'A NAS password is required.'
  umask 077
  tmp=$(mktemp "$config_dir/.smb-credentials.XXXXXXXX")
  trap '[[ -z ${tmp:-} ]] || rm -f -- "$tmp"' EXIT
  {
    printf 'username=%s\npassword=%s\n' "$nas_user" "$password"
    if [[ -n $domain ]]; then printf 'domain=%s\n' "$domain"; fi
  } > "$tmp"
  unset password
  mv -T -- "$tmp" "$credentials"
  tmp=
fi

options="credentials=$credentials,vers=3.1.1,uid=$app_uid,gid=$app_gid,file_mode=0600,dir_mode=0700,nosuid,nodev,noexec,soft"
if ! verified_mount; then
  [[ -d $root ]] || install -d -o root -g root -m 0755 "$root"
  mount -t cifs "$source" "$root" -o "$options"
  verified_mount || fail 'The mount did not match the expected SMB3 source and filesystem root.'
fi
runuser -u "$app_user" -- ls -U -- "$root" >/dev/null || fail "The mount is not readable by $app_user. Check the NAS ACL and mount UID/GID."

python3 - "$config" "$app_gid" "$provider" "$label" "$root" "$source" <<'PY'
import json
import os
import sys
import tempfile
from pathlib import Path

config, gid, provider, label, root, source = sys.argv[1:]
config = Path(config)
entries = json.loads(config.read_text()) if config.exists() else []
if not isinstance(entries, list) or not all(isinstance(entry, dict) and isinstance(entry.get('root'), str) for entry in entries):
    sys.exit('Existing SMB configuration is invalid; refusing to overwrite it.')
entry = dict(id=provider, label=label, root=root, source=source, mountRoot='/')
for existing in entries:
    if existing.get('id') == provider:
        if (existing['root'], existing.get('source'), existing.get('mountRoot', '/')) != (root, source, '/'):
            sys.exit('This destination ID is already tied to a different mount. Choose a new ID.')
        break
    if os.path.commonpath([existing['root'], root]) in (existing['root'], root):
        sys.exit('An existing destination overlaps this mount path.')
else:
    if len(entries) >= 16:
        sys.exit('Naphou supports at most 16 SMB destinations.')
    entries.append(entry)

# The file is both a systemd EnvironmentFile and sourceable by a shell.
allowlist = json.dumps([item['root'] for item in entries], ensure_ascii=False)
allowlist = ''.join('\\' + char if char in '\\"$`' else char for char in allowlist)
for path, content in (
    (config, json.dumps(entries, indent=2) + '\n'),
    (config.with_name('smb.env'), f'SMB_MOUNTS_FILE={config}\nALLOWED_STORAGE_ROOTS="{allowlist}"\n'),
):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as temp:
        try:
            temp.write(content)
            temp.flush()
            os.fchown(temp.fileno(), 0, int(gid))
            os.fchmod(temp.fileno(), 0o640)
            os.replace(temp.name, path)
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)
PY

if [[ $persist =~ ^[Yy]([Ee][Ss])?$ ]]; then
  if [[ -z $fstab_mount ]]; then
    fstab_source=${source// /\\040}
    printf '\n%s %s cifs %s,_netdev,nofail 0 0\n' "$fstab_source" "$root" "$options" >> /etc/fstab
    systemctl daemon-reload
  else
    printf 'Keeping the existing /etc/fstab entry for %s.\n' "$root"
  fi
fi

printf '\nMounted %s and registered it in %s.\n' "$source" "$config"
printf 'Point your Naphou service at %s/smb.env, then restart it.\n' "$config_dir"
printf 'In Naphou, open Settings → Storage destinations → Test connection.\n'
