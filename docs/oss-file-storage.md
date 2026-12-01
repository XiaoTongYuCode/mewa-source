# OSS file storage

The canonical PostgreSQL runtime supports `MEWA_FILE_STORE_BACKEND=oss`. It does
not use the legacy process-local OSS file index. PostgreSQL remains authoritative
for ownership, quota, message references and workspace revisions. All new file
bodies go to private OSS objects; application download URLs remain unchanged.

## Resources and access

- Replace `YOUR_BUCKET_NAME` in the sample policy with a bucket you control. Use a private bucket in your application region with public
  access blocked, server-side encryption and versioning enabled.
- Production prefix: `mewa/production/`; object keys use scope and opaque file ID.
- Dedicated proposed instance role: `MewaOSSFileRuntime`; trust and permission
  documents are in `deploy/oss/`. Bind only to the Mewa ECS instance. No account-wide
  OSS administrator policy, long-lived root key, or reuse of the SMS credential.
- ECS endpoint: `https://oss-cn-beijing-internal.aliyuncs.com`. Other environments
  use the public regional HTTPS endpoint and a separate prefix/credential.
- `MEWA_OSS_RAM_ROLE=MewaOSSFileRuntime` uses IMDSv2 credentials with automatic
  refresh. Leave explicit AccessKey/STS settings empty when using the role.
  [Alibaba's credential documentation](https://help.aliyun.com/en/oss/node-js-configure-access-credentials)
  describes this SDK configuration.

## SQL stores references, not file bodies

`mewa_files` holds owner/name/type/size and `object_key`; new OSS-backed rows have
`data=NULL`. `mewa_file_objects` holds the bucket identity, SHA-256 and durable
orphan reservation. Every upload is registered before PUT and read back/hash
checked before publishing its metadata. Quota is rechecked under the per-owner
PostgreSQL transaction lock, including concurrent uploads from separate processes.

Working files and artifacts use `contentRef` for their UTF-8 text or binary
manifest. Plain text uses the same blob for downloading and tool reads; Excel/ZIP
have a separate manifest blob. `mewa_agent_workspaces.payload` writes an empty
`content` plus the immutable reference, including in incremental writes. Bounded
previews, metadata, prompts, memory, plans and task state remain SQL data.
Full and incremental state reads hydrate referenced content into a bounded
process-memory cache. No file body cache is written back to PostgreSQL. New
workspace snapshots and tool reads preserve their prior behavior and versions.

Files and manifests have durable FK-backed references. Unreferenced metadata is
removed first; an independent retryable sweep removes unreferenced OSS objects
after a grace period. It checks current references under a row lock before DELETE.
Failed network/DB operations and lost commit acknowledgements do not delete a
referenced file. Versioned bucket deletion creates a recoverable delete marker;
no lifecycle purge of historical versions is configured by this change.

## Migration and rollback

Run with Node 24 and the target's private environment; never put secrets on the
command line. The script defaults to a read-only inventory:

```sh
node --env-file=/etc/mewa/mewa.env --import tsx scripts/migrate-files-to-oss.ts --dry-run
```

Before the production write steps, build the committed release, verify its hash,
back up the database and environment, and drain/stop old application writers.
Use the new release's script and OSS settings for all steps:

1. `--apply`: copy existing attachments/avatars, preserve their IDs, verify every
   object, and externalize all workspace file/artifact contents. Re-running is
   safe; already migrated file rows and content references are skipped.
2. `--verify`: read every current file from OSS and validate bytes/SHA-256; refuse
   success if any file has no object or any workspace still has inline content.
3. Start the new application with OSS enabled; verify authenticated upload,
   download, avatar replacement, workspace read/write and artifact download.
4. `--drop-database-bytes`: reverify each object and remove only its redundant SQL
   byte copy. Keep the pre-migration dump as the rollback checkpoint.

To run an older release, stop writers and run `--restore-database` from this new
release **while OSS credentials are still available**. It restores any missing
bytea bodies and hydrated workspace JSON content; then use the PostgreSQL backend
and switch the release. An environment-only rollback is insufficient after SQL
file bodies are removed. Do not delete OSS objects during rollback.

The script emits aggregate JSON receipts only. Backup health and object version
retention must be operated independently: `pg_dump` now backs up metadata and
references, not OSS file contents. Versioning is not an off-account backup.

Browser session previews/downloads and document-parser caches are separate short-
lived platform storage; this migration covers chat attachments, uploaded avatars,
Agent working files and published deliverables. Built-in vector avatars remain
frontend assets/configuration, not uploaded user files.
