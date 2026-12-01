import { homedir } from "node:os";
import { join } from "node:path";
export function expandHomePath(inputPath) {
    const trimmed = inputPath.trim();
    if (trimmed === "~")
        return homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return join(homedir(), trimmed.slice(2));
    }
    return trimmed;
}
