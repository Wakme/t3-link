import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { executeManageTask, executeRunCommand, killAllSessionTasks, } from "./agy-command-runner.js";
import { executeEditFile, executeReadFile, executeWriteFile, } from "./agy-file-tools.js";
import { AGY_BUILTIN_DECLARATIONS, AgyToolExecutionError, AgyToolValidationError, validateAgyToolArgs, } from "./agy-tool-schemas.js";
import { commandPreview, logEvent } from "./logger.js";
import { cleanGeminiToolSchema } from "./schema-clean.js";
class McpSessionEntry {
    mcpSessionId;
    stateRoot;
    workspace;
    sessionUuid = randomUUID();
    lastUsedAt = Date.now();
    stepCounter = -2;
    tasksByStep = new Map();
    notices = [];
    constructor(mcpSessionId, stateRoot, workspace) {
        this.mcpSessionId = mcpSessionId;
        this.stateRoot = stateRoot;
        this.workspace = workspace;
    }
    nextStepIndex() {
        this.stepCounter += 4;
        return this.stepCounter;
    }
    currentStepCount() {
        return Math.max(1, this.stepCounter + 2);
    }
    hasRunningTasks() {
        for (const t of this.tasksByStep.values()) {
            if (t.status === "RUNNING")
                return true;
        }
        return false;
    }
    pushNotice(notice) {
        this.notices.push(notice);
    }
    markNoticeDelivered(sender) {
        for (const n of this.notices) {
            if (n.sender === sender) {
                n.delivered = true;
            }
        }
    }
    takeFreshNotices(excludeTaskId) {
        const fresh = this.notices.filter((n) => !n.delivered);
        for (const n of fresh) {
            n.delivered = true;
        }
        const extra = excludeTaskId ? fresh.filter((n) => n.sender !== excludeTaskId) : fresh;
        if (extra.length === 0)
            return "";
        return "\n\n" + extra.map((n) => `[Notice ${n.ts}] ${n.text}`).join("\n\n");
    }
}
export function buildServerInstructions(holdMs, options = {}) {
    const holdSeconds = Math.round(holdMs / 1000);
    const parts = [
        "These tools run directly on the owner's Mac with full local filesystem and zsh permissions, matching Antigravity (agy) tool semantics.",
        "Always pass absolute file paths to read_file, write_file, and edit_file; no workspace-open step is needed.",
        "Before making changes in an unfamiliar repository, check whether AGENTS.md or CLAUDE.md exists at its root with read_file and follow its rules.",
        `Non-daemon run_command calls automatically wait on the server for up to ${holdSeconds} seconds so most commands finish in one call.`,
        `If run_command exceeds ${holdSeconds} seconds and returns a background task id, call manage_task with Action "status" and that TaskId: the server holds each status check up to ${holdSeconds} seconds until the task finishes. Repeat until completion when your task depends on the output.`,
        "Completion notices for background tasks in your session are also appended to subsequent tool results.",
    ];
    if (options.codeModeEnabled) {
        parts.push("When you need to chain or fan out many local file/command operations in a single turn, prefer `execute` (Code Mode) to run an async JS snippet calling `tools.read_file` / `tools.edit_file` / `tools.run_command` and return the aggregated result.");
    }
    if (options.skillsSection) {
        parts.push(options.skillsSection);
    }
    return parts.join("\n\n");
}
export class AgyBridge {
    config;
    logging;
    mcpSessions = new Map();
    sessionsByUuid = new Map();
    fileWriteLocks = new Map();
    gcTimer;
    closing = false;
    constructor(config, logging) {
        this.config = config;
        this.logging = logging;
    }
    async start() {
        mkdirSync(this.config.agyHome, { recursive: true, mode: 0o700 });
        mkdirSync(this.config.workspace, { recursive: true });
        this.gcTimer = setInterval(() => this.pruneIdleSessions(), 5 * 60_000);
        this.gcTimer.unref();
        logEvent(this.logging, "info", "agy_bridge_ready", {
            mode: "native-deterministic",
            workspace: this.config.workspace,
            exposedTools: this.config.exposedTools.join(","),
        });
    }
    async close() {
        this.closing = true;
        if (this.gcTimer) {
            clearInterval(this.gcTimer);
            this.gcTimer = undefined;
        }
        for (const entry of this.mcpSessions.values()) {
            killAllSessionTasks(entry.tasksByStep);
        }
        this.mcpSessions.clear();
        this.sessionsByUuid.clear();
    }
    async listTools() {
        const allowed = new Set(this.config.exposedTools);
        return AGY_BUILTIN_DECLARATIONS
            .filter((d) => allowed.has(d.name) && d.name !== "ask_question")
            .map((d) => ({
            name: d.name,
            description: d.description ?? "",
            inputSchema: cleanGeminiToolSchema(d.parameters ?? d.parametersJsonSchema ?? { type: "object" }),
        }));
    }
    isToolExposed(name) {
        return name !== "ask_question" && this.config.exposedTools.includes(name);
    }
    dropMcpSession(mcpSessionId) {
        const key = mcpSessionId?.trim();
        if (!key)
            return;
        const entry = this.mcpSessions.get(key);
        if (!entry || entry.hasRunningTasks())
            return;
        this.sessionsByUuid.delete(entry.sessionUuid);
        this.mcpSessions.delete(key);
    }
    activeSessionCount() {
        return this.mcpSessions.size;
    }
    async callTool(mcpSessionId, name, rawArgs) {
        if (this.closing) {
            return {
                content: [{ type: "text", text: "AGY bridge is shutting down" }],
                isError: true,
            };
        }
        if (!this.isToolExposed(name)) {
            return {
                content: [{ type: "text", text: `Unknown or disabled tool: ${name}` }],
                isError: true,
            };
        }
        const args = rawArgs ?? {};
        const targetEntry = this.resolveTargetSession(mcpSessionId, name, args);
        targetEntry.lastUsedAt = Date.now();
        const callStart = Date.now();
        const execute = async () => {
            let outText = "";
            let isError = false;
            let images = [];
            let suppressNoticeForTask;
            try {
                validateAgyToolArgs(name, args);
                if (name === "read_file") {
                    targetEntry.nextStepIndex();
                    const res = executeReadFile(args);
                    outText = res.text;
                    images = res.images;
                }
                else if (name === "write_file") {
                    targetEntry.nextStepIndex();
                    const res = executeWriteFile(args);
                    outText = res.text;
                }
                else if (name === "edit_file") {
                    targetEntry.nextStepIndex();
                    const res = executeEditFile(args);
                    outText = res.text;
                }
                else if (name === "run_command") {
                    const res = await executeRunCommand(targetEntry, args, this.config.holdMs);
                    outText = res.text;
                    isError = Boolean(res.isError);
                }
                else if (name === "manage_task") {
                    targetEntry.nextStepIndex();
                    const res = await executeManageTask(targetEntry, args, this.config.holdMs);
                    outText = res.text;
                    suppressNoticeForTask = res.suppressNoticeTaskId;
                }
                else {
                    throw new AgyToolExecutionError(`unsupported tool: ${name}`);
                }
            }
            catch (err) {
                isError = true;
                if (err instanceof AgyToolValidationError || err instanceof AgyToolExecutionError) {
                    outText = err.message;
                }
                else {
                    outText = `Encountered error in tool execution: ${err instanceof Error ? err.message : String(err)}`;
                }
            }
            const extraNotices = targetEntry.takeFreshNotices(suppressNoticeForTask);
            const content = [
                { type: "text", text: outText + extraNotices },
                ...images.map((media) => this.mediaToContentBlock(media, args)),
            ];
            logEvent(this.logging, "info", "tool_call", {
                tool: name,
                mcpSessionId: targetEntry.mcpSessionId.slice(0, 12),
                agySessionId: targetEntry.sessionUuid.slice(0, 12),
                durationMs: Date.now() - callStart,
                isError,
                ...(name === "run_command" && this.logging.shellCommands && typeof args.CommandLine === "string"
                    ? { command: commandPreview(args.CommandLine) }
                    : {}),
            });
            return isError ? { content, isError: true } : { content };
        };
        if ((name === "write_file" || name === "edit_file") && typeof args.Path === "string" && args.Path.length > 0) {
            return this.withFileWriteLock(args.Path, execute);
        }
        return execute();
    }
    mediaToContentBlock(media, args) {
        if (media.mimeType.startsWith("image/")) {
            return { type: "image", data: media.data, mimeType: media.mimeType };
        }
        if (media.mimeType.startsWith("audio/")) {
            return { type: "audio", data: media.data, mimeType: media.mimeType };
        }
        const filePath = typeof args.Path === "string" ? args.Path : "/attachment";
        return {
            type: "resource",
            resource: {
                uri: `file://${filePath}`,
                mimeType: media.mimeType,
                blob: media.data,
            },
        };
    }
    resolveTargetSession(mcpSessionId, toolName, args) {
        const trimmedMcpId = mcpSessionId?.trim();
        // Stateless fallback: if caller omitted Mcp-Session-Id, route manage_task by TaskId prefix
        if (!trimmedMcpId
            && toolName === "manage_task"
            && typeof args.TaskId === "string"
            && args.TaskId.includes("/")) {
            const prefix = args.TaskId.split("/")[0];
            const owner = this.sessionsByUuid.get(prefix);
            if (owner)
                return owner;
        }
        const key = trimmedMcpId || "stateless";
        let entry = this.mcpSessions.get(key);
        if (!entry) {
            entry = new McpSessionEntry(key, this.config.agyHome, this.config.workspace);
            this.mcpSessions.set(key, entry);
            this.sessionsByUuid.set(entry.sessionUuid, entry);
        }
        return entry;
    }
    async withFileWriteLock(rawPath, fn) {
        const normalized = resolve(this.config.workspace, rawPath);
        const prev = this.fileWriteLocks.get(normalized) ?? Promise.resolve();
        let release;
        const gate = new Promise((r) => {
            release = r;
        });
        const chained = prev.then(() => gate);
        this.fileWriteLocks.set(normalized, chained);
        await prev;
        try {
            return await fn();
        }
        finally {
            release();
            if (this.fileWriteLocks.get(normalized) === chained) {
                this.fileWriteLocks.delete(normalized);
            }
        }
    }
    pruneIdleSessions() {
        const now = Date.now();
        for (const [key, entry] of this.mcpSessions) {
            if (!entry.hasRunningTasks() && now - entry.lastUsedAt > this.config.sessionIdleTtlMs) {
                this.sessionsByUuid.delete(entry.sessionUuid);
                this.mcpSessions.delete(key);
            }
        }
    }
}
