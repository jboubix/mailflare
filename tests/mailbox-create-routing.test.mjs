import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, beforeEach } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { build } from "esbuild";

// Creating a mailbox provisions Cloudflare Email Routing rules. These tests run
// the real routes, routing helpers and Cloudflare client against an in-memory
// database and a fake Cloudflare that, like the real one, refuses a second
// rule for an address with 409 / code 2014.

const project = join(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(project, "node_modules", "mailbox-create-routing-test-"));
const realFetch = globalThis.fetch;
const realWarn = console.warn;
after(() => {
	rmSync(temporary, { recursive: true, force: true });
	globalThis.fetch = realFetch;
	console.warn = realWarn;
});

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(){return globalThis.mailboxCreateDb}",
	"@/lib/cloudflare": "export function getEnv(){return {CF_TOKEN:'token'}}",
	"@/lib/auth/cookies": "export async function requireUser(){return globalThis.mailboxCreateUser}",
	"@/lib/auth/admin": "export function canManageUserAccount(){return true}",
	"@/lib/api/admin-auth": "export async function authenticateAdminApiKey(){return {userId:'u-owner'}} export async function canShareAdminMailboxes(){return false}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canShareMailboxes:false}}",
	"@/lib/deliverability/report-address": "export async function isReportAddressReserved(){return false}",
	"@/lib/domains/deletion": "export async function isDomainPendingDeletion(){return false}",
	"@/lib/mailboxes/access": "export async function listAccessibleMailboxes(){return []}",
	// These two load every plugin of the build and do not take part in creating a mailbox's routing.
	"@/lib/send-as/service": "export async function listVerifiedSendAsAddresses(){return []}",
	"@/lib/activity/record": "export async function recordActivity(){}",
	// The email app's route wraps its handlers in the app switch; run the handlers directly.
	"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate=(_app,handler)=>handler;",
};
const mocked = new RegExp(`^(${Object.keys(mocks).map((key) => key.replace(/[/.]/g, "\\$&")).join("|")})$`);

await build({
	stdin: {
		contents: `
			export * as dashboard from './extensions/plugin-app-email/src/routes/mailboxes/route';
			export * as api from './src/app/api/v1/mailboxes/utils';
			export * as schema from './src/db/schema';
			export * as addresses from './src/lib/mailboxes/domain-addresses';
		`,
		resolveDir: project,
		loader: "ts",
	},
	outfile: join(temporary, "routes.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	alias: { "@": join(project, "src") },
	plugins: [{
		name: "test-mocks",
		setup(builder) {
			builder.onResolve({ filter: mocked }, (args) => ({ path: args.path, namespace: "mock" }));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js" }));
		},
	}],
	logLevel: "silent",
});

const { dashboard, api, schema, addresses } = await import(pathToFileURL(join(temporary, "routes.mjs")).href);

const ZONES = { "d1": "z-dons", "d2": "z-lessdate", "d3": "z-kwiz" };
const quote = (value) => `"${value.replaceAll('"', '""')}"`;
let sqlite;
let zones;
let requests;
let warnings;
let nextRuleId;

const worker = (address) => ({
	actions: [{ type: "worker", value: ["mailflare"] }],
	enabled: true,
	matchers: [{ type: "literal", field: "to", value: address }],
	name: `Route ${address} to mailflare`,
});
const forward = (address) => ({
	actions: [{ type: "forward", value: ["owner@elsewhere.test"] }],
	enabled: true,
	matchers: [{ type: "literal", field: "to", value: address }],
	name: "hand-made forward",
});
const addRule = (zone, rule) => zones[zone].push({ id: `rule-${nextRuleId++}`, priority: 0, ...rule });
const literals = (zone) => zones[zone].map((rule) => `${rule.matchers[0].value}:${rule.actions[0].type}`).sort();

function fakeCloudflare(url, init = {}) {
	const method = init.method ?? "GET";
	const path = new URL(String(url)).pathname.replace("/client/v4", "");
	requests.push(`${method} ${path}`);
	const reply = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status }));
	const match = path.match(/^\/zones\/([^/]+)\/email\/routing\/rules(?:\/([^/]+))?$/);
	if (!match) return reply(404, { success: false, errors: [{ code: 7003, message: "No route" }], result: null });
	const [, zoneId, ruleId] = match;
	const rules = zones[zoneId];
	if (method === "GET") return reply(200, { success: true, errors: [], result: rules, result_info: { total_pages: 1 } });
	if (method === "POST") {
		const body = JSON.parse(init.body);
		const address = body.matchers[0].value;
		if (rules.some((rule) => rule.matchers.some((matcher) => matcher.value === address))) {
			return reply(409, { success: false, errors: [{ code: 2014, message: "Duplicated Zone rule" }], result: null });
		}
		if (globalThis.failCreateFor === address) {
			return reply(500, { success: false, errors: [{ code: 1000, message: "Internal error" }], result: null });
		}
		const rule = { id: `rule-${nextRuleId++}`, priority: 0, ...body };
		rules.push(rule);
		return reply(200, { success: true, errors: [], result: rule });
	}
	if (method === "DELETE") {
		const index = rules.findIndex((rule) => rule.id === ruleId);
		if (index >= 0) rules.splice(index, 1);
		return reply(200, { success: true, errors: [], result: { id: ruleId } });
	}
	return reply(405, { success: false, errors: [{ code: 1, message: "Unexpected method" }], result: null });
}

beforeEach(() => {
	sqlite?.close();
	sqlite = new DatabaseSync(":memory:");
	for (const value of Object.values(schema)) {
		let table;
		try {
			table = getTableConfig(value);
		} catch {
			continue;
		}
		sqlite.exec(`CREATE TABLE ${quote(table.name)} (${table.columns.map((column) => `${quote(column.name)} ${column.getSQLType()}`).join(",")})`);
	}
	globalThis.mailboxCreateDb = drizzle(async (sql, params, method) => {
		const query = sqlite.prepare(sql);
		if (method === "run") {
			query.run(...params);
			return { rows: [] };
		}
		query.setReturnArrays(true);
		return { rows: query.all(...params) };
	});
	globalThis.mailboxCreateUser = { id: "u-owner", role: "admin", email: "owner@dons.test" };
	globalThis.failCreateFor = undefined;
	sqlite.exec(`
		INSERT INTO users(id, name, email, role) VALUES ('u-owner', 'Owner', 'owner@dons.test', 'admin');
		INSERT INTO domains(id, user_id, hostname, status, zone_id, receiving_provider) VALUES
			('d1', 'u-owner', 'dons.test', 'active', '${ZONES.d1}', 'cloudflare'),
			('d2', 'u-owner', 'lessdate.test', 'active', '${ZONES.d2}', 'cloudflare'),
			('d3', 'u-owner', 'kwiz.test', 'active', '${ZONES.d3}', 'cloudflare');
	`);
	zones = Object.fromEntries(Object.values(ZONES).map((zone) => [zone, []]));
	nextRuleId = 1;
	requests = [];
	warnings = [];
	globalThis.fetch = fakeCloudflare;
	console.warn = (...args) => warnings.push(args.join(" "));
});

const dashboardCreate = (body) => dashboard.POST(new Request("https://mail.test/api/mailboxes", {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ domainId: "d1", ownerUserId: "u-owner", displayName: "Contact", ...body }),
}));
const apiCreate = (body) => api.POST(new Request("https://mail.test/api/v1/mailboxes", {
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({ domainId: "d1", ...body }),
}));
const storedAliases = () => sqlite.prepare("SELECT domain_id, local_part, enabled FROM mailbox_aliases ORDER BY domain_id").all().map((row) => ({ ...row }));
const senderAddresses = async (id) => {
	const [mailbox] = sqlite.prepare("SELECT id, domain_id, local_part, use_all_domains FROM mailboxes WHERE id = ?").all(id);
	return addresses.getMailboxDomainAddresses(globalThis.mailboxCreateDb, { id: mailbox.id, domainId: mailbox.domain_id, localPart: mailbox.local_part, useAllDomains: !!mailbox.use_all_domains });
};
const storedMailboxes = () => sqlite.prepare("SELECT local_part, domain_id, use_all_domains FROM mailboxes ORDER BY local_part").all().map((row) => ({ ...row }));

for (const [name, create] of [["dashboard", dashboardCreate], ["API", apiCreate]]) {
	test(`${name}: a new mailbox only receives on its own domain by default`, async () => {
		addRule(ZONES.d2, forward("contact@lessdate.test"));
		const response = await create({ localPart: "contact" });
		assert.ok(response.ok, await response.clone().text());
		const json = await response.json();
		assert.equal(json.useAllDomains, false);
		assert.deepEqual(json.skippedAddresses, []);
		assert.deepEqual(storedAliases(), []);
		assert.deepEqual(await senderAddresses(json.id), ["contact@dons.test"]);
		assert.deepEqual(storedMailboxes(), [{ local_part: "contact", domain_id: "d1", use_all_domains: 0 }]);
		assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:worker"]);
		assert.deepEqual(literals(ZONES.d2), ["contact@lessdate.test:forward"]);
		assert.deepEqual(literals(ZONES.d3), []);
		assert.ok(!requests.some((request) => request.includes(ZONES.d2) || request.includes(ZONES.d3)), "other zones are not touched");
	});

	test(`${name}: use all domains skips a domain whose address another rule already handles`, async () => {
		addRule(ZONES.d2, forward("contact@lessdate.test"));
		const response = await create({ localPart: "contact", useAllDomains: true });
		assert.ok(response.ok, await response.clone().text());
		const json = await response.json();
		assert.equal(json.useAllDomains, true);
		assert.deepEqual(json.skippedAddresses, ["contact@lessdate.test"]);
		assert.deepEqual(storedMailboxes(), [{ local_part: "contact", domain_id: "d1", use_all_domains: 1 }]);
		assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:worker"]);
		assert.deepEqual(literals(ZONES.d2), ["contact@lessdate.test:forward"], "the forward is left alone");
		assert.deepEqual(literals(ZONES.d3), ["contact@kwiz.test:worker"]);
		assert.ok(!requests.some((request) => request === `POST /zones/${ZONES.d2}/email/routing/rules`), "no doomed create is sent");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /contact@lessdate\.test/);
		// The skipped address is recorded as a disabled alias, so the mailbox cannot send as it.
		assert.deepEqual(storedAliases(), [{ domain_id: "d2", local_part: "contact", enabled: 0 }]);
		assert.deepEqual((await senderAddresses(json.id)).sort(), ["contact@dons.test", "contact@kwiz.test"]);
		// Re-running the routing (a domain re-added, the mailbox edited) neither fails nor duplicates the record.
		const again = await addresses.ensureMailboxDomainRouting({ CF_TOKEN: "token" }, globalThis.mailboxCreateDb, { id: json.id, domainId: "d1", localPart: "contact", useAllDomains: true });
		assert.deepEqual(again.skipped, ["contact@lessdate.test"]);
		assert.deepEqual(literals(ZONES.d2), ["contact@lessdate.test:forward"]);
	});

	test(`${name}: a conflict the listing missed (409 code 2014) also skips that domain`, async () => {
		// Another writer adds the forward between the listing and the create.
		const realFake = globalThis.fetch;
		globalThis.fetch = (url, init = {}) => {
			if ((init.method ?? "GET") === "POST" && String(url).includes(ZONES.d3)) addRule(ZONES.d3, forward("contact@kwiz.test"));
			return realFake(url, init);
		};
		const response = await create({ localPart: "contact", useAllDomains: true });
		assert.ok(response.ok, await response.clone().text());
		const json = await response.json();
		assert.deepEqual(json.skippedAddresses, ["contact@kwiz.test"]);
		assert.deepEqual((await senderAddresses(json.id)).sort(), ["contact@dons.test", "contact@lessdate.test"]);
		assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:worker"]);
		assert.deepEqual(literals(ZONES.d2), ["contact@lessdate.test:worker"]);
		assert.deepEqual(literals(ZONES.d3), ["contact@kwiz.test:forward"]);
	});

	test(`${name}: a conflicting rule on the mailbox's own domain still fails, clearly, and leaves nothing behind`, async () => {
		addRule(ZONES.d1, forward("contact@dons.test"));
		const response = await create({ localPart: "contact", useAllDomains: true });
		assert.equal(response.status, 502);
		const { error } = await response.json();
		assert.match(error, /contact@dons\.test already has a Cloudflare Email Routing rule that does not deliver to mailflare/);
		assert.match(error, /forward to owner@elsewhere\.test/);
		assert.deepEqual(storedMailboxes(), []);
		assert.deepEqual(storedAliases(), []);
		assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:forward"]);
		assert.deepEqual(literals(ZONES.d2), [], "the rule created on another domain was rolled back");
		assert.deepEqual(literals(ZONES.d3), [], "the rule created on another domain was rolled back");
	});

	test(`${name}: a failed create rolls back the rules it already made and keeps existing ones`, async () => {
		addRule(ZONES.d3, worker("jboubix@kwiz.test"));
		globalThis.failCreateFor = "contact@lessdate.test";
		const response = await create({ localPart: "contact", useAllDomains: true });
		assert.equal(response.status, 502);
		assert.deepEqual(storedMailboxes(), []);
		assert.deepEqual(literals(ZONES.d1), [], "contact@dons.test was created, then removed");
		assert.deepEqual(literals(ZONES.d2), []);
		assert.deepEqual(literals(ZONES.d3), ["jboubix@kwiz.test:worker"], "rules from before the attempt stay");
		// A retry that succeeds leaves exactly one rule per address.
		globalThis.failCreateFor = undefined;
		const retry = await create({ localPart: "contact", useAllDomains: true });
		assert.ok(retry.ok, await retry.clone().text());
		assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:worker"]);
		assert.deepEqual(literals(ZONES.d2), ["contact@lessdate.test:worker"]);
		assert.deepEqual(literals(ZONES.d3), ["contact@kwiz.test:worker", "jboubix@kwiz.test:worker"]);
	});
}

test("an existing Worker rule for the address is reused, not duplicated", async () => {
	addRule(ZONES.d1, worker("contact@dons.test"));
	const response = await dashboardCreate({ localPart: "contact" });
	assert.ok(response.ok, await response.clone().text());
	assert.deepEqual(literals(ZONES.d1), ["contact@dons.test:worker"]);
	assert.ok(!requests.some((request) => request.startsWith("POST")));
});

test("a disabled alias that another rule now owns is skipped without recording a new exclusion", async () => {
	const response = await dashboardCreate({ localPart: "contact", useAllDomains: true });
	assert.ok(response.ok, await response.clone().text());
	const { id } = await response.json();
	sqlite.exec(`INSERT INTO mailbox_aliases(id, mailbox_id, domain_id, local_part, enabled, masked) VALUES ('a-sales', '${id}', 'd2', 'sales', 0, 0)`);
	addRule(ZONES.d2, forward("sales@lessdate.test"));
	const again = await addresses.ensureMailboxDomainRouting({ CF_TOKEN: "token" }, globalThis.mailboxCreateDb, { id, domainId: "d1", localPart: "contact", useAllDomains: true });
	assert.deepEqual(again.skipped, ["sales@lessdate.test"]);
	assert.deepEqual(storedAliases(), [{ domain_id: "d2", local_part: "sales", enabled: 0 }], "contact@lessdate.test is not excluded by mistake");
	assert.deepEqual((await senderAddresses(id)).sort(), ["contact@dons.test", "contact@kwiz.test", "contact@lessdate.test"]);
});
