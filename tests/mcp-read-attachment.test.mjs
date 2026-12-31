import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { memoryBucket } from "./helpers/memory-bucket.mjs";
import { loadApp } from "./helpers/real-db.mjs";

// read_attachment through the real /mcp route: real SDK, real keys, real migrated schema. All mail here is made up.

const { app, newDatabase } = await loadApp("mcp-read-attachment", `
	export { POST } from "./src/app/mcp/route.ts";
	export { savePluginState } from "./src/lib/plugins/state.ts";
	export { MAX_READ_ATTACHMENT_BYTES } from "./src/lib/mcp/attachment-tool.ts";
`, { mocks: { "@/lib/cloudflare": `export const getEnv = () => globalThis.__attachmentEnv; export const getEnvAsync = async () => globalThis.__attachmentEnv;` } });

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const KEYS = { ann: "ep_ann-key", draftOnly: "ep_draft-only", admin: "ep_admin-key" };
const MAX = app.MAX_READ_ATTACHMENT_BYTES;

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('ann', 'ann@example.com', 'h', 'Ann', 'user', 1), ('bob', 'bob@example.com', 'h', 'Bob', 'user', 1), ('root', 'root@example.com', 'h', 'Root', 'admin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'root', 'example.com', 'z', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('mb-ann', 'ann', 'd1', 'ann', 'personal', 1), ('mb-ann2', 'ann', 'd1', 'ann2', 'personal', 1), ('mb-bob', 'bob', 'd1', 'bob', 'personal', 1), ('mb-team', 'root', 'd1', 'team', 'shared', 1);
	INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'inst', 'team', 'active', 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('a1', 'mb-team', 'ann', 'read_only', 1);
	INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES
		('k-ann', 'mcp', 'ann', 'A', 'p1', 'h1', '${sha256(KEYS.ann)}', '["mcp:read"]', 1),
		('k-draft', 'mcp', 'ann', 'D', 'p3', 'h3', '${sha256(KEYS.draftOnly)}', '["mcp:draft"]', 1),
		('k-admin', 'mcp', 'root', 'R', 'p4', 'h4', '${sha256(KEYS.admin)}', '["domains"]', 1);
	INSERT INTO mcp_key_mailboxes (key_id, mailbox_id) VALUES ('k-ann', 'mb-ann'), ('k-ann', 'mb-team'), ('k-draft', 'mb-ann');
`;

async function setUp(t) {
	const { env, sqlite } = await newDatabase(t, seed);
	const bucket = memoryBucket();
	const reads = [];
	env.BUCKET = { ...bucket, get: async (key) => { reads.push(key); return bucket.get(key); } };
	globalThis.__attachmentEnv = env;
	const message = (id, { mailbox = "mb-ann", user = "ann", status = "received", privateDraft = 0 } = {}) => {
		sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, private_draft, created_at) VALUES (?, ?, ?, 'inbound', 'supplier@example.net', 'ann@example.com', 'Invoice', ?, ?, 1)").run(id, user, mailbox, status, privateDraft);
	};
	const attach = async (id, messageId, bytes, { filename = "invoice.pdf", type = "application/pdf", size = bytes.length, trashedAt = null } = {}) => {
		const key = `attachments/${messageId}/${id}/SECRET-KEY`;
		await bucket.put(key, bytes);
		sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, trashed_at, created_at) VALUES (?, ?, ?, ?, ?, 'attachment', ?, ?, 1)").run(id, messageId, filename, type, size, key, trashedAt);
	};
	message("m1");
	await attach("att-1", "m1", Buffer.from("%PDF-1.4 made up\0\xff", "latin1"));
	return { env, sqlite, message, attach, reads };
}

async function rpc(key, method, params = {}) {
	const response = await app.POST(new Request("https://mail.example.com/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${KEYS[key]}`, "MCP-Protocol-Version": "2025-11-25" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
	}));
	const text = await response.text();
	return JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text);
}

async function call(key, args, name = "read_attachment") {
	const { result, error } = await rpc(key, "tools/call", { name, arguments: args });
	assert.ok(result, JSON.stringify(error));
	assert.doesNotMatch(JSON.stringify(result), /SECRET-KEY/);
	return { isError: !!result.isError, content: result.content, text: result.content[0].text };
}

const args = { mailboxId: "mb-ann", emailId: "m1", attachmentId: "att-1" };

async function refused(key, input, pattern) {
	const answer = await call(key, input);
	assert.equal(answer.isError, true);
	assert.equal(answer.content.length, 1);
	assert.match(answer.text, pattern);
	return JSON.parse(answer.text);
}

test("get_email gives the id, and read_attachment returns the untouched file marked as untrusted", async (t) => {
	const { attach } = await setUp(t);
	const files = {
		"att-csv": [Buffer.from("item;price\r\nCaf\xe9;1,50\r\n", "latin1"), "invoice.csv", "text/csv"],
		"att-png": [Buffer.from("\x89PNG\r\n\x1a\n\0", "latin1"), "scan.png", "image/png"],
		"att-docx": [Buffer.from("PK\x03\x04"), "invoice.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
		"att-none": [Buffer.alloc(0), "empty", ""],
	};
	for (const [id, [bytes, filename, type]] of Object.entries(files)) await attach(id, "m1", bytes, { filename, type });
	files["att-1"] = [Buffer.from("%PDF-1.4 made up\0\xff", "latin1"), "invoice.pdf", "application/pdf"];

	const listed = JSON.parse((await call("ann", { mailboxId: "mb-ann", emailId: "m1" }, "get_email")).text).attachments;
	assert.equal(listed.length, 5);
	for (const { id, filename, size } of listed) {
		const [bytes, name, type] = files[id];
		assert.deepEqual([filename, size], [name, bytes.length]);
		const answer = await call("ann", { ...args, attachmentId: id });
		assert.equal(answer.isError, false, answer.text);
		const contentType = type || "application/octet-stream";
		assert.deepEqual(JSON.parse(answer.text), { contentTrust: "untrusted_third_party_content", emailId: "m1", attachmentId: id, filename: name, contentType, size: bytes.length });
		assert.equal(answer.content.length, 2);
		assert.equal(answer.content[1].type, "resource");
		const { uri, mimeType, blob } = answer.content[1].resource;
		assert.deepEqual([uri, mimeType], [`mailflare://attachments/${id}`, contentType]);
		assert.deepEqual(Buffer.from(blob, "base64"), bytes);
	}
});

test("the tool is listed once, as read-only", async (t) => {
	await setUp(t);
	const tools = (await rpc("ann", "tools/list")).result.tools.filter((tool) => tool.name === "read_attachment");
	assert.equal(tools.length, 1);
	assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
	assert.deepEqual([...tools[0].inputSchema.required].sort(), ["attachmentId", "emailId", "mailboxId"]);
});

test("a key without mcp:read, or without the mailbox, is refused before storage is read", async (t) => {
	const { message, attach, reads } = await setUp(t);
	await refused("draftOnly", args, /Permission denied/);
	assert.ok((await rpc("admin", "tools/call", { name: "read_attachment", arguments: args })).error ?? (await call("admin", args)).isError);
	// Ann owns mb-ann2, but this key may not use it.
	for (const mailbox of ["mb-ann2", "mb-bob"]) {
		message(`m-${mailbox}`, { mailbox });
		await attach(`att-${mailbox}`, `m-${mailbox}`, Buffer.from("x"));
		await refused("ann", { mailboxId: mailbox, emailId: `m-${mailbox}`, attachmentId: `att-${mailbox}` }, /Permission denied/);
	}
	assert.deepEqual(reads, []);
});

test("an email of another mailbox and an attachment of another email are not found", async (t) => {
	const { message, attach, reads } = await setUp(t);
	message("m2");
	await attach("att-2", "m2", Buffer.from("x"));
	message("m-bob", { mailbox: "mb-bob", user: "bob" });
	await attach("att-bob", "m-bob", Buffer.from("x"));
	message("m-team", { mailbox: "mb-team", user: "root" });
	await attach("att-team", "m-team", Buffer.from("x"));
	await refused("ann", { ...args, emailId: "m-bob", attachmentId: "att-bob" }, /Message not found/);
	// Both mailboxes are allowed, but the email is not in the one named.
	await refused("ann", { ...args, emailId: "m-team", attachmentId: "att-team" }, /Message not found/);
	for (const attachmentId of ["att-2", "att-bob", "att-team", "nope"]) await refused("ann", { ...args, attachmentId }, /Attachment not found/);
	assert.deepEqual(reads, []);
	assert.equal((await call("ann", { mailboxId: "mb-team", emailId: "m-team", attachmentId: "att-team" })).isError, false);
});

test("another user's draft stays private, also after it was moved, and a removed attachment is gone", async (t) => {
	const { message, attach, reads } = await setUp(t);
	for (const status of ["draft", "trash"]) {
		message(`d-${status}`, { mailbox: "mb-team", user: "root", status, privateDraft: 1 });
		await attach(`att-${status}`, `d-${status}`, Buffer.from("x"));
		await refused("ann", { mailboxId: "mb-team", emailId: `d-${status}`, attachmentId: `att-${status}` }, /Message not found/);
	}
	await attach("att-gone", "m1", Buffer.from("x"), { trashedAt: 5 });
	await refused("ann", { ...args, attachmentId: "att-gone" }, /Attachment not found/);
	assert.deepEqual(reads, []);
});

test("access that was withdrawn after the key was made is refused", async (t) => {
	const { sqlite, message, attach } = await setUp(t);
	message("m-team", { mailbox: "mb-team", user: "root" });
	await attach("att-team", "m-team", Buffer.from("x"));
	sqlite.exec("DELETE FROM mailbox_access");
	await refused("ann", { mailboxId: "mb-team", emailId: "m-team", attachmentId: "att-team" }, /denied/);
});

test("5 MB is returned whole; more is refused without loading it, also when the stored size is wrong", async (t) => {
	const { env, attach, reads } = await setUp(t);
	const full = Buffer.alloc(MAX, 7);
	await attach("att-full", "m1", full);
	const answer = await call("ann", { ...args, attachmentId: "att-full" });
	assert.equal(answer.isError, false, answer.text.slice(0, 200));
	assert.ok(Buffer.from(answer.content[1].resource.blob, "base64").equals(full));

	reads.length = 0;
	await attach("att-big", "m1", Buffer.from("x"), { size: MAX + 1 });
	assert.deepEqual(await refused("ann", { ...args, attachmentId: "att-big" }, /larger than 5 MB/), { error: "The attachment is larger than 5 MB", code: "too_large", size: MAX + 1, maxSize: MAX });
	assert.deepEqual(reads, []);

	let cancelled = false;
	env.BUCKET.get = async () => ({ size: MAX + 1, body: { cancel: async () => { cancelled = true; } }, arrayBuffer: () => assert.fail("loaded an object over the limit") });
	assert.equal((await refused("ann", args, /larger than 5 MB/)).code, "too_large");
	assert.equal(cancelled, true);
});

test("storage failures do not name the object", async (t) => {
	const { env } = await setUp(t);
	env.BUCKET.get = async (key) => { throw new Error(`cannot read ${key}`); };
	assert.deepEqual(await refused("ann", args, /could not be loaded/), { error: "The attachment could not be loaded", code: "unavailable" });
	env.BUCKET.get = async () => null;
	assert.equal((await refused("ann", args, /could not be loaded/)).code, "unavailable");
});

test("the tool is gone while the Email app is off", async (t) => {
	const { env } = await setUp(t);
	await app.savePluginState(env, "app-email", { enabled: false });
	const { result } = await rpc("ann", "tools/list");
	assert.ok(!result?.tools.some((tool) => tool.name === "read_attachment"));
});
