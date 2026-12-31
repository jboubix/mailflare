import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { memoryBucket } from "./helpers/memory-bucket.mjs";
import { loadApp } from "./helpers/real-db.mjs";

// MCP Events (SEP-3415, poll only) through the real /mcp route: real SDK, real keys, real migrated schema.

const { app, newDatabase } = await loadApp("mcp-events", `
	export { POST } from "./src/app/mcp/route.ts";
	export { inboundMessageId } from "./src/lib/email/inbound-id.ts";
	export { processInboundMessage } from "./src/lib/email/incoming-service.ts";
	export { savePluginState } from "./src/lib/plugins/state.ts";
	export { LOG_ROWS_PER_POLL } from "./src/lib/mcp/events.ts";
`, { mocks: { "@/lib/cloudflare": `export const getEnv = () => globalThis.__eventsEnv; export const getEnvAsync = async () => globalThis.__eventsEnv;` } });

const EXTENSION = "io.modelcontextprotocol/events";
const VERSION = "2026-07-28";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const nowSeconds = () => Math.floor(Date.now() / 1000);
const KEYS = { ann: "ep_ann-key", bob: "ep_bob-key", draftOnly: "ep_draft-only", admin: "ep_admin-key" };

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('ann', 'ann@example.com', 'h', 'Ann', 'user', 1), ('bob', 'bob@example.com', 'h', 'Bob', 'user', 1), ('root', 'root@example.com', 'h', 'Root', 'admin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'root', 'example.com', 'z', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb-ann', 'ann', 'd1', 'ann', 'personal', 1), ('mb-bob', 'bob', 'd1', 'bob', 'personal', 1), ('mb-team', 'root', 'd1', 'team', 'shared', 1);
	INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'inst', 'team', 'active', 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('a1', 'mb-team', 'ann', 'read_only', 1);
	INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES
		('k-ann', 'mcp', 'ann', 'A', 'p1', 'h1', '${sha256(KEYS.ann)}', '["mcp:read"]', 1),
		('k-bob', 'mcp', 'bob', 'B', 'p2', 'h2', '${sha256(KEYS.bob)}', '["mcp:read"]', 1),
		('k-draft', 'mcp', 'ann', 'D', 'p3', 'h3', '${sha256(KEYS.draftOnly)}', '["mcp:draft"]', 1),
		('k-admin', 'mcp', 'root', 'R', 'p4', 'h4', '${sha256(KEYS.admin)}', '["domains"]', 1);
	INSERT INTO mcp_key_mailboxes (key_id, mailbox_id) VALUES ('k-ann', 'mb-ann'), ('k-ann', 'mb-team'), ('k-bob', 'mb-bob'), ('k-draft', 'mb-ann');
`;

async function setUp(t) {
	const { env, sqlite } = await newDatabase(t, seed);
	globalThis.__eventsEnv = env;
	const id = (name) => `msg_${sha256(name)}`;
	/** A message as the inbound pipeline stores it. */
	const deliver = (name, { mailbox = "mb-ann", status = "received", createdAt = nowSeconds(), direction = "inbound", rowId = id(name), category = null, privateDraft = 0, user = "ann" } = {}) => {
		sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, subject, snippet, text_body, thread_id, status, category, private_draft, created_at) VALUES (?, ?, ?, ?, 'Eve <eve@example.net>', 'ann@example.com', 'cc@example.net', ?, 'SNIPPET', 'SECRET BODY', ?, ?, ?, ?, ?)")
			.run(rowId, user, mailbox, direction, name, `thread-${name}`, status, category, privateDraft, createdAt);
		return rowId;
	};
	return { env, sqlite, deliver, id };
}

async function rpc(key, method, params = {}, { headers = {}, legacy = false } = {}) {
	const name = method.startsWith("events/") || method === "tools/call" ? params.name : undefined;
	const response = await app.POST(new Request("https://mail.example.com/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${KEYS[key]}`,
			...(legacy ? { "MCP-Protocol-Version": "2025-11-25" } : { "MCP-Protocol-Version": VERSION, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}) }),
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: legacy ? params : { ...params, _meta: {
			"io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXTENSION]: {} } },
		} } }),
	}));
	const text = await response.text();
	const data = /^data: (.+)$/m.exec(text)?.[1] ?? text;
	return { status: response.status, ...(data.startsWith("{") ? JSON.parse(data) : { text }) };
}

const pollRaw = (key, cursor, options = {}, mailboxId = "mb-ann") => rpc(key, "events/poll", { name: "message.inbound", arguments: { mailboxId }, ...(cursor === undefined ? {} : { cursor }), ...options });
async function poll(...args) {
	const answer = await pollRaw(...args);
	assert.ok(answer.result, JSON.stringify(answer));
	return answer.result;
}
const subjects = (result) => result.events.map((event) => event.data.subject);

test("the extension is advertised to modern clients, with one poll-only event type", async (t) => {
	await setUp(t);
	const discovered = await rpc("ann", "server/discover");
	assert.deepEqual(discovered.result.capabilities.extensions[EXTENSION], {});
	assert.ok(discovered.result.capabilities.tools);
	const { result } = await rpc("ann", "events/list");
	assert.equal(result.resultType, "complete");
	assert.equal(result.events.length, 1);
	const [event] = result.events;
	assert.equal(event.name, "message.inbound");
	assert.deepEqual(event.delivery, ["poll"]);
	assert.deepEqual(event.inputSchema.required, ["mailboxId"]);
	assert.equal(event.payloadSchema.type, "object");
	assert.match(event.description, /untrusted/i);
});

test("tools keep working, and older protocol revisions see no events at all", async (t) => {
	await setUp(t);
	const modern = await rpc("ann", "tools/list");
	const legacy = await rpc("ann", "tools/list", {}, { legacy: true });
	assert.deepEqual(modern.result.tools.map((tool) => tool.name), legacy.result.tools.map((tool) => tool.name));
	assert.ok(legacy.result.tools.some((tool) => tool.name === "list_mailboxes"));
	const called = await rpc("ann", "tools/call", { name: "list_mailboxes", arguments: {} });
	assert.match(called.result.content[0].text, /mb-ann/);
	const initialized = await rpc("ann", "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }, { legacy: true });
	assert.equal(initialized.result.capabilities.extensions, undefined);
	for (const method of ["events/list", "events/poll"]) assert.equal((await rpc("ann", method, { name: "message.inbound" }, { legacy: true })).error.code, -32601);
});

test("a null or absent cursor starts from now; later mail arrives with a minimal, marked payload", async (t) => {
	const { deliver, id } = await setUp(t);
	deliver("before");
	const start = await poll("ann", null);
	assert.deepEqual({ ...start, cursor: typeof start.cursor, _meta: undefined }, { resultType: "complete", events: [], cursor: "string", truncated: false, hasMore: false, nextPollMs: 30000, _meta: undefined });
	assert.equal((await poll("ann", undefined)).cursor, start.cursor);
	const createdAt = nowSeconds();
	deliver("hello", { category: "promotions", createdAt });
	const next = await poll("ann", start.cursor);
	const time = new Date(createdAt * 1000).toISOString();
	assert.deepEqual(next.events, [{
		eventId: id("hello"), name: "message.inbound", timestamp: time,
		data: {
			contentTrust: "untrusted_third_party_content", messageId: id("hello"), mailboxId: "mb-ann", threadId: "thread-hello", from: "Eve <eve@example.net>",
			to: "ann@example.com", cc: "cc@example.net", subject: "hello", receivedAt: time, category: "promotions",
		},
	}]);
	assert.doesNotMatch(JSON.stringify(next), /SECRET BODY|SNIPPET/);
	// The same cursor gives the same event under the same id; the new one gives nothing.
	assert.deepEqual((await poll("ann", start.cursor)).events, next.events);
	assert.deepEqual((await poll("ann", next.cursor)).events, []);
});

test("an empty mailbox gives a usable cursor, and maxAgeMs is ignored without a cursor", async (t) => {
	const { deliver } = await setUp(t);
	const start = await poll("ann", null, { maxAgeMs: 0 });
	assert.equal(start.truncated, false);
	deliver("first");
	assert.deepEqual(subjects(await poll("ann", start.cursor)), ["first"]);
});

test("equal timestamps, late commits and out-of-order processing skip nothing", async (t) => {
	const { deliver } = await setUp(t);
	let { cursor } = await poll("ann", null);
	const createdAt = nowSeconds();
	for (const name of ["a", "b", "c"]) deliver(name, { createdAt });
	const first = await poll("ann", cursor, { maxEvents: 2 });
	assert.deepEqual(subjects(first), ["a", "b"]);
	assert.equal(first.hasMore, true);
	const second = await poll("ann", first.cursor, { maxEvents: 2 });
	assert.deepEqual(subjects(second), ["c"]);
	assert.equal(second.hasMore, false);
	// Stamped before the mail above, committed after the cursor moved past it.
	deliver("late", { createdAt: createdAt - 45 });
	deliver("same second", { createdAt });
	const third = await poll("ann", second.cursor);
	assert.deepEqual(subjects(third), ["late", "same second"]);
	cursor = third.cursor;
	assert.deepEqual((await poll("ann", cursor)).events, []);
});

test("a delivery that failed and was retried keeps its event id and is returned once per poll", async (t) => {
	const { deliver, sqlite, id } = await setUp(t);
	const { cursor } = await poll("ann", null);
	deliver("retry");
	const seen = await poll("ann", cursor);
	sqlite.prepare("DELETE FROM messages WHERE id = ?").run(id("retry"));
	assert.deepEqual((await poll("ann", cursor)).events, []);
	deliver("retry");
	assert.deepEqual((await poll("ann", seen.cursor)).events.map((event) => event.eventId), [id("retry")]);
	assert.deepEqual((await poll("ann", cursor)).events.map((event) => event.eventId), [id("retry")]);
});

test("a backlog pages without gaps or repeats, whatever else changed in between", async (t) => {
	const { deliver, sqlite } = await setUp(t);
	let { cursor } = await poll("ann", null);
	const expected = [];
	for (let index = 0; index < 130; index += 1) {
		expected.push(`m${index}`);
		deliver(`m${index}`);
		deliver(`other${index}`, { mailbox: "mb-bob", user: "bob" });
	}
	// More log rows than one poll reads, none of them a new message.
	for (let index = 0; index < app.LOG_ROWS_PER_POLL / 130 + 1; index += 1) sqlite.exec("UPDATE messages SET read = NOT read WHERE mailbox_id = 'mb-ann'");
	deliver("last");
	const received = [];
	let polls = 0;
	for (let more = true; more; polls += 1) {
		const page = await poll("ann", cursor, { maxEvents: 50 });
		assert.ok(page.events.length <= 50);
		assert.equal(page.truncated, false);
		received.push(...subjects(page));
		cursor = page.cursor;
		more = page.hasMore;
		assert.ok(polls < 10);
	}
	assert.deepEqual(received, [...expected, "last"]);
	const all = await poll("ann", (await poll("ann", null)).cursor, { maxEvents: 100000 });
	assert.deepEqual(all.events, []);
});

test("spam, trash, sent mail, imports, restored mail and private drafts are not events", async (t) => {
	const { deliver, sqlite, id } = await setUp(t);
	const { cursor } = await poll("ann", null);
	const { cursor: teamCursor } = await poll("ann", null, {}, "mb-team");
	deliver("spam", { status: "spam" });
	deliver("trash", { status: "trash" });
	deliver("sent", { direction: "outbound", status: "sent" });
	deliver("imported", { rowId: "msg_V1StGXR8_Z5jdHi6B-myT" });
	deliver("restored", { createdAt: nowSeconds() - 3 * 86400 });
	deliver("archived", { status: "archived" });
	deliver("primary", { category: "primary" });
	deliver("someone's draft", { mailbox: "mb-team", user: "root", status: "draft", privateDraft: 1 });
	assert.deepEqual(subjects(await poll("ann", cursor)), ["archived", "primary"]);
	assert.deepEqual((await poll("ann", teamCursor, {}, "mb-team")).events, []);
	// Changing an old message is not a new one.
	const after = await poll("ann", cursor);
	sqlite.prepare("UPDATE messages SET starred = 1 WHERE id = ?").run(id("archived"));
	assert.deepEqual((await poll("ann", after.cursor)).events, []);
});

test("a key sees only its own mailboxes, and a denied mailbox looks like a missing one", async (t) => {
	const { deliver } = await setUp(t);
	const annStart = await poll("ann", null);
	const bobStart = await poll("bob", null, {}, "mb-bob");
	deliver("for ann");
	deliver("for bob", { mailbox: "mb-bob", user: "bob" });
	assert.deepEqual(subjects(await poll("ann", annStart.cursor)), ["for ann"]);
	assert.deepEqual(subjects(await poll("bob", bobStart.cursor, {}, "mb-bob")), ["for bob"]);
	const denied = await pollRaw("ann", bobStart.cursor, {}, "mb-bob");
	const missing = await pollRaw("ann", bobStart.cursor, {}, "mb-nowhere");
	assert.equal(denied.error.code, -32024);
	assert.deepEqual(denied, missing);
	assert.equal((await pollRaw("draftOnly", null)).error.code, -32024);
});

test("revoked access stops on the next poll", async (t) => {
	const { deliver, sqlite, env } = await setUp(t);
	const { cursor } = await poll("ann", null, {}, "mb-team");
	deliver("team mail", { mailbox: "mb-team", user: "root" });
	assert.deepEqual(subjects(await poll("ann", cursor, {}, "mb-team")), ["team mail"]);
	sqlite.exec("DELETE FROM mailbox_access WHERE id = 'a1'");
	assert.equal((await pollRaw("ann", cursor, {}, "mb-team")).error.code, -32024);
	sqlite.exec("DELETE FROM mcp_key_mailboxes WHERE key_id = 'k-ann' AND mailbox_id = 'mb-ann'");
	assert.equal((await pollRaw("ann", cursor)).error.code, -32024);
	sqlite.exec("DELETE FROM api_keys WHERE id = 'k-bob'");
	assert.equal((await pollRaw("bob", null, {}, "mb-bob")).status, 401);
	// Each poll counts against the key's existing request limit.
	env.AGENT_RATE_LIMIT = { limit: async ({ key }) => ({ success: key !== "mcp:k-ann" }) };
	assert.equal((await pollRaw("ann", cursor)).status, 429);
});

test("administration keys and an installation without the Email app offer no events", async (t) => {
	const { env } = await setUp(t);
	assert.equal((await rpc("admin", "server/discover")).result.capabilities.extensions, undefined);
	assert.equal((await rpc("admin", "events/list")).error.code, -32601);
	await app.savePluginState(env, "app-email", { enabled: false });
	assert.equal((await rpc("ann", "events/list")).error.code, -32601);
});

test("maxAgeMs drops older events and says so", async (t) => {
	const { deliver } = await setUp(t);
	const { cursor } = await poll("ann", null);
	deliver("old", { createdAt: nowSeconds() - 3600 });
	deliver("new");
	const bounded = await poll("ann", cursor, { maxAgeMs: 300000 });
	assert.deepEqual(subjects(bounded), ["new"]);
	assert.equal(bounded.truncated, true);
	assert.equal((await poll("ann", bounded.cursor, { maxAgeMs: 300000 })).truncated, false);
	assert.equal((await poll("ann", cursor, { maxAgeMs: 7200000 })).truncated, false);
});

test("a cursor older than the change log continues with what is left and reports the gap", async (t) => {
	const { deliver, sqlite } = await setUp(t);
	const { cursor } = await poll("ann", null);
	deliver("pruned");
	const quiet = await poll("bob", null, {}, "mb-bob");
	const { seq } = sqlite.prepare("SELECT max(seq) AS seq FROM jmap_changes").get();
	deliver("kept");
	sqlite.exec(`UPDATE jmap_change_floor SET seq = ${seq}; DELETE FROM jmap_changes WHERE seq <= ${seq};`);
	const result = await poll("ann", cursor);
	assert.deepEqual(subjects(result), ["kept"]);
	assert.equal(result.truncated, true);
	assert.equal((await poll("ann", result.cursor)).truncated, false);
	// A mailbox without mail does not fall behind while it is being polled.
	assert.equal((await poll("bob", quiet.cursor, {}, "mb-bob")).truncated, false);
});

test("an unusable cursor restarts from now with truncated, never an error", async (t) => {
	const { deliver } = await setUp(t);
	deliver("earlier");
	const now = (await poll("ann", null)).cursor;
	for (const cursor of ["", "garbage", "m1:", "m1:-4", "m1:1e3", "m1:999999", "m1:99999999999999999999", "m9:1"]) {
		const result = await poll("ann", cursor);
		assert.deepEqual([result.events, result.truncated, result.hasMore, result.cursor], [[], true, false, now], cursor);
	}
});

test("bad requests and unsupported modes answer with the codes of the extension", async (t) => {
	await setUp(t);
	const call = (method, params) => rpc("ann", method, { name: "message.inbound", arguments: { mailboxId: "mb-ann" }, ...params });
	for (const params of [{ arguments: {} }, { arguments: undefined }, { arguments: { mailboxId: 5 } }, { arguments: { mailboxId: "mb-ann", typo: 1 } }, { maxEvents: 0 }, { maxAgeMs: -1 }, { cursor: 12 }])
		assert.equal((await call("events/poll", params)).error?.code, -32602, JSON.stringify(params));
	for (const method of ["events/poll", "events/stream", "events/subscribe"]) {
		const { error } = await call(method, { name: "message.unknown" });
		assert.equal(error.code, -32023);
		assert.deepEqual(error.data, { kind: "event" });
	}
	for (const [method, value] of [["events/stream", "push"], ["events/subscribe", "webhook"], ["events/unsubscribe", "webhook"]]) {
		const { error } = await call(method, {});
		assert.equal(error.code, -32026, method);
		assert.deepEqual(error.data, { feature: "deliveryMode", value });
	}
});

test("the Mcp-Name header must match the event name", async (t) => {
	await setUp(t);
	const params = { name: "message.inbound", arguments: { mailboxId: "mb-ann" } };
	const send = (header) => rpc("ann", "events/poll", params, { headers: { "Mcp-Name": header } });
	for (const header of ["", "message.other", "=?base64?!!?="]) {
		const answer = await send(header);
		assert.deepEqual([answer.status, answer.error.code, answer.id], [400, -32020, 7], header);
	}
	assert.ok((await send(`=?base64?${btoa("message.inbound")}?=`)).result);
	assert.ok((await send(" message.inbound ")).result);
});

test("an empty poll reads a handful of rows through the index", async (t) => {
	const { deliver, sqlite, env } = await setUp(t);
	for (let index = 0; index < 300; index += 1) deliver(`m${index}`);
	const { cursor } = await poll("ann", null);
	const statements = [];
	const prepare = env.DB.prepare.bind(env.DB);
	env.DB.prepare = (sql) => { statements.push(sql); return prepare(sql); };
	assert.deepEqual((await poll("ann", cursor)).events, []);
	const own = statements.filter((sql) => sql.includes("jmap_change"));
	assert.equal(own.length, 2);
	for (const sql of own) {
		const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) ?? []).length).fill(1)).map((row) => row.detail);
		assert.ok(plan.some((line) => /jmap_changes/.test(line)), plan.join("\n"));
		assert.ok(!plan.some((line) => /^SCAN (jmap_changes|messages)(?! USING)/.test(line)), plan.join("\n"));
		if (sql.includes("messages")) {
			assert.ok(plan.some((line) => line.includes("jmap_changes_mailbox_seq_idx (mailbox_id=? AND seq>?)")), plan.join("\n"));
			assert.ok(plan.some((line) => /SEARCH messages USING INDEX sqlite_autoindex_messages_1 \(id=\?\)/.test(line)), plan.join("\n"));
		}
	}
});

test("mail stored by the real inbound pipeline becomes an event with the webhook's message id", async (t) => {
	const { env, sqlite } = await setUp(t);
	env.BUCKET = memoryBucket();
	env.OUTBOUND_QUEUE = { send: async () => {} };
	const { cursor } = await poll("ann", null);
	const rawR2Key = "inbound/1-real.eml";
	await env.BUCKET.put(rawR2Key, "From: Eve <eve@example.net>\r\nTo: ann@example.com\r\nSubject: Through the pipeline\r\nMessage-ID: <real@example.net>\r\n\r\nHello");
	await app.processInboundMessage(env, { rawR2Key, from: "eve@example.net", to: "ann@example.com", headers: {} });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
	const { events } = await poll("ann", cursor);
	assert.deepEqual(events.map((event) => [event.eventId, event.data.subject]), [[await app.inboundMessageId(rawR2Key), "Through the pipeline"]]);
});
