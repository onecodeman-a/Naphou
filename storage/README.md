# Storage plugins (contract v1)

Core owns HTTP/authentication, authorization, metadata and shares. Storage plugins are trusted server-side code, not browser-loaded extensions. `registry.mjs` registers only statically imported factories: built-in `local.mjs` and `../plugins/smb/index.mjs`. Configuration selects destinations, never module paths. There is no marketplace, upload/install API, arbitrary import or frontend extension loader.

A factory returns a stable `id`, `type`, `apiVersion: 1`, capabilities, and async methods:

- `testConnection({write})`: safe health result; optional exclusive write probe.
- `list(folder, options)` and `stat(folder, name, options)`.
- `uploadStream(folder, name, readable, {signal,maxBytes})`.
- `downloadStream(folder, name, {signal})` → `{stream,size}`; consumer must read or destroy the stream.
- `delete`, `rename` and within-provider `move`.
- `withAccess(callback, {write,signal})`: request-scoped filesystem lease for current folder/ZIP compatibility. The callback receives the same operations and a pinned filesystem root. Streams retain the lease until closed; do not retain root paths after a callback.

`filesystem.mjs` supplies shared validation, streaming, exclusive duplicate naming, cancellation, descriptor-safe reads and non-atomic publish guards. Local publication uses exclusive hard links; the SMB plugin uses exclusive copies plus recovery markers. Rename on SMB uses exclusive native rename rather than copying bytes. Only plugins declaring the filesystem-lease capability may use current legacy folder/ZIP helpers. A future object-storage plugin must implement opaque-key/capability-aware service routing rather than pretending its object keys are host paths; that provider is not advertised or enabled by this milestone.

`StorageError` carries a sanitized code/message/HTTP status. Never expose raw host paths, provider credentials or low-level filesystem diagnostics through plugin settings. Never implement silent provider substitution. A provider ID cannot be retargeted to another mount/root/source. Cross-provider copying/moving is not part of v1.

`metadata.mjs` applies additive schema migration 1, retains the legacy local index, records stable provider-scoped file IDs, and tracks uncertain/interrupted requests without destructive repair. It uses a second connection to the same local SQLite database, not an alternative authoritative database or failover backend. The whole async metadata/MySQL conversion remains future work.

When adding a bundled plugin, register its manifest/factory explicitly, validate its deployment configuration, declare capabilities, and extend the contract/API regression tests. Do not add generic code installation. Live provider acceptance must be separately authorized.

See [the mounted SMB3 setup guide](../plugins/smb/README.md).
