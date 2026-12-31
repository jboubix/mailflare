/**
 * A tool failed in a way the caller should read: over MCP it becomes `{ error, ...data }` with `isError`, in the Assistant
 * it is thrown like any other tool error. Anything else thrown is reported by its message.
 */
export class ToolFailure extends Error {
	constructor(message: string, readonly data: Record<string, unknown> = {}) {
		super(message);
	}
}

/** A tool's answer that also carries a file. Over MCP `data` is the usual JSON text, followed by the file as an embedded resource. */
export class ToolFile {
	constructor(readonly data: Record<string, unknown>, readonly resource: { uri: string; mimeType: string; blob: string }) {}
}
