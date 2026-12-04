import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { patchPlugins } from "../scripts/patch-plugins.mjs";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "patch-plugins-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const plugin = join(root, "extensions", "plugin-demo@1.0.0");
	mkdirSync(plugin, { recursive: true });
	mkdirSync(join(root, "patches"));
	writeFileSync(join(plugin, "package.json"), '{"version":"1.0.0","mailflare":{"id":"demo"}}');
	writeFileSync(join(plugin, "index.js"), "one\n");
	symlinkSync("plugin-demo@1.0.0", join(root, "extensions", "plugin-demo"));
	writeFileSync(join(root, "patches", "plugin-demo@1.0.0.patch"), "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-one\n+two\n");
	return { root, file: join(plugin, "index.js") };
}

test("a reviewed release is patched once and stays patched", (t) => {
	const { root, file } = fixture(t);
	patchPlugins(root, { update: true });
	writeFileSync(file, "one\n");
	assert.deepEqual(patchPlugins(root), ["plugin-demo"]);
	assert.equal(readFileSync(file, "utf8"), "two\n");
	assert.deepEqual(patchPlugins(root), []);
});

test("changed content, an unknown version and an unused patch stop the build", (t) => {
	const { root, file } = fixture(t);
	patchPlugins(root, { update: true });
	appendFileSync(file, "moved tag\n");
	assert.throws(() => patchPlugins(root), /not the release this fork reviewed/);
	writeFileSync(file, "one\n");
	writeFileSync(join(root, "patches", "plugin-gone@1.0.0.patch"), "");
	assert.throws(() => patchPlugins(root), /port or remove the patch/);
	rmSync(join(root, "patches", "plugin-gone@1.0.0.patch"));
	writeFileSync(join(root, "extensions", "plugin-demo", "package.json"), '{"version":"1.0.1","mailflare":{"id":"demo"}}');
	assert.throws(() => patchPlugins(root), /not in patches\/plugins\.lock\.json/);
});
