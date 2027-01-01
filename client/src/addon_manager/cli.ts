import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { localizer } from "../localization";
import type { AddonSnapshot, PanelRequest } from "../../webvue/src/manager/protocol";

const execute = promisify(execFile);

async function run(command: string, args: string[], language: string) {
    try {
        return await execute(command, ["addon", ...args, "--locale=" + language], {
            cwd: path.dirname(path.dirname(command)),
            windowsHide: true,
            maxBuffer: 32 * 1024 * 1024,
            timeout: args[0] === "list" ? 30000 : undefined,
        });
    } catch (error) {
        const reason = (error as { stderr?: string }).stderr?.trim();
        if (reason) throw new Error(reason);
        throw error;
    }
}

export async function snapshot(command: string, dir: string, workspace: string, language = "en"): Promise<AddonSnapshot> {
    const result = await run(command, ["list", "--json", "--project", dir, "--workspace", workspace], language);
    const data: AddonSnapshot = JSON.parse(result.stdout);
    if (data?.format !== 1 || !Array.isArray(data.projects) ||
        !data.projects.every(p => typeof p === "string" && path.isAbsolute(p)) ||
        !Array.isArray(data.packages) || !Array.isArray(data.warnings) ||
        (data.project !== undefined && (typeof data.project !== "string" ||
            path.relative(dir, data.project) !== "" || typeof data.path !== "string" ||
            path.relative(dir, path.dirname(data.path)) !== "" ||
            ![".luarc.json", ".luarc.jsonc"].includes(path.basename(data.path))))) {
        throw new Error(localizer(language)("ui.InvalidResponseFromLualsAddonListJson"));
    }
    return data;
}

export function commandArgs(request: PanelRequest, data: AddonSnapshot, workspace: string, destination?: string): string[] | undefined {
    if (!("project" in request) || request.action === "select" || !data.project ||
        request.project !== data.project) return;
    const { action, name, key, value, reset, offline } = request;
    if (action === "chooseDirectory") return;
    if (request.projectCopy && (action !== "install" || !name || !destination)) return;
    if (action === "refresh") return ["refresh"];
    const args: string[] = [action];
    if (action !== "install" || name !== undefined) {
        if (typeof name !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name)) return;
        const item = data.packages.find(pkg => pkg.name === name);
        if (!item) return;
        args.push(name);
        switch (action) {
            case "install":
                if (request.projectCopy) {
                    if (item.path !== undefined || item.explicit || !destination) return;
                    args.push("--path", destination);
                }
                if (request.options !== undefined) {
                    if (!request.options || typeof request.options !== "object" || Array.isArray(request.options)) return;
                    for (const [id, value] of Object.entries(request.options)) {
                        if (!item.features.some(feature => feature.key === id) ||
                            typeof value !== "string" || value.includes("\0")) return;
                        args.push("--option=" + id + "=" + value);
                    }
                }
                break;
            case "uninstall":
                if (!item.explicit) return;
                break;
            case "update":
                if (item.path !== undefined || !item.installed) return;
                break;
            case "option":
                if (!item.installed || (!item.explicit && !item.parents.length) ||
                    typeof key !== "string" || !item.features.some(f => f.key === key)) return;
                args.push(key);
                if (reset === true && value === undefined) args.push("--reset");
                else if (!reset && typeof value === "string" && !value.includes("\0")) args.push("--value=" + value);
                else return;
                break;
            default:
                return;
        }
    }
    if (offline === true && (action === "install" || action === "update")) args.push("--offline");
    return [...args, "--project", data.project, "--workspace", workspace];
}

export async function apply(command: string, args: string[], language = "en"): Promise<string> {
    const { stderr } = await run(command, args, language);
    return stderr.trim();
}
