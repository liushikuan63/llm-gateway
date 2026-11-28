// Owned loopback wire controls. Compile through cargo-env.ps1; bind the exact executable
// and both fixture sources with the supplied build receipt before running this script.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http2 = require("node:http2");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");

const trace = "613cb8204ff24e44be59ff2ef83b4806";
const legacy = "a1b2-c3d4-e5f6";
const completedStream = createHash("sha256").update(legacy).digest("hex").slice(0, 32);
const incompleteStream = "8b4a250c10654fe2808b442e8ef6ced0";
const afterDisable = "8c4a250c10654fe2808b442e8ef6ced0";
const rpc = "/opentelemetry.proto.collector.trace.v1.TraceService/Export";
const allowed = new Set([
  "gen_ai.system", "gen_ai.operation.name", "gen_ai.request.model",
  "gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens",
  "server.address", "error.type", "llmgw.attempt", "llmgw.provider.id", "http.response.status_code",
]);

// Read only the protobuf wire types used by this fixture, with bounds checks.
function fields(buf) {
  let at = 0;
  function varint() {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      assert(at < buf.length, "truncated varint");
      const b = buf[at++];
      value |= BigInt(b & 127) << shift;
      if (b < 128) return value;
    }
    assert.fail("oversized varint");
  }
  const out = [];
  while (at < buf.length) {
    const tag = Number(varint());
    const id = tag >>> 3;
    assert(id > 0);
    const wire = tag & 7;
    if (wire === 0) out.push([id, varint()]);
    else {
      const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      assert(size >= 0 && size <= buf.length - at, "bad protobuf field size");
      out.push([id, buf.subarray(at, at + size)]);
      at += size;
    }
  }
  return out;
}

const all = (msg, id) => fields(msg).filter(([key]) => key === id).map(([, val]) => val);
const field = (msg, id) => {
  const values = all(msg, id);
  assert.equal(values.length, 1, `expected one protobuf field ${id}`);
  return values[0];
};
const attr = values => {
  const entries = values.map(kv => {
    const value = fields(field(kv, 2));
    assert.equal(value.length, 1);
    const [tag, data] = value[0];
    assert([1, 3].includes(tag), "unexpected AnyValue type");
    return [field(kv, 1).toString(), tag === 3 ? Number(data) : data.toString()];
  });
  const result = Object.fromEntries(entries);
  assert.equal(Object.keys(result).length, entries.length, "duplicate OTLP attribute");
  return result;
};

function decode(payload) {
  assert(payload.length >= 5);
  assert.equal(payload[0], 0, "unexpected gRPC compression");
  assert.equal(payload.readUInt32BE(1), payload.length - 5);
  for (const canary of [
    "otlp-wire-private-prompt-canary", "otlp-wire-private-stream-canary",
    "otlp-wire-incomplete", "lgw-trace-test-key", legacy, "好的", "上游 500",
  ]) {
    assert(!payload.includes(Buffer.from(canary)), "payload text appeared on collector wire");
  }
  return all(payload.subarray(5), 1).flatMap(resource => {
    assert.deepEqual(attr(all(field(resource, 1), 1)), { "service.name": "llmgw-wire-fixture" });
    return all(resource, 2).flatMap(scope => all(scope, 2).map(span => ({
      trace: field(span, 1).toString("hex"),
      id: field(span, 2).toString("hex"),
      name: field(span, 5).toString(),
      kind: Number(field(span, 6)),
      start: field(span, 7).readBigUInt64LE(),
      end: field(span, 8).readBigUInt64LE(),
      attributes: attr(all(span, 9)),
      status: Number(field(field(span, 15), 3)),
    })));
  });
}

function verifySpans(mode, exports) {
  let spans = exports;
  if (mode === "rejected") {
    const byId = new Map();
    for (const span of exports) {
      if (byId.has(span.id)) {
        assert.deepEqual(span, byId.get(span.id), "collector retry changed the span");
      } else {
        byId.set(span.id, span);
      }
    }
    spans = [...byId.values()];
  }
  assert.equal(spans.length, mode === "enabled" ? 4 : 2, "collector must receive exactly the actual attempts");
  assert.equal(new Set(spans.map(s => s.id)).size, spans.length);
  for (const span of spans) {
    const a = span.attributes;
    assert.equal(span.name, "chat");
    assert.equal(span.kind, 3);
    assert(span.start > 0n && span.end >= span.start);
    assert(Object.keys(a).every(k => allowed.has(k)), "unexpected span attribute key");
    assert.match(a["llmgw.provider.id"], /^mock[01]$/);
    assert.equal(a["gen_ai.system"], "openai");
    assert.equal(a["gen_ai.operation.name"], "chat");
    assert.equal(a["gen_ai.request.model"], "plain-model");
    assert.equal(a["server.address"], "127.0.0.1");
  }
  const buffered = spans.filter(span => span.trace === trace)
    .sort((a, b) => a.attributes["llmgw.attempt"] - b.attributes["llmgw.attempt"]);
  assert.equal(buffered.length, 2);
  const [failure, success] = buffered;
  assert.equal(failure.attributes["llmgw.attempt"], 0);
  assert.equal(success.attributes["llmgw.attempt"], 1);
  assert.notEqual(failure.attributes["llmgw.provider.id"], success.attributes["llmgw.provider.id"]);
  assert.equal(failure.status, 2);
  assert.equal(failure.attributes["http.response.status_code"], 500);
  assert.equal(typeof failure.attributes["error.type"], "string");
  assert(!("gen_ai.usage.input_tokens" in failure.attributes));
  assert.equal(success.status, 1);
  assert.equal(success.attributes["http.response.status_code"], 200);
  assert.equal(success.attributes["gen_ai.response.model"], "plain-model");
  assert.equal(success.attributes["gen_ai.usage.input_tokens"], 7);
  assert.equal(success.attributes["gen_ai.usage.output_tokens"], 3);
  assert(!("error.type" in success.attributes));
  if (mode === "enabled") {
    assert(!spans.some(span => span.trace === afterDisable), "trace dispatched after disable reached the collector");
    const done = spans.find(span => span.trace === completedStream);
    const eof = spans.find(span => span.trace === incompleteStream);
    for (const span of [done, eof]) {
      assert(span, "stream attempt must export at its terminal");
      assert.equal(span.attributes["llmgw.attempt"], 0);
      assert.equal(span.attributes["http.response.status_code"], 200);
    }
    assert.equal(done.status, 1);
    assert.equal(done.attributes["gen_ai.usage.input_tokens"], 11);
    assert.equal(done.attributes["gen_ai.usage.output_tokens"], 5);
    assert.equal(eof.status, 2);
    assert.equal(eof.attributes["error.type"], "incomplete");
    assert(!("gen_ai.usage.input_tokens" in eof.attributes));
  }
  return spans;
}

const CASE = "otlp_wire_owned_loopback";
const MODES = ["disabled", "enabled", "rejected"];
const activeChildren = new Map();
let interrupted = false;
if (require.main === module) for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    interrupted = true;
    for (const [child, result] of activeChildren) {
      result.cleanup.killRequested = true;
      child.kill();
    }
  });
}
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2) + "\n";
const save = (file, value) => fs.writeFileSync(file, json(value), { flag: "wx" });
const descriptor = file => {
  assert(path.isAbsolute(file), "artifact path must be absolute");
  assert(fs.lstatSync(file).isFile(), "artifact must be a regular file");
  const bytes = fs.readFileSync(file);
  return { path: file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex").toUpperCase() };
};
const samePath = (a, b) => process.platform === "win32"
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  : path.resolve(a) === path.resolve(b);
const bounded = async (promise, ms, message) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
};

function checkBindings(contract) {
  assert.equal(contract.schema, 1);
  assert.match(contract.sourceTree, /^[a-f0-9]{40}$/);
  assert(path.isAbsolute(contract.checkout));
  assert(samePath(contract.fixture.path, path.join(contract.checkout, "src-tauri", "tests", "trace.rs")));
  assert(samePath(contract.script.path, __filename));
  assert(samePath(contract.script.path, path.join(contract.checkout, "scripts", "otlp-wire-test.cjs")));
  for (const name of ["executable", "fixture", "script"]) {
    assert.deepEqual(descriptor(contract[name].path), contract[name], `${name} binding changed`);
  }
}

function childEnvironment(folder, extra) {
  const owned = path.join(folder, "owned-environment");
  const data = path.join(owned, "data");
  const temp = path.join(owned, "temp");
  fs.mkdirSync(owned);
  fs.mkdirSync(data);
  fs.mkdirSync(temp);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:LLMGW_|OTEL_|GRPC_|CARGO_|RUSTUP_|RUST_TEST_|SQLX_|(?:HTTP|HTTPS|ALL|NO)_PROXY$|RUST(?:FLAGS|DOCFLAGS|C|DOC|_MIN_STACK|_LOG|_BACKTRACE)$|DATABASE_URL$|NODE_OPTIONS$|NODE_PATH$|NODE_EXTRA_CA_CERTS$|SSLKEYLOGFILE$|TEMP$|TMP$)/i.test(name)));
  Object.assign(env, {
    TEMP: temp, TMP: temp, LLMGW_DATA_DIR: data,
    LLMGW_MASTER_KEY: randomBytes(32).toString("base64"),
    NO_PROXY: "127.0.0.1,localhost,::1",
    ...extra,
  });
  return { env, owned, data, temp };
}

async function runChild(contract, folder, args, extra = {}) {
  checkBindings(contract);
  assert(!interrupted, "interrupted before child start");
  const scoped = childEnvironment(folder, extra);
  const stdout = path.join(folder, "stdout.log");
  const stderr = path.join(folder, "stderr.log");
  const out = fs.openSync(stdout, "wx");
  const err = fs.openSync(stderr, "wx");
  const result = {
    executable: contract.executable.path, args, cwd: path.join(contract.checkout, "src-tauri"),
    pid: null, exitCode: null, signal: null, timedOut: false, error: null,
    cleanup: { closed: false, killRequested: false, ownedDirectoriesRemoved: false },
    ownedEnvironment: { root: scoped.owned, data: scoped.data, temp: scoped.temp },
  };
  let child;
  let closed;
  try {
    child = spawn(result.executable, args, { cwd: result.cwd, env: scoped.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    result.pid = child.pid ?? null;
    activeChildren.set(child, result);
    let bytes = 0;
    for (const [pipe, fd] of [[child.stdout, out], [child.stderr, err]]) {
      pipe.on("data", chunk => {
        bytes += chunk.length;
        if (bytes <= 8 * 1024 * 1024) fs.writeSync(fd, chunk);
        else {
          result.error ??= "child output exceeded 8 MiB";
          result.cleanup.killRequested = true;
          child.kill();
        }
      });
    }
    child.on("error", error => { result.error ??= String(error); });
    closed = new Promise(resolve => child.once("close", (code, signal) => {
      result.exitCode = code;
      result.signal = signal;
      result.cleanup.closed = true;
      resolve();
    }));
    try { await bounded(closed, 40000, "owned trace child exceeded 40 seconds"); }
    catch (error) {
      result.timedOut = true;
      result.error ??= String(error);
    }
  } catch (error) { result.error ??= String(error); }
  finally {
    if (child && !result.cleanup.closed) {
      result.cleanup.killRequested = true;
      child.kill();
      try { await bounded(closed, 5000, "owned child did not close after termination"); }
      catch (error) {
        child.kill("SIGKILL");
        try { await bounded(closed, 5000, "owned child did not close after kill"); }
        catch (last) { result.error = `${error}; ${last}`; }
      }
    }
    if (child) activeChildren.delete(child);
    if (child && !result.cleanup.closed) {
      child.stdout.destroy(); child.stderr.destroy(); child.unref();
    }
    fs.closeSync(out);
    fs.closeSync(err);
    // Remove only our empty directories. Unexpected data is retained as failure evidence.
    try {
      if (result.cleanup.closed && [scoped.data, scoped.temp].every(dir => fs.readdirSync(dir).length === 0)) {
        fs.rmdirSync(scoped.data); fs.rmdirSync(scoped.temp); fs.rmdirSync(scoped.owned);
        result.cleanup.ownedDirectoriesRemoved = true;
      }
    } catch (error) { result.error ??= String(error); }
    result.stdout = descriptor(stdout);
    result.stderr = descriptor(stderr);
    save(path.join(folder, "child.json"), result);
  }
  checkBindings(contract);
  return result;
}

function successfulChild(child) {
  assert.equal(child.exitCode, 0, `fixture exit ${child.exitCode}: ${child.error}`);
  assert.equal(child.signal, null);
  assert.equal(child.error, null);
  assert.equal(child.timedOut, false);
  assert.deepEqual(child.cleanup, { closed: true, killRequested: false, ownedDirectoriesRemoved: true });
}

function actualFixture(child) {
  const stdout = fs.readFileSync(child.stdout.path, "utf8");
  const stderr = fs.readFileSync(child.stderr.path, "utf8");
  const results = [...stdout.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;/gm)];
  const witnesses = [...stderr.matchAll(/^OTLP_WIRE_FIXTURE (.+)\r?$/gm)];
  const observed = { libtestSummaries: results.length, libtestState: null, tests: null, namedPassed: [...stdout.matchAll(/^test otlp_wire_owned_loopback \.\.\. ok\r?$/gm)].length, fixtureWitnesses: witnesses.length, fixture: null, fixtureParseError: null };
  if (results.length === 1) {
    const [, state, passed, failed, ignored, measured, filtered] = results[0];
    observed.libtestState = state;
    observed.tests = Object.fromEntries(Object.entries({ passed, failed, ignored, measured, filtered }).map(([k, v]) => [k, Number(v)]));
  }
  if (witnesses.length === 1) {
    try { observed.fixture = JSON.parse(witnesses[0][1]); }
    catch (error) { observed.fixtureParseError = String(error); }
  }
  return observed;
}

function verifyFixture(result) {
  successfulChild(result.child);
  assert.equal(result.libtestSummaries, 1, "require one actual libtest summary");
  assert.equal(result.libtestState, "ok");
  assert.equal(result.namedPassed, 1);
  assert.deepEqual(result.tests, { passed: 1, failed: 0, ignored: 0, measured: 0, filtered: 15 });
  assert.equal(result.fixtureWitnesses, 1, "require one actual fixture/cleanup witness");
  assert.equal(result.fixtureParseError, null);
  assert.deepEqual(result.fixture, {
    mode: result.mode, assertionsPassed: true, upstreamCalls: result.mode === "enabled" ? 5 : 2,
    auditRows: result.mode === "enabled" ? 4 : 1,
    cleanup: { gatewayStoppedAndAuditDrained: true, mockStopped: true, poolClosed: true, otlpFlushClaimed: false },
  });
}

// Completion means the collector observed both halves of this RPC close normally.
// It does not claim that the exporter consumed the response or flushed on exit.
function completedRpc(record, beforeSequence = Number.MAX_SAFE_INTEGER) {
  const completed = [record.requestEndedSeq, record.trailersSentSeq, record.responseFinishedSeq, record.closedSeq];
  return Number.isInteger(record.openedSeq) && record.openedSeq > 0
    && completed.every(sequence => Number.isInteger(sequence) && sequence > record.openedSeq && sequence < beforeSequence)
    && completed.slice(0, 3).every(sequence => sequence < record.closedSeq)
    && record.rstCode === 0 && record.abortedSeq === null && Array.isArray(record.errors) && record.errors.length === 0;
}

function classifyCollectorError(event, records) {
  const sessionRpcs = records.filter(record => record.sessionId === event.sessionId);
  return ["session", "socket"].includes(event.scope) && event.code === "ECONNRESET"
    && Number.isInteger(event.seq) && event.seq > 0
    && Number.isInteger(event.sessionId) && event.sessionId > 0 && sessionRpcs.length > 0
    && sessionRpcs.every(record => completedRpc(record, event.seq))
    ? "post-completion-disconnect" : "rpc-error";
}

async function runMode(contract, output, mode) {
  const folder = path.join(output, mode);
  fs.mkdirSync(folder);
  const server = http2.createServer();
  const peers = new Set();
  const sockets = new Set();
  const payloads = [];
  const result = { mode, collectorAddress: null, connections: 0, exports: 0, decodedSpans: null, uniqueSpans: null, rejected: 0, grpcStatuses: [], child: null, fixture: null, tests: null, spans: [], decodeError: null, rpcError: null, connectionRecords: [], sessionRecords: [], rpcRecords: [], transportEvents: [], postCompletionDisconnects: [], cleanup: { collectorClosed: false, sessionsRemaining: 0, socketsRemaining: 0 }, verdict: "failed", error: null };
  let stopping = false;
  const event = (kind, fields = {}) => {
    const entry = { seq: result.transportEvents.length + 1, kind, stopping, ...fields };
    result.transportEvents.push(entry);
    return entry;
  };
  const connectionByAddress = new Map();
  const sessionByPeer = new Map();
  const connectionFor = socket => {
    // The session event can precede the user's raw connection callback. Correlate
    // their captured endpoints, without relying on Http2Session's socket proxy identity.
    const address = [socket.localAddress, socket.localPort, socket.remoteAddress, socket.remotePort];
    assert(address.every(value => value !== undefined), "collector connection must have owned socket endpoints");
    const key = JSON.stringify(address);
    let connection = connectionByAddress.get(key);
    if (!connection || connection.closedSeq !== null) {
      connection = { id: result.connectionRecords.length + 1, sessionId: null, connectedSeq: null, closedSeq: null };
      result.connectionRecords.push(connection);
      connectionByAddress.set(key, connection);
    }
    return connection;
  };
  const rpcError = (scope, error, connection = null, session = null, record = null) => {
    const sessionId = session?.id ?? connection?.sessionId ?? null;
    const observed = event("error", { scope, connectionId: connection?.id ?? session?.connectionId ?? null,
      sessionId, rpcId: record?.id ?? null, code: error.code ?? null, message: String(error) });
    if (record) record.errors.push({ seq: observed.seq, code: observed.code, message: observed.message });
    const known = result.rpcRecords.filter(rpcRecord => rpcRecord.sessionId === sessionId);
    observed.completedRpcIds = known.filter(rpcRecord => completedRpc(rpcRecord, observed.seq)).map(rpcRecord => rpcRecord.id);
    observed.incompleteRpcIds = known.filter(rpcRecord => !completedRpc(rpcRecord, observed.seq)).map(rpcRecord => rpcRecord.id);
    observed.classification = classifyCollectorError(observed, result.rpcRecords);
    if (observed.classification === "post-completion-disconnect") result.postCompletionDisconnects.push(observed.seq);
    else result.rpcError ??= observed.message;
  };
  server.on("error", error => rpcError("server", error));
  server.on("connection", socket => {
    result.connections += 1;
    sockets.add(socket);
    const connection = connectionFor(socket);
    connection.connectedSeq = event("socket-connected", { connectionId: connection.id }).seq;
    socket.on("close", hadError => {
      connection.closedSeq = event("socket-closed", { connectionId: connection.id, hadError }).seq;
      sockets.delete(socket);
    });
    socket.on("error", error => rpcError("socket", error, connection));
  });
  server.on("session", peer => {
    peers.add(peer);
    const connection = connectionFor(peer.socket);
    const session = { id: result.sessionRecords.length + 1, connectionId: connection.id, openedSeq: null, closedSeq: null };
    connection.sessionId = session.id;
    result.sessionRecords.push(session);
    sessionByPeer.set(peer, session);
    session.openedSeq = event("session-opened", { connectionId: connection.id, sessionId: session.id }).seq;
    peer.on("close", () => {
      session.closedSeq = event("session-closed", { connectionId: connection.id, sessionId: session.id }).seq;
      peers.delete(peer);
    });
    peer.on("error", error => rpcError("session", error, connection, session));
  });
  server.on("stream", (stream, headers) => {
    const session = sessionByPeer.get(stream.session);
    if (!session) { rpcError("stream", new Error("collector RPC has no owned session")); stream.close(); return; }
    const record = { id: result.rpcRecords.length + 1, sessionId: session.id, streamId: stream.id,
      openedSeq: null, requestEndedSeq: null, trailersSentSeq: null, responseFinishedSeq: null,
      closedSeq: null, rstCode: null, abortedSeq: null, errors: [], requestBytes: 0, grpcStatus: null };
    result.rpcRecords.push(record);
    const rpcEvent = (kind, fields = {}) => event(kind, { sessionId: session.id, rpcId: record.id, streamId: record.streamId, ...fields });
    record.openedSeq = rpcEvent("rpc-opened").seq;
    const chunks = [];
    let bytes = 0;
    stream.on("error", error => rpcError("stream", error, null, session, record));
    stream.on("aborted", () => {
      record.abortedSeq = rpcEvent("rpc-aborted").seq;
      rpcError("stream", new Error("collector RPC aborted"), null, session, record);
    });
    stream.on("finish", () => { record.responseFinishedSeq = rpcEvent("response-finished").seq; });
    stream.on("close", () => {
      record.rstCode = stream.rstCode;
      record.closedSeq = rpcEvent("rpc-closed", { rstCode: record.rstCode }).seq;
      if (!completedRpc(record)) rpcError("stream", new Error("collector RPC closed before normal completion"), null, session, record);
    });
    stream.on("data", chunk => {
      bytes += chunk.length;
      record.requestBytes = bytes;
      if (bytes <= 4 * 1024 * 1024) chunks.push(chunk);
      else { rpcError("stream", new Error("collector payload exceeded 4 MiB"), null, session, record); stream.close(); }
    });
    stream.on("end", () => {
      record.requestEndedSeq = rpcEvent("request-ended", { bytes }).seq;
      try {
        assert(bytes <= 4 * 1024 * 1024 && payloads.length < 64);
        assert.equal(headers[":path"], rpc);
        assert.equal(headers[":method"], "POST");
        assert.match(headers["content-type"], /^application\/grpc/);
        payloads.push(Buffer.concat(chunks));
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.on("wantTrailers", () => {
          try {
            const status = mode === "rejected" ? "14" : "0";
            stream.sendTrailers({ "grpc-status": status });
            record.grpcStatus = Number(status);
            record.trailersSentSeq = rpcEvent("trailers-sent", { grpcStatus: record.grpcStatus }).seq;
            result.grpcStatuses.push(Number(status));
            if (status === "14") result.rejected += 1;
          } catch (error) { rpcError("stream", error, null, session, record); }
        });
        stream.end(Buffer.alloc(5));
      } catch (error) { rpcError("stream", error, null, session, record); stream.close(); }
    });
  });
  try {
    await bounded(new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }), 5000, "owned collector bind timed out");
    result.collectorAddress = server.address();
    result.child = await runChild(contract, folder, ["--exact", CASE, "--ignored", "--nocapture", "--test-threads=1"], {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: mode === "disabled"
        ? `http://127.0.0.1:${server.address().port}`
        : "invalid:environment-endpoint-must-not-override-explicit-config",
      OTEL_BSP_SCHEDULE_DELAY: "100",
      LLMGW_TEST_OTLP_PORT: String(server.address().port),
      LLMGW_TEST_OTLP_MODE: mode,
    });
    Object.assign(result, actualFixture(result.child));
    event("child-close-observed", { pid: result.child.pid, exitCode: result.child.exitCode, signal: result.child.signal });
  } catch (error) { result.error = String(error); }
  finally {
    stopping = true;
    const incompleteRpcIds = result.rpcRecords.filter(record => !completedRpc(record)).map(record => record.id);
    event("collector-cleanup-started", { incompleteRpcIds });
    if (incompleteRpcIds.length) result.rpcError ??= "collector cleanup began with incomplete RPCs";
    const stopped = [...peers, ...sockets].map(peer => new Promise(resolve => peer.once("close", resolve)));
    const serverClosed = new Promise((resolve, reject) => server.close(error => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else { result.cleanup.collectorClosed = true; resolve(); }
    }));
    for (const peer of peers) peer.destroy();
    for (const socket of sockets) socket.destroy();
    try { await bounded(Promise.all([serverClosed, ...stopped]), 5000, "owned collector cleanup timed out"); }
    catch (error) { result.error ??= String(error); }
    result.cleanup.sessionsRemaining = peers.size;
    result.cleanup.socketsRemaining = sockets.size;
  }
  result.exports = payloads.length;
  for (let index = 0; index < payloads.length; index += 1) {
    fs.writeFileSync(path.join(folder, `export-${String(index + 1).padStart(3, "0")}.bin`), payloads[index], { flag: "wx" });
  }
  try {
    result.spans = payloads.flatMap(decode);
    result.decodedSpans = result.spans.length;
    result.uniqueSpans = new Set(result.spans.map(span => span.id)).size;
  } catch (error) { result.decodeError = String(error); }
  try {
    assert.equal(result.error, null);
    assert.equal(result.rpcError, null);
    assert.equal(result.decodeError, null);
    assert.equal(result.rpcRecords.length, result.exports, "every observed RPC must have one complete payload");
    assert(result.rpcRecords.every(record => completedRpc(record)), "every observed RPC must close normally");
    // Recheck against the final roster so a later RPC cannot make an earlier
    // reset look harmless. Error-time sequence numbers forbid future completion.
    for (const observed of result.transportEvents.filter(entry => entry.kind === "error")) {
      assert.equal(observed.classification, classifyCollectorError(observed, result.rpcRecords));
    }
    assert.deepEqual(result.cleanup, { collectorClosed: true, sessionsRemaining: 0, socketsRemaining: 0 });
    verifyFixture(result);
    if (mode === "disabled") {
      assert.equal(result.connections, 0, "disabled exporter must not connect");
      assert.equal(result.exports, 0);
      assert.equal(result.uniqueSpans, 0);
    } else {
      assert(result.connections > 0, "enabled exporter must connect to the owned collector");
      verifySpans(mode, result.spans);
    }
    assert.equal(result.rejected, mode === "rejected" ? result.exports : 0);
    assert.deepEqual(result.grpcStatuses, payloads.map(() => mode === "rejected" ? 14 : 0));
    result.verdict = "passed";
  } catch (error) { result.error ??= String(error); }
  save(path.join(folder, "mode.json"), result);
  console.log(JSON.stringify({ mode, connections: result.connections, exports: result.exports, uniqueSpans: result.uniqueSpans, verdict: result.verdict, error: result.error }));
  return result;
}

function artifacts(root) {
  const result = [];
  const walk = folder => {
    for (const name of fs.readdirSync(folder).sort()) {
      const entry = path.join(folder, name);
      const stat = fs.lstatSync(entry);
      assert(!stat.isSymbolicLink(), "output contains a link");
      if (stat.isDirectory()) walk(entry);
      else result.push(descriptor(entry));
    }
  };
  walk(root);
  return result;
}

async function main() {
  const [executable, receiptFlag, receiptPath, outputFlag, output] = process.argv.slice(2);
  assert.equal(process.argv.length, 7, "usage: node scripts/otlp-wire-test.cjs <absolute-trace-exe> --receipt <absolute-build-receipt.json> --output <new-absolute-output-dir>");
  assert.equal(receiptFlag, "--receipt");
  assert.equal(outputFlag, "--output");
  assert(path.isAbsolute(executable) && path.isAbsolute(receiptPath) && path.isAbsolute(output));
  const receipt = descriptor(receiptPath);
  const contract = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  checkBindings(contract);
  assert(samePath(executable, contract.executable.path));
  assert(samePath(fs.realpathSync(path.dirname(output)), path.dirname(output)), "output parent must not redirect through a link");
  const relativeOutput = path.relative(contract.checkout, output);
  assert(relativeOutput && (path.isAbsolute(relativeOutput) || relativeOutput === ".." || relativeOutput.startsWith(`..${path.sep}`)), "output must be outside the checkout");
  fs.mkdirSync(output);
  const proof = {
    schema: 1, kind: "owned-otlp-wire", sourceTree: contract.sourceTree, checkout: contract.checkout,
    bindings: { receipt, executable: contract.executable, fixture: contract.fixture, script: contract.script },
    list: null, modes: [], verdict: "failed", exitCode: 1, error: null,
    boundary: { ownedLoopbackOnly: true, inMemorySqlite: true, realCollector: false, realAccount: false, formalDatabase: false, nativeExit: false, otlpShutdownFlush: false, osFirewallClaimed: false },
  };
  try {
    const folder = path.join(output, "list");
    fs.mkdirSync(folder);
    const child = await runChild(contract, folder, ["--list", "--exact", CASE, "--ignored"]);
    proof.list = { case: CASE, ignoredOnly: true, listedTests: 0, child, verdict: "failed" };
    successfulChild(child);
    const stdout = fs.readFileSync(child.stdout.path, "utf8");
    const names = [...stdout.matchAll(/^(.+): test\r?$/gm)].map(match => match[1]);
    proof.list.listedTests = names.length;
    assert.deepEqual(names, [CASE], "exact ignored wire case must actually exist");
    assert.match(stdout, /^1 test, 0 benchmarks\r?$/m);
    proof.list.verdict = "passed";
    for (const mode of MODES) proof.modes.push(await runMode(contract, output, mode));
    assert(proof.modes.every(mode => mode.verdict === "passed"), "one or more owned wire controls failed");
    proof.verdict = "passed";
    proof.exitCode = 0;
  } catch (error) { proof.error = String(error); }
  finally {
    try {
      checkBindings(contract);
      assert.deepEqual(descriptor(receiptPath), receipt, "build receipt changed");
    } catch (error) { proof.error = String(error); proof.verdict = "failed"; proof.exitCode = 1; }
    proof.artifacts = artifacts(output);
    save(path.join(output, "proof.json"), proof);
  }
  process.exitCode = proof.exitCode;
}

module.exports = { completedRpc, classifyCollectorError };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
