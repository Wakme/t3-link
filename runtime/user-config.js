import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { applyEdits, modify, parse, printParseErrorCode, } from "jsonc-parser";
import * as z from "zod/v4";
import { defaultDevspaceConfig, devspaceConfigSchema, } from "./config-schema.js";
import { expandHomePath } from "./path-utils.js";
const devspaceAuthConfigSchema = z.object({
    ownerToken: z.string().optional(),
}).passthrough();
export function devspaceConfigDir(env = process.env) {
    return resolve(expandHomePath(env.DEVSPACE_CONFIG_DIR ?? join(homedir(), ".devspace")));
}
export function devspaceConfigPath(env = process.env) {
    return join(devspaceConfigDir(env), "config.jsonc");
}
export function devspaceAuthPath(env = process.env) {
    return join(devspaceConfigDir(env), "auth.json");
}
export function loadDevspaceFiles(env = process.env) {
    const dir = devspaceConfigDir(env);
    const configPath = devspaceConfigPath(env);
    const authPath = devspaceAuthPath(env);
    const configExists = existsSync(configPath);
    const authExists = existsSync(authPath);
    return {
        dir,
        configPath,
        authPath,
        configExists,
        authExists,
        config: configExists ? readJsoncConfig(configPath) : defaultDevspaceConfig(),
        auth: authExists ? readJsonFile(authPath, devspaceAuthConfigSchema) : {},
    };
}
export function writeDevspaceConfig(config, env = process.env) {
    const filePath = devspaceConfigPath(env);
    const parsed = devspaceConfigSchema.parse(config);
    atomicWrite(filePath, serializeConfig(parsed), 0o600);
    return filePath;
}
export function setDevspaceConfigValue(path, value, env = process.env) {
    return setDevspaceConfigValues([{ path, value }], env);
}
export function setDevspaceConfigValues(edits, env = process.env) {
    const files = loadDevspaceFiles(env);
    const source = files.configExists
        ? readFileSync(files.configPath, "utf8")
        : serializeConfig(files.config);
    const updated = edits.reduce((document, edit) => applyEdits(document, modify(document, edit.path, edit.value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    })), source);
    parseJsoncConfig(updated, files.configPath);
    atomicWrite(files.configPath, updated.endsWith("\n") ? updated : `${updated}\n`, 0o600);
    return files.configPath;
}
export function writeDevspaceAuth(auth, env = process.env) {
    const filePath = devspaceAuthPath(env);
    mkdirSync(devspaceConfigDir(env), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(devspaceAuthConfigSchema.parse(auth), null, 2)}\n`, { mode: 0o600 });
    return filePath;
}
export function generateOwnerToken() {
    return randomBytes(32).toString("base64url");
}
function readJsoncConfig(filePath) {
    try {
        return parseJsoncConfig(readFileSync(filePath, "utf8"), filePath);
    }
    catch (error) {
        if (error instanceof DevspaceConfigFileError)
            throw error;
        throw fileError("read", filePath, error);
    }
}
function parseJsoncConfig(source, filePath) {
    const errors = [];
    const value = parse(source, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
        const first = errors[0];
        throw new DevspaceConfigFileError(`Unable to read ${filePath}: ${printParseErrorCode(first.error)} at offset ${first.offset}`);
    }
    try {
        return devspaceConfigSchema.parse(value);
    }
    catch (error) {
        throw fileError("read", filePath, error);
    }
}
function serializeConfig(config) {
    return `${JSON.stringify(config, null, 2)}\n`;
}
function atomicWrite(filePath, source, mode) {
    mkdirSync(dirname(filePath), { recursive: true });
    const temporaryPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    try {
        writeFileSync(temporaryPath, source, { mode, flag: "wx" });
        renameSync(temporaryPath, filePath);
    }
    catch (error) {
        rmSync(temporaryPath, { force: true });
        throw error;
    }
}
function readJsonFile(filePath, schema) {
    try {
        return schema.parse(JSON.parse(readFileSync(filePath, "utf8")));
    }
    catch (error) {
        throw fileError("read", filePath, error);
    }
}
function fileError(action, filePath, error) {
    const reason = error instanceof Error ? error.message : String(error);
    return new DevspaceConfigFileError(`Unable to ${action} ${filePath}: ${reason}`);
}
class DevspaceConfigFileError extends Error {
}
