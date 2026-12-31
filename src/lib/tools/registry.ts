import type { ToolEntry } from "@mailflare/plugin-sdk";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolSet } from "ai";
import { z } from "zod";
import type { SessionUser } from "@/lib/auth/types";
import type { McpPrincipal } from "@/lib/mcp/types";
import { activePlugins } from "@/lib/apps/registers";
import { isEmailAppOn } from "@/lib/apps/mail-app";
import { readAttachmentTool } from "@/lib/mcp/attachment-tool";
import { ToolFailure, ToolFile } from "./errors";
import type { ToolRunContext } from "./types";
import { recordToolActivity, recordToolCall } from "@/lib/activity/ai";

/*
 * Tools belong to the plugins that offer them (`registers.tools`). This is the one place that turns them into what the
 * chat Assistant and MCP serve, per request: only plugins that are built and on, only what the account may see.
 */

const run = (tool: ToolEntry) => tool.run as (context: unknown, input: unknown) => Promise<unknown>;

/** The tools of every active plugin that this account may see, in plugin order. */
export async function activeTools(env: CloudflareEnv, user: SessionUser): Promise<ToolEntry[]> {
	const plugins = await activePlugins(env, (plugin) => !!plugin.registers?.tools);
	const lists = await Promise.all(plugins.map((plugin) => plugin.registers!.tools!()));
	return lists.flat().filter((tool) => !tool.available || tool.available(user));
}

/** The Assistant's share: every tool not marked `assistant: false`, called with the chat's context. */
export async function assistantPluginTools(env: CloudflareEnv, context: ToolRunContext): Promise<ToolSet> {
	const out: ToolSet = {};
	for (const tool of await activeTools(env, context.user)) {
		if (tool.assistant === false) continue;
		out[tool.name] = { description: tool.description, inputSchema: tool.inputSchema as z.ZodType, execute: async (input: unknown) => {
			const result = await run(tool)(context, input);
			await recordToolActivity(env, context.user.id, "chat", tool.name, input, result);
			return result;
		} } as ToolSet[string];
	}
	return out;
}

const output = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], isError });

/** Mail and calendar text came from third parties; say so in the data the model reads, not only in the server instructions. */
function untrusted(value: unknown) {
	return value && typeof value === "object" && !Array.isArray(value) ? { contentTrust: "untrusted_third_party_content", ...value } : value;
}

/** One line per tool call so reads and writes done through an MCP key can be traced afterwards. */
function audit(principal: McpPrincipal, tool: string, mailboxId?: string) {
	console.info(JSON.stringify({ audit: "mcp", tool, userId: principal.user.id, mailboxId }));
}

/**
 * What MCP offers: the plugins' tools, plus the system's own `read_attachment`, which the Email app offers in the
 * chat only. An Email release that offers `read_attachment` over MCP itself replaces it.
 */
async function mcpTools(env: CloudflareEnv, user: SessionUser): Promise<ToolEntry[]> {
	const tools = (await activeTools(env, user)).filter((tool) => tool.mcp);
	const replaced = tools.some((tool) => (tool.mcp!.name ?? tool.name) === readAttachmentTool.name);
	return replaced || !(await isEmailAppOn(env)) ? tools : [...tools, readAttachmentTool];
}

/** Registers the plugin tools offered over MCP. Scope and mailbox checks happen here, before a tool runs. */
export async function registerPluginMcpTools(server: McpServer, env: CloudflareEnv, principal: McpPrincipal, baseUrl: string, authorization: string): Promise<void> {
	if (!principal.scopes.some((scope) => scope.startsWith("mcp:"))) return;
	for (const tool of await mcpTools(env, principal.user)) {
		const mcp = tool.mcp!;
		const name = mcp.name ?? tool.name;
		const base = tool.inputSchema as z.ZodObject<z.ZodRawShape>;
		const inputSchema = mcp.mailbox ? z.object({ mailboxId: z.string().min(1), ...base.shape }) : base;
		server.registerTool(name, {
			description: mcp.description ?? tool.description,
			inputSchema,
			annotations: { readOnlyHint: mcp.readOnly, destructiveHint: mcp.destructive, idempotentHint: mcp.idempotent, openWorldHint: mcp.openWorld ?? false },
		}, async (args: Record<string, unknown>) => {
			const mailboxId = mcp.mailbox ? String(args.mailboxId) : undefined;
			if (!mcp.selfChecked && (!principal.scopes.includes(mcp.scope) || (mailboxId && !principal.mailboxIds.includes(mailboxId)))) return output({ error: "Permission denied" }, true);
			if (!mcp.quiet) audit(principal, name, mailboxId);
			const context: ToolRunContext = {
				env, user: principal.user, mailboxId: mailboxId ?? "", origin: "mcp", mcpKeyId: principal.keyId,
				mcp: { keyId: principal.keyId, scopes: principal.scopes, mailboxIds: principal.mailboxIds, canApproveOwnSends: principal.canApproveOwnSends, baseUrl, authorization },
			};
			try {
				const result = await run(tool)(context, args);
				await recordToolCall(env, principal.user.id, "mcp", name);
				await recordToolActivity(env, principal.user.id, "mcp", name, args, result);
				const data = result instanceof ToolFile ? result.data : result;
				const answer = output(mcp.untrusted ? untrusted(data) : data);
				return result instanceof ToolFile ? { ...answer, content: [...answer.content, { type: "resource" as const, resource: result.resource }] } : answer;
			} catch (error) {
				if (error instanceof ToolFailure) return output({ error: error.message, ...error.data }, true);
				return output({ error: error instanceof Error ? error.message : "Tool failed" }, true);
			}
		});
	}
}
