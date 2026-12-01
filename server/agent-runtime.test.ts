import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import test from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculate, createAgentRuntime, isPublicAddress, type PinnedRequest, type RuntimeResponse, type RuntimeSpawn } from "./agent-runtime.js";

const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];
function response(text: string, headers: RuntimeResponse["headers"] = { "content-type": "text/html" }, status = 200): RuntimeResponse {
  return { body: Buffer.from(text), headers, status };
}

test("capabilities advertise only configured tools; time uses the requested IANA timezone", async () => {
  const runtime = createAgentRuntime({ env: {}, now: () => new Date("2026-10-11T10:20:30Z") });
  assert.deepEqual(runtime.definitions.map(tool => tool.function.name), ["get_current_time", "calculate", "web_fetch"]);
  const clock = await runtime.execute("get_current_time", { timezone: "Asia/Shanghai" });
  assert.equal(clock.utc, "2026-10-11T10:20:30.000Z");
  assert.match(String(clock.local), /18:20:30/);
  assert.equal((await runtime.execute("get_current_time", { timezone: "not-a-timezone" })).code, "INVALID_ARGUMENTS");
  assert.equal((await runtime.execute("get_current_time", { timezone: "UTC", extra: true })).code, "INVALID_ARGUMENTS");
  assert.equal((await runtime.execute("run_code", { code: "print(1)" })).code, "UNAVAILABLE");
  const offline = createAgentRuntime({ env: { MEWA_AGENT_WEB_ENABLED: "false", MEWA_BRAVE_SEARCH_API_KEY: "configured-secret" } });
  assert.deepEqual(offline.definitions.map(tool => tool.function.name), ["get_current_time", "calculate"]);
  assert.equal((await offline.execute("web_fetch", { url: "https://example.com" })).code, "UNAVAILABLE");
});

test("calculator observes precedence and bounded math without interpreting host code", async () => {
  for (const [expression, value] of [
    ["2 + 3 * (4 - 1)", 11], ["-2 ^ 2", -4], ["2 ** 3 ** 2", 512], ["2^-2", 0.25],
    ["1e3 / 4", 250], ["max(2, min(8, 4))", 4], ["sqrt(9) + pow(2, 3)", 11], ["log10(100)", 2], ["cos(0)", 1],
  ] as [string, number][]) assert.equal(calculate(expression), value);
  const runtime = createAgentRuntime({ env: {} });
  for (const expression of ["process.env", "globalThis", "1; process.exit()", "constructor()", "__proto__(1)", "2(3)", "Math.sqrt(2)", "1/0", "sqrt(-1)", "2**100000000", "(".repeat(100) + "1" + ")".repeat(100), "sin(1,2)", "1e999", ""]) {
    assert((await runtime.execute("calculate", { expression })).error, expression);
  }
});

test("SSRF range policy rejects private, metadata, mapped, transition and documentation addresses", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "127.0.0.1", "169.254.169.254", "100.100.100.200", "172.16.1.2", "192.168.1.1",
    "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "2001::1", "2001:db8::1", "3fff::1",
  ]) assert.equal(isPublicAddress(address), false, address);
  for (const address of ["1.1.1.1", "8.8.8.8", "93.184.215.14", "2606:4700:4700::1111", "2001:4860:4860::8888"]) assert.equal(isPublicAddress(address), true, address);
});

test("unsafe schemes, credentials, encoded private IPs and non-web ports never reach transport", async () => {
  let calls = 0;
  const runtime = createAgentRuntime({ env: {}, lookup: publicLookup, request: async () => { calls++; return response("unreachable"); } });
  for (const url of [
    "file:///etc/passwd", "ftp://example.com", "http://127.1", "http://2130706433", "http://0x7f000001", "http://0177.0.0.1",
    "http://[::ffff:7f00:1]", "http://[::1]", "https://user:SECRET@example.com", "http://localhost.", "http://service.internal", "http://example.com:2375",
  ]) {
    const result = await runtime.execute("web_fetch", { url });
    assert.equal(result.code, "UNSAFE_URL", url);
    assert(!JSON.stringify(result).includes("SECRET"));
  }
  assert.equal(calls, 0);
});

test("all DNS records must be public and the HTTP transport receives the verified IP", async () => {
  let calls = 0;
  const mixed = createAgentRuntime({ env: {}, lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }], request: async () => { calls++; return response("bad"); } });
  assert.equal((await mixed.execute("web_fetch", { url: "https://example.com" })).code, "UNSAFE_URL");
  assert.equal(calls, 0);
  let request!: PinnedRequest;
  const safe = createAgentRuntime({ env: {}, lookup: publicLookup, request: async input => { request = input; return response('<html><title>A &amp; B</title><script>SECRET_SCRIPT</script><style>SECRET_CSS</style><h1>Hi</h1><p>Real text &#x1F642;</p></html>'); } });
  const result = await safe.execute("web_fetch", { url: "https://example.com/article#fragment" });
  assert.deepEqual(request.address, { address: "93.184.215.14", family: 4 });
  assert.equal(request.url.hostname, "example.com");
  assert(!Object.keys(request.headers).some(key => /cookie|authorization/i.test(key)));
  assert.equal(result.url, "https://example.com/article");
  assert.equal(result.title, "A & B");
  assert.match(String(result.text), /Real text 🙂/);
  assert(!String(result.text).includes("SECRET"));
  assert.equal(result.untrusted, true);
});

test("redirects revalidate DNS and private redirect targets; rebinding cannot connect twice", async () => {
  for (const location of ["http://169.254.169.254/latest/meta-data", "http://[::1]/private", "http://192.168.1.1/admin", "https://user:SECRET@example.com/"]) {
    let calls = 0;
    const runtime = createAgentRuntime({ env: {}, lookup: publicLookup, request: async () => { calls++; return response("", { location }, 302); } });
    assert.equal((await runtime.execute("web_fetch", { url: "https://example.com" })).code, "UNSAFE_URL");
    assert.equal(calls, 1);
  }
  let lookups = 0; let calls = 0;
  const rebind = createAgentRuntime({ env: {}, lookup: async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }], request: async () => { calls++; return response("", { location: "/second" }, 302); } });
  assert.equal((await rebind.execute("web_fetch", { url: "https://example.com" })).code, "UNSAFE_URL");
  assert.equal(lookups, 2); assert.equal(calls, 1);
});

test("web bounds redirects, bytes, formats, malformed HTML and cancellation", async () => {
  const make = (request: (input: PinnedRequest) => Promise<RuntimeResponse>) => createAgentRuntime({ env: {}, lookup: publicLookup, request });
  let calls = 0;
  const loop = make(async () => { calls++; return response("", { location: "/next" }, 302); });
  assert.equal((await loop.execute("web_fetch", { url: "https://example.com" })).code, "REDIRECT_LIMIT");
  assert.equal(calls, 4);
  assert.equal((await make(async () => response("x".repeat(2 * 1024 * 1024 + 1))).execute("web_fetch", { url: "https://example.com" })).code, "RESPONSE_TOO_LARGE");
  assert.equal((await make(async () => response("pdf", { "content-type": "application/pdf" })).execute("web_fetch", { url: "https://example.com" })).code, "UNSUPPORTED_CONTENT");
  const malformed = await make(async () => response("<".repeat(200_000))).execute("web_fetch", { url: "https://example.com" });
  assert.equal(malformed.truncated, false); assert.equal(String(malformed.text).length, 200_000);
  const abort = new AbortController();
  const waiting = createAgentRuntime({ env: {}, lookup: () => new Promise(() => {}) });
  const promise = waiting.execute("web_fetch", { url: "https://example.com" }, abort.signal);
  abort.abort();
  assert.equal((await promise).code, "CANCELLED");
});

test("modern HTML can exceed 256 KiB while extracted text remains bounded, and rate limits are explicit", async () => {
  const runtime = createAgentRuntime({ env: {}, lookup: publicLookup, request: async input => {
    assert.equal(input.maxBytes, 2 * 1024 * 1024);
    return response('<html><title>Official status</title><script>' + ' '.repeat(300_000) + '</script><body>Deliveries begin in December.</body></html>');
  } });
  const page = await runtime.execute("web_fetch", { url: "https://example.com/status" });
  assert.equal(page.error, undefined); assert.equal(page.truncated, false);
  assert.match(String(page.text), /Deliveries begin in December/);
  const limited = createAgentRuntime({ env: {}, lookup: publicLookup, request: async () => response('rate limited', {}, 429) });
  assert.equal((await limited.execute("web_fetch", { url: "https://example.com" })).code, "HTTP_RATE_LIMITED");
});

test("Brave uses the official API, returns real response data and never forwards its secret on redirects", async () => {
  const key = "PRIVATE_BRAVE_TOKEN";
  let sent!: PinnedRequest;
  const runtime = createAgentRuntime({ env: { MEWA_BRAVE_SEARCH_API_KEY: key }, lookup: publicLookup, request: async input => {
    sent = input;
    return response(JSON.stringify({ web: { results: [{ title: "<b>Source</b>", url: "https://example.com/source", description: "A real response" }, { title: "Private", url: "http://127.0.0.1" }] } }), { "content-type": "application/json" });
  } });
  const result = await runtime.execute("web_search", { query: "Mewa test", count: 3 });
  assert.equal(sent.url.origin, "https://api.search.brave.com");
  assert.equal(sent.url.pathname, "/res/v1/web/search");
  assert.equal(sent.url.searchParams.get("q"), "Mewa test");
  assert.equal(sent.headers["X-Subscription-Token"], key);
  assert.deepEqual(result.results, [{ title: "Source", url: "https://example.com/source", description: "A real response" }]);
  assert(!JSON.stringify(result).includes(key));
  let calls = 0;
  const redirect = createAgentRuntime({ env: { MEWA_BRAVE_SEARCH_API_KEY: key }, lookup: publicLookup, request: async () => { calls++; return response("", { location: "https://other.example/" }, 301); } });
  assert.equal((await redirect.execute("web_search", { query: "hello" })).code, "REDIRECT_LIMIT");
  assert.equal(calls, 1);
  const failure = createAgentRuntime({ env: { MEWA_BRAVE_SEARCH_API_KEY: key }, lookup: async () => { throw new Error(`http://localhost ${key}`); } });
  assert.deepEqual(await failure.execute("web_search", { query: "hello" }), { error: "工具运行未完成，请稍后重试。", code: "TOOL_FAILED" });
});

const doubaoResult = () => response(JSON.stringify({
  ResponseMetadata: { RequestId: "202610120001" },
  Result: { ErrorCode: 0, TotalDocCount: 20, Documents: [
    { Title: "<b>Official source</b>", Url: "https://example.com/article", Snippet: [{ Type: "text", Text: "First excerpt" }, { Type: "image", Image: { ImageUrl: "https://example.com/image" } }, { Type: "text", Text: "Second excerpt" }] },
    { Title: "Private", Url: "http://127.0.0.1", Snippet: [] },
  ] },
}), { "content-type": "application/json" });
function doubaoFixture(t: { after: (fn: () => void) => void }, limit = "500") {
  const directory = mkdtempSync(join(tmpdir(), "mewa-doubao-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, env: { MEWA_DOUBAO_SEARCH_API_KEY: "PRIVATE_DOUBAO_TOKEN", MEWA_AGENT_SEARCH_PROVIDER: "doubao", MEWA_DOUBAO_SEARCH_USAGE_DIR: directory, MEWA_DOUBAO_SEARCH_MONTHLY_LIMIT: limit } };
}

test("Doubao Global sends authenticated POST JSON and maps real snippets into the existing search contract", async t => {
  const { env } = doubaoFixture(t);
  let sent!: PinnedRequest;
  const runtime = createAgentRuntime({ env, lookup: publicLookup, request: async input => { sent = input; return doubaoResult(); } });
  assert.match(runtime.capabilities.find(item => item.name === "web_search")!.description, /豆包 Global/);
  assert.equal((runtime.definitions.find(item => item.function.name === "web_search")!.function.parameters.properties as Record<string, { maxLength: number }>).query.maxLength, 100);
  const result = await runtime.execute("web_search", { query: "豆包 搜索", count: 3 });
  assert.equal(sent.method, "POST");
  assert.equal(sent.url.href, "https://open.feedcoopapi.com/search_api/global_search");
  assert.equal(sent.headers.Authorization, `Bearer ${env.MEWA_DOUBAO_SEARCH_API_KEY}`);
  assert.equal(sent.headers["Content-Type"], "application/json");
  assert.equal(sent.headers["Content-Length"], String(sent.body!.length));
  assert.deepEqual(JSON.parse(sent.body!.toString()), { SearchType: "web", Query: "豆包 搜索", DocCount: 3, MaxSnippetLength: 500, EnableWaiting: true, MaxWaitTime: 1000 });
  assert.deepEqual(result.results, [{ title: "Official source", url: "https://example.com/article", description: "First excerpt\nSecond excerpt" }]);
  assert.equal(result.provider, "doubao-global"); assert.equal(result.untrusted, true); assert.equal(result.requestId, "202610120001");
  assert(!JSON.stringify(result).includes(env.MEWA_DOUBAO_SEARCH_API_KEY));
});

test("explicit Doubao selection hides search without its key and does not fall back to Brave", async () => {
  for (const env of [
    { MEWA_AGENT_SEARCH_PROVIDER: "doubao", MEWA_BRAVE_SEARCH_API_KEY: "BRAVE" },
    { MEWA_AGENT_SEARCH_PROVIDER: "unknown", MEWA_BRAVE_SEARCH_API_KEY: "BRAVE" },
    { MEWA_AGENT_WEB_ENABLED: "false", MEWA_DOUBAO_SEARCH_API_KEY: "DOUBAO" },
  ]) assert.equal((await createAgentRuntime({ env }).execute("web_search", { query: "test" })).code, "UNAVAILABLE");
  const automatic = createAgentRuntime({ env: { MEWA_DOUBAO_SEARCH_API_KEY: "DOUBAO", MEWA_BRAVE_SEARCH_API_KEY: "BRAVE" } });
  assert.match(automatic.capabilities.find(item => item.name === "web_search")!.description, /豆包/);
});

test("an echoed credential in provider metadata is never returned as a request ID", async t => {
  const { env } = doubaoFixture(t);
  const runtime = createAgentRuntime({ env, lookup: publicLookup, request: async () => response(JSON.stringify({ ResponseMetadata: { RequestId: env.MEWA_DOUBAO_SEARCH_API_KEY }, Result: { ErrorCode: 0, Documents: [] } })) });
  const result = await runtime.execute("web_search", { query: "test" });
  assert.deepEqual(result.results, []); assert.equal(result.requestId, undefined);
  assert(!JSON.stringify(result).includes(env.MEWA_DOUBAO_SEARCH_API_KEY));
});

test("Doubao validates length and count before spending quota or making requests", async t => {
  const { env, directory } = doubaoFixture(t);
  let calls = 0;
  const runtime = createAgentRuntime({ env, lookup: publicLookup, request: async () => { calls++; return doubaoResult(); } });
  for (const args of [{ query: "" }, { query: "x".repeat(101) }, { query: "test", count: 0 }, { query: "test", count: 6 }, { query: "test", SearchType: "image" }]) {
    assert.equal((await runtime.execute("web_search", args)).code, "INVALID_ARGUMENTS");
  }
  assert.equal(calls, 0); assert.deepEqual(readdirSync(directory), []);
});

test("Doubao rejects redirect, HTTP, metadata, business and malformed responses without leaking keys or falling back", async t => {
  const { env } = doubaoFixture(t);
  const secret = env.MEWA_DOUBAO_SEARCH_API_KEY;
  const cases: [RuntimeResponse, string][] = [
    [response("", { location: "https://other.example" }, 307), "REDIRECT_LIMIT"],
    [response(secret, {}, 403), "HTTP_ERROR"],
    [response(JSON.stringify({ ResponseMetadata: { Error: { CodeN: 700901, Message: secret } }, Result: null })), "SEARCH_PROVIDER_ERROR"],
    [response(JSON.stringify({ Result: { ErrorCode: 10412, ErrorMsg: secret } })), "SEARCH_PROVIDER_ERROR"],
    [response(JSON.stringify({ Result: { ErrorCode: 700429 } })), "SEARCH_PROVIDER_ERROR"],
    [response(JSON.stringify({ Result: null })), "SEARCH_RESPONSE_INVALID"],
    [response(JSON.stringify({ Result: { ErrorCode: 0, Documents: {} } })), "SEARCH_RESPONSE_INVALID"],
    [response("not json"), "TOOL_FAILED"],
  ];
  for (const [reply, code] of cases) {
    let calls = 0;
    const runtime = createAgentRuntime({ env: { ...env, MEWA_BRAVE_SEARCH_API_KEY: "BRAVE" }, lookup: publicLookup, request: async input => { calls++; assert.equal(input.url.hostname, "open.feedcoopapi.com"); return reply; } });
    const result = await runtime.execute("web_search", { query: "test" });
    assert.equal(result.code, code); assert.equal(calls, 1); assert(!JSON.stringify(result).includes(secret));
  }
});

test("monthly search reservations survive runtime recreation, share concurrent capacity and reset at Shanghai month boundary", async t => {
  const { env, directory } = doubaoFixture(t, "2");
  let date = new Date("2026-10-31T15:59:59Z"); let calls = 0;
  const make = () => createAgentRuntime({ env, now: () => date, lookup: publicLookup, request: async () => { calls++; return doubaoResult(); } });
  const results = await Promise.all(Array.from({ length: 6 }, () => make().execute("web_search", { query: "test" })));
  assert.equal(results.filter(result => result.results).length, 2);
  assert.equal(results.filter(result => result.code === "SEARCH_QUOTA_EXHAUSTED").length, 4);
  assert.equal(calls, 2); assert.equal(readdirSync(join(directory, "2026-10")).length, 2);
  assert.equal((await make().execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_EXHAUSTED");
  date = new Date("2026-10-31T16:00:00Z");
  assert((await make().execute("web_search", { query: "test" })).results); assert.equal(calls, 3);
  assert.equal(readdirSync(join(directory, "2026-11")).length, 1);
});

test("ambiguous provider failures keep their reservation; blocked DNS and pre-cancelled searches spend none", async t => {
  const { env, directory } = doubaoFixture(t, "1");
  let calls = 0;
  const blocked = createAgentRuntime({ env, lookup: async () => [{ address: "198.18.1.144", family: 4 }], request: async () => { calls++; return doubaoResult(); } });
  assert.equal((await blocked.execute("web_search", { query: "test" })).code, "UNSAFE_URL");
  const runtime = createAgentRuntime({ env, lookup: publicLookup, request: async () => { calls++; throw new Error(env.MEWA_DOUBAO_SEARCH_API_KEY); } });
  const abort = new AbortController(); abort.abort();
  assert.equal((await runtime.execute("web_search", { query: "test" }, abort.signal)).code, "CANCELLED");
  assert.deepEqual(readdirSync(directory), []);
  assert.equal((await runtime.execute("web_search", { query: "test" })).code, "TOOL_FAILED");
  assert.equal((await runtime.execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_EXHAUSTED");
  assert.equal(calls, 1);
});

test("free search quota cannot be disabled, enlarged past 500, or silently bypassed when storage fails", async t => {
  const { env } = doubaoFixture(t);
  let calls = 0;
  for (const limit of ["501", "-1", "NaN", "1.5", "0"]) {
    const runtime = createAgentRuntime({ env: { ...env, MEWA_DOUBAO_SEARCH_MONTHLY_LIMIT: limit }, lookup: publicLookup, request: async () => { calls++; return doubaoResult(); } });
    assert.equal((await runtime.execute("web_search", { query: "test" })).code, limit === "0" ? "SEARCH_QUOTA_EXHAUSTED" : "SEARCH_QUOTA_CONFIG");
  }
  const runtime = createAgentRuntime({ env: { ...env, MEWA_DOUBAO_SEARCH_USAGE_DIR: join(import.meta.dirname, "agent-runtime.ts", "invalid") }, lookup: publicLookup, request: async () => { calls++; return doubaoResult(); } });
  assert.equal((await runtime.execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_UNAVAILABLE");
  assert.equal(calls, 0);
});

test("HTTPS DNS pins its trusted resolver, sends no search key, and still rejects private results", async t => {
  const { env } = doubaoFixture(t);
  for (const address of ["93.184.215.14", "127.0.0.1"]) {
    let searchCalls = 0; let dnsCalls = 0;
    const runtime = createAgentRuntime({ env: { ...env, MEWA_AGENT_WEB_DNS: "cloudflare" }, request: async input => {
      if (input.url.hostname === "cloudflare-dns.com") {
        dnsCalls++; assert.equal(input.address.address, "1.1.1.1");
        assert(!JSON.stringify(input.headers).includes(env.MEWA_DOUBAO_SEARCH_API_KEY));
        assert.equal(input.url.searchParams.get("name"), "open.feedcoopapi.com");
        return response(JSON.stringify({ Status: 0, Answer: input.url.searchParams.get("type") === "1" ? [{ type: 1, data: address }] : [] }));
      }
      searchCalls++; assert.equal(input.address.address, address); return doubaoResult();
    } });
    const result = await runtime.execute("web_search", { query: "test" });
    assert.equal(dnsCalls, 2);
    assert.equal(searchCalls, address === "127.0.0.1" ? 0 : 1);
    if (address === "127.0.0.1") assert.equal(result.code, "UNSAFE_URL"); else assert(result.results);
  }
});

function fakeDocker(start: (child: ChildProcessWithoutNullStreams, close: (code: number) => void) => void = (child, close) => { child.stdout.emit("data", Buffer.from("42\n")); close(0); }, settings: { inspect?: Record<string, unknown>; cleanupFails?: boolean } = {}) {
  const calls: { args: string[]; input: string; killed: boolean }[] = [];
  let startExitCode = 0;
  const spawn: RuntimeSpawn = (command, args, options) => {
    assert.equal(command, "docker"); assert.equal(options.shell, false);
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const call = { args, input: "", killed: false }; calls.push(call);
    let closed = false;
    const close = (code: number) => { if (!closed) { closed = true; if (args[0] === "start") startExitCode = code; queueMicrotask(() => child.emit("close", code)); } };
    child.kill = () => { call.killed = true; close(137); return true; };
    child.stdin.on("data", chunk => { call.input += chunk; });
    child.stdin.on("finish", () => {
      if (args[0] === "start") start(child, close);
      else if (args[0] === "inspect") { child.stdout.emit("data", Buffer.from(JSON.stringify(settings.inspect ?? { Status: "exited", ExitCode: startExitCode, Error: "" }))); close(0); }
      else if (args[0] === "rm" && settings.cleanupFails) { child.stderr.emit("data", Buffer.from("http://PRIVATE_DAEMON:SECRET internal error")); close(1); }
      else { child.stdout.emit("data", Buffer.from("container-id\n")); close(0); }
    });
    return child;
  };
  return { calls, spawn };
}
const codeEnv = { MEWA_AGENT_CODE_ENABLED: "true", MEWA_AGENT_CODE_TIMEOUT_MS: "100", MEWA_AGENT_CODE_CONCURRENCY: "1" };

test("code execution creates a restricted task container, sends code only on stdin and always removes it", async () => {
  const docker = fakeDocker();
  const runtime = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: docker.spawn });
  const source = "print(6 * 7) # $(touch /tmp/NEVER)";
  assert.deepEqual(await runtime.execute("run_code", { code: source }), { language: "python", stdout: "42\n", stderr: "", exitCode: 0, isolated: true, ephemeral: true });
  assert.deepEqual(docker.calls.map(call => call.args[0]), ["create", "start", "inspect", "rm"]);
  const args = docker.calls[0].args;
  for (const flag of ["--network=none", "--read-only", "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--cpus=0.5", "--memory=128m", "--memory-swap=128m", "--pids-limit=32", "--pull=never", "--ipc=none", "--log-driver=none"]) assert(args.includes(flag), flag);
  assert(args.some(flag => flag.startsWith("--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m")));
  assert(!args.some(flag => ["--volume", "--mount", "--privileged", "--env-file"].includes(flag)));
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY"]) {
    assert(args.includes(`--env=${key}=`)); assert(args.includes(`--env=${key.toLowerCase()}=`));
  }
  assert(!args.includes(source)); assert.equal(docker.calls[1].input, source);
  assert.deepEqual(docker.calls[3].args.slice(0, 3), ["rm", "--force", "--volumes"]);
  const name = args[args.indexOf("--name") + 1];
  assert.equal(docker.calls[1].args.at(-1), name); assert.equal(docker.calls[3].args.at(-1), name);
});

test("concurrent code tasks are bounded; cancellation kills the process and removes its container", async () => {
  let started!: () => void;
  const ready = new Promise<void>(done => { started = done; });
  const docker = fakeDocker(() => started());
  const runtime = createAgentRuntime({ env: { ...codeEnv, MEWA_AGENT_CODE_TIMEOUT_MS: "2000" }, codeAvailable: true, spawn: docker.spawn });
  const abort = new AbortController();
  const pending = runtime.execute("run_code", { code: "while True: pass" }, abort.signal);
  await ready;
  assert.equal((await runtime.execute("run_code", { code: "print(2)" })).code, "BUSY");
  abort.abort();
  assert.equal((await pending).code, "CANCELLED");
  assert.equal(docker.calls[1].killed, true);
  assert.equal(docker.calls.at(-1)?.args[0], "rm");
});

test("code outlives former execution limits and cancellation still cleans containers", async () => {
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  const docker = fakeDocker(() => entered());
  const runtime = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: docker.spawn });
  const controller = new AbortController();
  const pending = runtime.execute("run_code", { code: "while True: pass" }, controller.signal);
  await ready; await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(docker.calls[1].killed, false);
  controller.abort(); assert.equal((await pending).code, 'CANCELLED');
  assert.equal(docker.calls.at(-1)?.args[0], 'rm');
});

test("code output limits clean containers without leaking Docker failures", async () => {
  const overflow = fakeDocker(child => { child.stdout.emit("data", Buffer.alloc(32_769, "x")); });
  const limited = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: overflow.spawn });
  assert.equal((await limited.execute("run_code", { code: "print('x' * 100000)" })).code, "OUTPUT_LIMIT");
  assert.equal(overflow.calls.at(-1)?.args[0], "rm");
  const unavailable = createAgentRuntime({ env: codeEnv, codeAvailable: false, spawn: overflow.spawn });
  assert.equal((await unavailable.execute("run_code", { code: "print(1)" })).code, "UNAVAILABLE");
});

test("Python errors remain useful but failed Docker attachment never exposes daemon connection details", async () => {
  const python = fakeDocker((child, close) => { child.stderr.emit("data", Buffer.from("ZeroDivisionError: division by zero\n")); close(1); });
  const runtime = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: python.spawn });
  const result = await runtime.execute("run_code", { code: "print(1/0)" });
  assert.equal(result.exitCode, 1); assert.match(String(result.stderr), /ZeroDivisionError/);
  assert.equal(result.code, "PROGRAM_FAILED"); assert(result.error);
  const attachment = fakeDocker((child, close) => { child.stderr.emit("data", Buffer.from("http://PRIVATE_DAEMON:SECRET connection failed")); close(1); }, { inspect: { Status: "created", ExitCode: 0 } });
  const failed = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: attachment.spawn });
  const failure = await failed.execute("run_code", { code: "print(1)" });
  assert.equal(failure.code, "SANDBOX_UNAVAILABLE"); assert(!JSON.stringify(failure).includes("PRIVATE_DAEMON"));
  assert.equal(attachment.calls.at(-1)?.args[0], "rm");
});

test("a cleanup failure stops subsequent code jobs and does not disclose daemon secrets", async () => {
  const docker = fakeDocker(undefined, { cleanupFails: true });
  const runtime = createAgentRuntime({ env: codeEnv, codeAvailable: true, spawn: docker.spawn });
  const result = await runtime.execute("run_code", { code: "print(1)" });
  assert.equal(result.code, "SANDBOX_CLEANUP_FAILED");
  assert(!JSON.stringify(result).includes("SECRET"));
  assert.equal(runtime.capabilities.find(item => item.name === "run_code")?.available, false);
  const count = docker.calls.length;
  assert.equal((await runtime.execute("run_code", { code: "print(2)" })).code, "SANDBOX_UNAVAILABLE");
  assert.equal(docker.calls.length, count);
});


test('long JSON evidence is retained completely for paged reading rather than cut at 24k', async () => {
  const json = JSON.stringify(Array.from({ length: 18 }, (_, index) => ({ name: `repository-${index}`, readme: 'verified evidence '.repeat(800) })));
  assert(json.length > 24000);
  const runtime = createAgentRuntime({ env: {}, lookup: publicLookup, request: async () => response(json, { 'content-type': 'application/json' }) });
  const result = await runtime.execute('web_fetch', { url: 'https://example.com/repositories' });
  assert.equal(result.truncated, false); assert.equal(result.text, json); assert.equal(JSON.parse(String(result.text)).length, 18);
});
