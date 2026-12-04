#!/usr/bin/env node
/**
 * This fork's step between downloading the plugins and building them. Plugins are cloned at a release tag, which their
 * repository can move, so every downloaded plugin must match the content hash in `patches/plugins.lock.json`. Then
 * `patches/plugin-<id>@<version>.patch` is applied to the plugins this fork changes, and the result is checked too.
 * Any difference stops the build. Safe to run again: a plugin that is already patched is left alone.
 *
 * After changing plugin versions or a patch, review the plugins' changes and run
 * `node scripts/fetch-plugins.mjs && node scripts/patch-plugins.mjs --update` on freshly downloaded plugins.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginFolders } from "./plugin-dirs.mjs";

/** SHA-256 over every file's path and content, in path order. */
export function folderHash(directory) {
	const files = readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => {
			if (!entry.isFile()) throw new Error(`${join(entry.parentPath, entry.name)} is not a plain file`);
			return relative(directory, join(entry.parentPath, entry.name));
		})
		.sort();
	const hash = createHash("sha256");
	for (const file of files) hash.update(`${file}\0${createHash("sha256").update(readFileSync(join(directory, file))).digest("hex")}\n`);
	return hash.digest("hex");
}

export function patchPlugins(root, { update = false } = {}) {
	const lockPath = join(root, "patches", "plugins.lock.json");
	const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
	const next = {};
	const patched = [];
	const unused = new Set(readdirSync(join(root, "patches")).filter((name) => name.endsWith(".patch")));
	for (const { name, directory, manifest } of pluginFolders(root)) {
		const { version } = manifest;
		const patch = `${name}@${version}.patch`;
		const hasPatch = unused.delete(patch);
		const entry = lock[name];
		let hash = folderHash(directory);
		if (update) next[name] = { version, sha256: hash };
		else {
			if (entry?.version !== version) throw new Error(`${name} ${version} is not in patches/plugins.lock.json (locked: ${entry?.version ?? "none"})`);
			if (hasPatch !== Boolean(entry.patched)) throw new Error(`patches/${patch} and patches/plugins.lock.json do not agree`);
			if (hasPatch && hash === entry.patched) continue;
			if (hash !== entry.sha256) throw new Error(`${name} ${version} is not the release this fork reviewed: its content hash is ${hash}, expected ${entry.sha256}`);
		}
		if (!hasPatch) continue;
		// The folder itself, not the link to it: Git does not write through a link.
		const target = relative(realpathSync(root), realpathSync(directory)).replaceAll("\\", "/");
		execFileSync("git", ["apply", "--whitespace=nowarn", `--directory=${target}`, join("patches", patch)], { cwd: root, stdio: "inherit" });
		hash = folderHash(directory);
		if (update) next[name].patched = hash;
		else if (hash !== entry.patched) throw new Error(`${name} ${version} does not match its expected content after patches/${patch}`);
		patched.push(name);
	}
	if (unused.size) throw new Error(`No downloaded plugin matches ${[...unused].join(", ")}; port or remove the patch`);
	if (update) writeFileSync(lockPath, `${JSON.stringify(next, null, "\t")}\n`);
	else {
		const missing = Object.keys(lock).filter((name) => !existsSync(join(root, "extensions", name)));
		if (missing.length) throw new Error(`Not downloaded: ${missing.join(", ")}`);
	}
	return patched;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const patched = patchPlugins(join(dirname(fileURLToPath(import.meta.url)), ".."), { update: process.argv.includes("--update") });
		console.log(`Plugins match patches/plugins.lock.json${patched.length ? `; patched: ${patched.join(", ")}` : ""}`);
	} catch (error) {
		console.error(`patch-plugins: ${error.message}`);
		process.exit(1);
	}
}
