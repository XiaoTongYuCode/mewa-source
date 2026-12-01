# Redis query cache and worker fanout

`server/redis.ts` uses the official `redis` client. `server/query-cache.ts` holds only reconstructible, bounded JSON DTOs. PostgreSQL continues to own committed messages, ideas, goals, payments, permissions, idempotency and durable tasks. Cache failure cannot change a successful database commit into a failed business operation.

## Runtime configuration

Set `MEWA_REDIS_URL` to the dedicated private Mewa Redis endpoint. An empty value disables Redis. Set a distinct `MEWA_REDIS_NAMESPACE` per environment and DTO schema, for example `mewa:production:v1`. Do not put private identifiers or credentials in the namespace. The URL is never logged by this layer.

Defaults are a 150 ms total operation deadline, two failures to open the circuit, a two-second cooldown, one recovery probe, and 64 concurrent Redis operations. Offline command queuing and automatic reconnect loops are disabled. A timeout destroys the connection; the next eligible probe creates a new one. These options follow the [official node-redis client configuration](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md). Application reads fall back to the authoritative loader; invalidation returns `false` for a durable delivery retry.

Use a dedicated instance/container and memory limit. Logical Redis databases and key prefixes do not isolate memory pressure. Start with a measured small budget on the 2 GiB ECS, keep application/PG/OS headroom, and monitor `used_memory_rss`, fragmentation and evictions before expanding. The query cache alone tolerates full key eviction. With worker fanout enabled, use `volatile-lru`/`volatile-lfu` or `noeviction` to preserve the two small, non-expiring revision and epoch watermarks; DTOs and transient snapshots all expire. Redis remains reconstructible and does not require RDB/AOF for durable business facts. Persistence, replicas and other consumers still need their own resource budget. This change does not provision or reconfigure production Redis.

An application ACL needs its namespace keys and channels plus `HELLO`, authentication, `CLIENT SETNAME`/`CLIENT SETINFO`, `EVAL`, `GET`, `SET`, `HGET`, `HMGET`, `HSET`, `PEXPIRE`, `PUBLISH` and `SUBSCRIBE`. Allow `INFO` only if this application will sample server metrics; otherwise use a separate observer. Do not grant administrative access, `FLUSHALL`, or unrestricted keyspace/channel access. Validate the ACL against the selected Redis server/client version before rollout.

## Read and write boundaries

```ts
const redis = createRedisRuntimeFromEnvironment();
const cache = createQueryCache(redis, {
  canUseCache: () => outboxHealth.isFresh(),
});

// Run authoritative authentication/authorization on EVERY request, before this call.
const result = await cache.getOrLoad({
  scope: JSON.stringify([principal.id, "conversation", conversationId]),
  key: JSON.stringify(["messages", cursor, limit]),
  minimumRevision: requestMinimumRevision,
  load: () => repository.readMessagesWithRevision(conversationId, cursor, limit),
});
// result: { revision: number, value: T }

// Only AFTER the business transaction and its outbox row commit:
const delivered = await cache.invalidate(scope, committedRevision);
// false means the outbox retries; the business write stays successful.
```

The scope includes the authorized principal and shared resource identity. The key includes every view/filter/cursor/limit that changes the response. Both are SHA-256 hashed so Redis key length is bounded and IDs are not exposed in key names. Keys from a scope share a Redis hash tag for atomic Lua execution. The scope revision must increase for every relevant change, including deletes; a page-local maximum revision is insufficient. A transitional global database revision is safe but invalidates more broadly. A revision must be a nonnegative JavaScript safe integer.

The authoritative loader starts after the cache read and returns the DTO and revision from one consistent database snapshot. It must use bounded SQL, pagination and a database statement timeout. Cache serialization is bounded after encoding; the repository must also avoid constructing enormous values on the main thread. Load errors propagate. Cached payloads never grant access, and permission revocation must be checked before a cache hit can be returned. Coalescing is inside this authorization boundary.

Default payload cap is 256 KiB, TTL is 13.5–15 seconds with jitter, maximum cacheable load duration is five seconds, and origin admission is eight simultaneous loads plus 64 queued requests. Queue wait is capped at 500 ms. Distinct outstanding keys are bounded too; retries cannot accumulate unbounded cache promises. Coalescing is per process, scoped by principal/resource, view and minimum revision. Other processes have their own bounded origin admission. `QUERY_BACKEND_BUSY` and `QUERY_REVISION_BEHIND` should become retryable HTTP 503 responses. Read-after-write requests must send the last committed revision to prevent an older cached view from replacing their mutation result.

## Revision and eviction safety

Each scope has a revision watermark and a random generation. A read atomically creates/reads this generation and compares the cached entry with the watermark and the caller's minimum revision. A miss retains the generation as its fill ticket.

Fill Lua requires the same generation and a revision at least as new as both the watermark and existing entry. It then advances the watermark and fills that page atomically. Invalidation only advances the watermark; other pages are rejected on their next read without keyspace scans. Duplicate and out-of-order events cannot reduce it.

Watermark TTL exceeds entry TTL and the cacheable load window. More importantly, expiry, eviction or a Redis restart changes/removes the generation: a late fill with the previous ticket is rejected even when the revision watermark itself disappeared. Surviving page keys with a different generation cannot be read. Redis timeouts can have ambiguous command outcomes, so all mutations here are idempotent disposable cache operations.

This is bounded eventual consistency. PostgreSQL and Redis are not one atomic transaction. Failed invalidations need the transactional outbox; while delivery health is stale, `canUseCache` bypasses both hits and fills. Outbox freshness is supplied by the owning application, not inferred from Redis availability. Durable replay and at-most-once Pub/Sub fanout are intentionally outside this cache module.

## Observability and verification

`redis.metrics()` reports success/failure/bypass/timeout/connection counts, concurrency, circuit state and cumulative latency buckets. `cache.metrics()` reports hit/miss/coalescing/fill/rejected-fill counts, oversized payloads, largest encoded payload, origin active/queued/rejected requests, revision failures and lag bypasses. Periodic `await redis.serverMetrics()` returns an allowlisted set of memory/eviction/hit counters, or `undefined` when disabled/unavailable/ACL-denied; never call it on each HTTP request. Export outbox lag from the delivery worker alongside these counters.

Close the runtime during application shutdown with `await redis.close()`. It immediately stops new commands and destroys its owned connection.

Run isolated tests against a disposable instance (never a shared production/default database):

```sh
MEWA_TEST_REDIS_URL=redis://127.0.0.1:56379 node --import tsx --test server/query-cache.test.ts
```

Tests use random namespaces and short TTLs. They cover disabled/offline fallback, bounded concurrency/queue waits, same-key coalescing, principal/filter separation, minimum revisions, oversize values, TTL expiry, delayed stale fills, duplicate/out-of-order invalidation, watermark eviction, circuit timeout/recovery, lag bypass, empty JSON values, disconnect/reconnect, final close and server metrics filtering. Without `MEWA_TEST_REDIS_URL`, real Redis cases are skipped and fallback tests still run.

Local verification on 2026-10-28 used a disposable Redis 8.6.1 at `127.0.0.1:56379`: all eight tests passed. A separate fault-injection check stopped and restarted that owned instance while a cache miss was in flight: reads fell back during the outage, the client reconnected, and the pre-restart fill was rejected after a fresh generation was populated. The pre-existing default Redis on port 6379 was not modified. These are local correctness checks, not production latency measurements or a production deployment.

`server/query-cache-integration.test.ts` exercises the actual HTTP routes. Its
15 cases cover owner separation, repeated hits, ordinary messages and foreign
owner writes retaining hits, relevant work/idea changes, expiry, withdrawn source
messages, fresh attention, awaited-hit revocation and ownership changes, delayed
origin fills, Redis fallback/reconnection, and both legacy and async pairs of
PostgreSQL coordinators sharing a canonical content version. All passed locally
with disposable Redis on 56379 and a UTF-8 PostgreSQL database on 55488.

```sh
MEWA_TEST_REDIS_URL=redis://127.0.0.1:56379 \
MEWA_TEST_DATABASE_URL=postgresql://mewa_test@127.0.0.1:55488/mewa_utf8_test \
node --import tsx --test server/query-cache-integration.test.ts
```

The current coordinator refreshes the authoritative PostgreSQL snapshot before
each HTTP request. Work and idea lists use **content-addressed scopes**, rather
than comparing cached content to every unrelated global commit. Their canonical
SHA-256 dependencies include the current owner/agent, authorized chat membership,
relevant raw rows, schedule/claim state, referenced source-message authorization
fields, and each idea's current expiry state. Only hashes of recursively frozen
rows are memoized; mutable or merely shallow-frozen objects are always rehashed.
Canonical object-field ordering makes a writer's JS state and a reader's JSONB
state agree across processes.

Within one immutable content scope the cache revision is zero. A changed
dependency selects a different scope; an old fill cannot become a new scope's
value. The origin loader rechecks dependencies before projection, and the HTTP
route rechecks dependencies and authorization synchronously after awaiting Redis.
On a mismatch it builds the current view. Page cursors remain content-bound;
the response's global committed revision and dynamic idea attention are attached
fresh after that final check. Thus unrelated writes retain hits without weakening
read-after-write or revocation behavior. Old content scopes expire within the
existing TTL limits; their number is bounded by recent scope changes and Redis's
memory limit, not a growing permanent index. Removing the fresh PostgreSQL
snapshot boundary in a later stage requires a repository snapshot/outbox-health
contract before these dependency checks can remain authoritative.

Local integration verification on 2026-10-28 used the isolated UTF-8
database `mewa_utf8_test` on PostgreSQL port 55488 and Redis port 56379. All 37
tests passed across query cache/unit integration, workspace/wake commands,
workspace PostgreSQL, API/worker roles, actual child-process shutdown and
transient fanout. This includes authorized worker drafts arriving over the API
WebSocket, leader takeover after SIGTERM, cache revocation during an awaited hit,
and Redis failure fallback. A separate 29-test browser/evidence run passed both
legacy and async private/group flows, full referenced-evidence reads, atomic body
persistence and Unicode pagination. These checks establish local correctness;
they do not establish production throughput or complete release acceptance.
After the content-addressed scope optimization, all 28 cache, dependency-hash,
HTTP/PostgreSQL integration and list-contract tests passed again.

## Worker progress and committed events

`server/state-fanout.ts` owns a separate subscription connection. It uses no
offline command queue, bounds initial connect/subscribe by the Redis timeout,
retries disconnected subscriptions at most once a second, and recovers the latest
snapshot after subscribing and every five seconds. Its two channels carry
committed revision notices and disposable worker presentation snapshots. A
512 KiB payload cap, 15-second TTL and five-second leader heartbeat bound transient
data. The coordinator coalesces progress changes for 50 ms. No historical messages,
payments or durable job authority are stored here.

The sole PostgreSQL worker leader obtains an epoch from
`mewa_background_epoch`. JSON encodes that bigint as a decimal string; Redis Lua
compares decimal length and lexicographic value without float precision loss.
A monotonically increasing sequence orders progress within the epoch. The
non-expiring epoch/sequence watermark rejects late writes even after the latest
snapshot expires. Namespaces must identify one database/environment; never point
two independent databases at the same namespace. The API validates the payload
and checks current conversation/owner access when constructing each viewer DTO.
Expired snapshots clear remote drafts and activities.

There are exactly **two non-expiring keys per namespace**: `state:revision` and
`{transient}:watermark`. The latter always has two fields (`epoch`, `sequence`),
overwritten on each publication; no user, request or leadership term adds another
permanent key. Namespaces are at most 96 characters, values at most 20 decimal
digits, so raw key/field/value text stays below 512 bytes per namespace, excluding
Redis object/allocator overhead. Query-cache scope watermarks expire after 30
seconds by default, and page entries within 15 seconds. Changing deployment
namespaces adds two permanent keys per old namespace; retire only the known old
namespace's keys after its processes stop. Do not use broad flush commands.

## Dedicated local deployment templates

For the current ECS host installation, use
`deploy/mewa-redis-container.service`: the read-only inventory on 2026-10-28
found Docker 26.1.3 and systemd 239, but **no `redis-server` binary**. The native
`deploy/mewa-redis.service` is therefore an alternative requiring a separately
installed, validated binary. For a fully containerized application, use
`deploy/compose.redis.yaml` instead. Both container choices use Redis 8 pinned
to a verified digest, for example
`MEWA_REDIS_IMAGE=redis:8-alpine@sha256:VERIFIED_DIGEST`. Resolve and test the
selected image for the ECS architecture, then record its digest and
`redis-server --version` in the release receipt. The floating `redis:8-alpine`
default is a template convenience, not a reproducible production pin. This
service remains separate from any existing host Redis on 6379.

### Container service for host API and worker

The host service uses Docker's **host network**, with Redis explicitly bound to
`127.0.0.1:6381`; the host API/worker connect directly to that loopback endpoint.
It creates no bridge network and publishes no ports. Do not substitute the
Compose internal-network endpoint for host processes. Docker runs the Redis
process as the image's `redis` user, with a read-only root filesystem, a 16 MiB
temporary directory, dropped capabilities, no privilege escalation, 64 process
slots and a **128 MiB memory/swap ceiling**. The 64 MiB dataset limit is in
`redis.conf`. The container receives only read-only config and ACL-hash mounts;
it receives neither the application environment nor the plaintext Redis URL.

Prepare the following files during the reviewed rollout; these commands are
instructions, not evidence that anything has been installed on ECS:

```sh
# New directory/files only; the credential generator refuses existing paths.
install -d -m 0700 -o root -g root /etc/mewa/redis
python3 deploy/configure-mewa-redis.py \
  --acl-file /etc/mewa/redis/users.acl --env-file /etc/mewa/redis.env \
  --endpoint redis://127.0.0.1:6381/0
install -m 0644 -o root -g root deploy/redis.conf /etc/mewa/redis/redis.conf
chmod 0644 /etc/mewa/redis/users.acl
chown root:mewa /etc/mewa/redis.env
chmod 0640 /etc/mewa/redis.env
install -m 0600 -o root -g root deploy/redis-container.env.example /etc/mewa/redis/container.env
install -d -m 0755 -o root -g root /usr/local/libexec
install -m 0644 -o root -g root deploy/mewa-redis-container-cleanup.py /usr/local/libexec/mewa-redis-container-cleanup.py
```

Replace the image placeholder in `container.env` with the verified official
`redis:8-alpine@sha256:...` (or `redis:8@sha256:...`) reference, and pre-pull that
exact reference for the ECS architecture. This host unit verifies Linux amd64
at startup and uses `--pull never`; it does not fetch a new image while starting.
Record the digest, architecture and `redis-server --version`. The image file contains only
`MEWA_REDIS_IMAGE`, no application secrets. ACL mode 0644 allows the unprivileged
container user to read the bind-mounted hash file; its host parent stays 0700.
The plaintext `/etc/mewa/redis.env` stays 0640 `root:mewa` and is loaded only by
the host API/worker units. Do not display it or use it as the Redis container's
`--env-file`. The root systemd manager reads `EnvironmentFile` before starting
the API/worker as `mewa`; those processes do not need access to the root-only
Redis config directory. Docker's root daemon resolves the individual bind
sources; the container UID reads the 0644 files through their container paths,
without traversing the host's 0700 directory. The cleanup helper is root-owned,
0644, and invoked by `/usr/bin/python3`; no executable permission is needed.

When Docker Hub is unavailable on ECS, pull the selected official **amd64
manifest digest** on a trusted machine, save its image, and transfer the archive
without changing Docker daemon mirrors. Docker 26's classic `save`/`load` does
not preserve `RepoDigests`: the [official loader restores tags from the archive](https://github.com/moby/moby/blob/v26.1.3/image/tarexport/load.go),
so the original repository digest reference may be unavailable after import.
In this offline mode, set `MEWA_REDIS_IMAGE=sha256:<full-config-image-ID>`;
floating tags remain rejected. Before installation, verify the official
architecture manifest's digest, its `config.digest` matching the local image
ID, the archive SHA-256 before and after transfer, and the imported image's
identical ID and Linux amd64 architecture. Preserve that complete
**official manifest → config/image ID → archive hash → imported image ID**
chain in the deployment receipt. The unit validates the immutable reference and
installed architecture, but cannot itself prove that an arbitrary supplied
image ID came from the official registry; that provenance check is a rollout
prerequisite. This mode installs no temporary registry and changes no other
service or Docker configuration.

Before enabling the unit, verify `/usr/bin/docker`, `/usr/bin/python3`, the local
Docker socket, the selected image, and that port 6381 and container name
`mewa-redis-cache` are unused. Run
`systemd-analyze verify deploy/mewa-redis-container.service` on the target Linux
host, then install the file under `/etc/systemd/system/`, reload systemd and
start `mewa-redis-container.service` during rollout. Check its journal, an
anonymous loopback `PING` returning `NOAUTH`, and authenticated cache/fanout
behavior through the app. `Type=simple` means an active systemd unit alone does
not establish that Redis has finished starting. Never start both Redis service
templates on the same port.

The fixed container name deliberately **refuses an existing container**; there
is no pre-start `docker rm`. A private runtime CID file ties `ExecStop` and
`ExecStopPost` to the container created by that start, so a name conflict cannot
stop an unrelated container. The helper rejects names/short IDs, allows only a
complete 64-character Docker ID, bounds graceful stop to 10 seconds (15-second
command deadline), and bounds post-stop removal to five seconds. Post-stop also
runs after an abnormal Docker CLI exit, when systemd 239 may skip `ExecStop`.
Already-removed containers are handled idempotently. On a real Docker error or
timeout, cleanup fails and preserves the CID through `RuntimeDirectoryPreserve=yes`
for a later retry; successful cleanup deletes the CID so the next start can
create it. The runtime directory itself remains private and is cleared at
reboot. The [Docker CID-file behavior](https://docs.docker.com/reference/cli/docker/container/run/#capture-container-id---cidfile)
and [systemd 239 command substitution](https://github.com/systemd/systemd/blob/v239/man/systemd.service.xml)
are used without newer unit syntax. If Docker or the CLI dies with an uncertain
outcome before a complete CID was written, inspect the service label and image
before any manual cleanup; do not delete a same-name container just to make
restart succeed. After a Docker service outage or three failures within 60
seconds, verify Docker recovery, then use `systemctl reset-failed
mewa-redis-container.service` and `systemctl start mewa-redis-container.service`;
the unit does not promise automatic recovery from a stopped dependency.
This is disposable cache storage: a clean stop removes this container, with no
RDB/AOF or data volume. The 2026-10-28 available-memory reading of about 555 MiB
is a point-in-time inventory, not proof that a 2 GiB host has sufficient steady
state capacity for the complete API/worker/PG/Redis deployment.

Local verification on 2026-10-28 parsed the unit's start/stop commands and ran
the pinned official Redis 8 image on an isolated test name and loopback port
56381. Digest enforcement, real config/ACL loading, memory/user/read-only mount
settings, loopback-only listening, anonymous denial, application authentication,
foreign-key denial, same-name conflict refusal and CID-based clean stop/removal
all passed. Temporary files and the test container were removed. The local
macOS host has no systemd manager; command/INI syntax checks and the Docker
exercise do **not** replace `systemd-analyze verify` or a service start on the
target Linux host. No production service was installed or started by this test.

The repeatable checks live in `deploy/test_redis_container.py`. CI's existing
`python3 -m unittest discover -s deploy -p 'test_*.py'` runs eight lightweight
failure and command-contract checks without Docker. A ninth test is
explicitly opt-in: it starts two short-lived instances sequentially, kills only
its own Docker CLI to exercise post-stop cleanup, then verifies same-name
restart and ordinary stop. All nine passed locally on 2026-10-28 in under one
second, with no surviving test containers. It requires the pinned image to be
preloaded and loopback test port 56381 to be free:

```sh
MEWA_TEST_REDIS_CONTAINER=1 \
MEWA_TEST_REDIS_CONTAINER_IMAGE=redis:8-alpine@sha256:VERIFIED_DIGEST \
python3 -m unittest discover -s deploy -p 'test_redis_container.py' -v
```

### Server version requirements

The configuration and generated ACL have explicit version dependencies:

| Template dependency | Minimum Redis version | Official reference |
| --- | --- | --- |
| `maxmemory-clients 16mb` aggregate client-memory limit | 7.0 | [Client eviction](https://redis.io/docs/latest/develop/reference/clients/#client-eviction) |
| Generated ACL grants `+client\|setinfo` | 7.2.0 | [CLIENT SETINFO](https://redis.io/docs/latest/commands/client-setinfo/) |
| Official Node Redis client support | 7.2 | [Supported server versions](https://github.com/redis/node-redis/blob/master/packages/redis/README.md#supported-redis-versions) |

Thus **7.2 is the compatibility floor for these templates together**, while Redis
8 is the deployment choice tested for this release. A version number alone does
not prove that the exact binary accepts the complete config and ACL.
`deploy/mewa-redis.service` currently names `/usr/bin/redis-server`; that path
does not assert its version. Use the host unit only after checking the actual
binary version and testing that binary with the config, generated ACL, cache and
fanout on an acceptance host:

```sh
/exact/path/redis-server --version
MEWA_TEST_REDIS_SERVER=/exact/path/redis-server \
node --import tsx --test server/redis-deployment.test.ts
```

The test starts a disposable process on a random loopback port; it is not part
of the read-only production version inventory. If the system binary is older or
fails validation, use the pinned container, or install a separately versioned
compatible binary and point this dedicated unit at its exact path. Do not
replace or reconfigure the existing Redis service, or remove the client-memory
limit/ACL commands merely to make an older binary start.

### Native binary alternative

Choose this path instead of the Docker service only after installing and
validating a compatible Redis binary. Its group-based ACL permissions below
apply to the native `mewa-redis` account, not the container UID.

`deploy/redis.conf` uses loopback port **6381**, `maxmemory 64mb`, `volatile-lru`,
64 client slots, a 16 MiB aggregate client-memory limit, 2 MiB per-client output
limits and no RDB/AOF. `deploy/mewa-redis.service` runs a dedicated
unprivileged `mewa-redis` account with a 128 MiB cgroup ceiling. This does not reuse
or change an existing service on 6379. Install the configuration under
`/etc/mewa/redis/`; make that directory readable only by root and `mewa-redis`.
The 64 MiB dataset limit leaves room under the cgroup for Redis buffers and
allocator overhead; monitor RSS and reconnects rather than assuming dataset
memory is the entire process footprint. The chosen eviction policy preserves
keys without TTL as specified in the [Redis eviction documentation](https://redis.io/docs/latest/develop/reference/eviction/).

Create credentials into **new files** using the generator. It generates a random
256-bit secret, writes its SHA-256 ACL form and a private runtime URL, refuses to
overwrite files, and never prints the password or URL. Passwords are not command
arguments. The account grants only namespace keys/channels and commands required
by the cache/fanout clients, following [Redis ACL rules](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/).

```sh
python3 deploy/configure-mewa-redis.py \
  --acl-file /etc/mewa/redis/users.acl --env-file /etc/mewa/redis.env
```

The new files start at mode 0600. Set ACL ownership to `root:mewa-redis` and mode
0640; set the runtime environment to `root:mewa`, mode 0640. The API and worker
service templates optionally load `/etc/mewa/redis.env`. Install the Redis unit
and config, verify configuration and the app ACL on the acceptance host, then
start this dedicated service during the reviewed rollout. The generated app ACL
has no administrative, flush, foreign-key or unrestricted Pub/Sub permissions.
Use a separate observer for `INFO`; the application sampler tolerates its denial.

### Compose alternative

For Compose, create an owner-only `deploy/redis-secrets` directory and generate
its ignored files with the container endpoint:

```sh
python3 deploy/configure-mewa-redis.py \
  --acl-file deploy/redis-secrets/users.acl \
  --env-file deploy/redis-secrets/runtime.env \
  --endpoint redis://mewa-redis:6381/0
```

Keep `runtime.env` at 0600. The ACL contains a hash only; set that file to 0644
inside the owner-only directory so the container's unprivileged Redis user can
read its read-only bind mount. Add `-f deploy/compose.redis.yaml` to the existing
Compose file list. It supplies a dedicated internal cache network and only
publishes `127.0.0.1:6381`. Pin `MEWA_REDIS_IMAGE` to a verified image digest for
the release. Its liveness check expects an anonymous `NOAUTH`; application
authentication is verified separately by the integration test. Validate with
`docker compose ... config --quiet` so rendered credential values are not printed.

The local deployment test starts an owned Redis on a random loopback port using
this config and generated ACL. It passed cache fill/hit, fanout, anonymous denial,
foreign-key denial and credential-file permissions. It did not start or change
any host service, container or production Redis.

```sh
MEWA_TEST_REDIS_SERVER=/path/to/redis-server \
node --import tsx --test server/redis-deployment.test.ts
```

`server/state-outbox.ts` persists committed revision events in the business
transaction and dispatches them through short `SKIP LOCKED` claims. API instances
do not dispatch. Each worker ticks the dispatcher every 500 ms independently of
execution leadership; Redis failure retains the event with backoff. Subscriber
events prompt authoritative committed-state refresh, while the two-second API
socket refresh remains the fallback. Metrics include outbox pending/oldest age,
published/retried counts, and fanout connections, received/rejected/invalid/expired
snapshots. Live progress may disappear during Redis outages; business reads and
writes continue using PostgreSQL.

Local validation on 2026-10-28 passed five fanout cases including interrupted
subscriptions, latest-key recovery, payload rejection, TTL cleanup and epoch
ordering above JavaScript's safe-integer boundary. Two real PostgreSQL/Redis role
tests verified API-only queuing, one worker leader, standby takeover, durable API
WebSocket updates, streaming draft/avatar delivery, owner isolation and outbox
delivery. A separate subprocess test verified explicit entry roles and graceful
SIGTERM/restart leadership. These are isolated local checks, not deployment proof.

```sh
MEWA_TEST_REDIS_URL=redis://127.0.0.1:56379 \
MEWA_TEST_DATABASE_URL=postgresql://mewa_test@127.0.0.1:55487/postgres \
node --import tsx --test server/state-fanout.test.ts server/runtime-role-postgres.test.ts server/runtime-role-process.test.ts
```
