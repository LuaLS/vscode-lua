import { randomBytes } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { defaultClient, getCommand } from "../languageserver";
import type { AddonSnapshot, PanelRequest, PanelState } from "../../webvue/src/manager/protocol";
import { apply, commandArgs, snapshot } from "./cli";
import { localizer, uiMessages } from "../localization";

const localize = localizer(vscode.env.language);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface Project {
    dir: string;
    label: string;
    folder: vscode.WorkspaceFolder;
    command: string;
}

function confirmation(action: string, name?: string) {
    switch (action) {
        case "refresh": return localize("ui.CatalogRefreshed");
        case "install": return name
            ? localize("ui.EnabledInThisProjectLabel", name)
            : localize("ui.MissingPackagesInstalled");
        case "uninstall": return localize("ui.RemovedFromTheProjectListFilesAndOptionsKept");
        case "option": return localize("ui.ProjectOptionSaved");
        case "update": return localize("ui.CheckedForUpdatesTo", name);
    }
}

function contains(dir: string, file: string) {
    const relative = path.relative(dir, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function page(webview: vscode.Webview, assets: vscode.Uri) {
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
    const nonce = randomBytes(18).toString("base64");
    return `<!doctype html>
<html>
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'">
    <link rel="stylesheet" href="${uri("index.css")}">
</head>
<body>
    <div id="app"></div>
    <script type="module" nonce="${nonce}" src="${uri("index.js")}"></script>
</body>
</html>`;
}

class Manager {
    readonly panel: vscode.WebviewPanel;
    private projects: Project[] = [];
    private state: PanelState = { lang: vscode.env.language, projects: [], busy: false };
    private disposed = false;
    private rediscover = false;

    constructor(private context: vscode.ExtensionContext, private resource?: vscode.Uri) {
        const assets = vscode.Uri.joinPath(context.extensionUri, "client", "webvue", "build", "assets");
        const panel = this.panel = vscode.window.createWebviewPanel(
            "lua-addon_manager", localize("ui.LualsDeclarationPackages"), vscode.ViewColumn.Active,
            { enableScripts: true, enableForms: false, localResourceRoots: [assets] }
        );
        const subscriptions = [
            panel.webview.onDidReceiveMessage(request => this.receive(request)),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.reload()),
            vscode.workspace.onDidSaveTextDocument(doc => {
                if (/^\.luarc\.jsonc?$/.test(path.basename(doc.uri.fsPath)) &&
                    this.projects.some(p => contains(p.folder.uri.fsPath, doc.uri.fsPath))) this.reload();
            }),
        ];
        panel.onDidDispose(() => {
            this.disposed = true;
            subscriptions.forEach(item => item.dispose());
        });
        panel.webview.html = page(panel.webview, assets);
    }

    reload(resource?: vscode.Uri) {
        if (resource) this.resource = resource;
        if (this.state.busy) this.rediscover = true;
        else void this.receive({ action: "reload" });
    }

    private async discover() {
        const previous = this.state.project;
        const resource = this.resource?.fsPath;
        this.resource = undefined;
        this.projects = [];
        this.state.project = undefined;
        this.state.data = undefined;
        const results = new Map<string, AddonSnapshot>();
        const issues: string[] = [];
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            try {
                if (!["file", "vscode-remote"].includes(folder.uri.scheme)) {
                    issues.push(localize("ui.AFilesystemFolderIsRequired"));
                    continue;
                }
                const command = await getCommand(this.context, vscode.workspace.getConfiguration(undefined, folder));
                const data = await snapshot(command, folder.uri.fsPath, folder.uri.fsPath, this.state.lang);
                if (data.project) results.set(data.project, data);
                for (const dir of data.projects) {
                    if (!contains(folder.uri.fsPath, dir)) continue;
                    if (this.projects.some(p => path.relative(p.dir, dir) === "")) continue;
                    const rel = path.relative(folder.uri.fsPath, dir);
                    const label = rel ? folder.name + " / " + rel.split(path.sep).join(" / ") : folder.name;
                    this.projects.push({ dir, label, folder, command });
                }
            } catch (error) {
                issues.push(folder.name + " — " + message(error));
            }
        }
        this.state.projects = this.projects.map(({ dir, label }) => ({ dir, label }));
        if (issues.length) this.state.error = issues.join("\n");
        else if (!this.projects.length) this.state.error = localize("ui.OpenAWorkspaceFolderFirst");
        const match = resource && this.projects.filter(p => contains(p.dir, resource))
            .sort((a, b) => b.dir.length - a.dir.length)[0];
        const project = match || this.projects.find(p => p.dir === previous) ||
            (this.projects.length === 1 ? this.projects[0] : undefined);
        if (project) await this.select(project, results.get(project.dir));
    }

    private async select(project: Project, data?: AddonSnapshot) {
        this.state.destination = undefined;
        this.state.project = project.dir;
        this.state.data = undefined;
        const current = data ?? await snapshot(project.command, project.dir, project.folder.uri.fsPath, this.state.lang);
        if (current.project !== project.dir) {
            throw new Error(localize("ui.ProjectsHaveChangedReloadTheList"));
        }
        this.state.data = current;
    }

    private async handle(request: PanelRequest) {
        if (request.action === "ready" || request.action === "reload") return this.discover();
        if (!("project" in request)) return;
        const project = this.projects.find(p => p.dir === request.project);
        if (!project) return;
        if (request.action === "select") return this.select(project);
        const data = this.state.data;
        if (!data?.path || project.dir !== data.project) return;
        if (request.action === "openConfig" && data.hasConfig) {
            const relative = path.relative(project.folder.uri.fsPath, data.path);
            const config = vscode.Uri.joinPath(project.folder.uri, ...relative.split(path.sep));
            await vscode.window.showTextDocument(config);
            return;
        }
        if (request.action === "chooseDirectory") {
            const item = data.packages.find(pkg => pkg.name === request.name);
            if (!item || item.path !== undefined || item.explicit ||
                (!item.installed && item.available === undefined)) return;
            const root = project.folder.uri;
            const relative = path.relative(root.fsPath, project.dir);
            const [directory] = await vscode.window.showOpenDialog({
                defaultUri: vscode.Uri.joinPath(root, ...relative.split(path.sep)),
                title: localize("ui.ChooseAParentFolderFor", item.name),
                openLabel: localize("ui.SelectParentFolder"),
                canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            }) ?? [];
            if (!directory || this.disposed) return;
            if (directory.scheme !== root.scheme || directory.authority !== root.authority ||
                !contains(project.dir, directory.fsPath)) {
                throw new Error(localize("ui.ChooseTheProjectRootOrAFolderInsideIt"));
            }
            const target = path.join(directory.fsPath, item.name);
            this.state.destination = {
                name: item.name,
                path: "./" + path.relative(project.dir, target).split(path.sep).join("/"),
            };
            return;
        }
        const chosen = this.state.destination;
        const destination = chosen && chosen.name === request.name ? path.resolve(project.dir, chosen.path) : undefined;
        const args = commandArgs(request, data, project.folder.uri.fsPath, destination);
        if (!args) return;
        if ((request.action === "option" || request.action === "uninstall" ||
            (request.action === "install" && request.name)) && vscode.workspace.textDocuments.some(doc =>
            doc.isDirty && path.relative(doc.uri.fsPath, data.path!) === "")) {
            throw new Error(localize("ui.SaveTheProjectConfigurationFirst"));
        }
        try {
            const warning = await apply(project.command, args, this.state.lang);
            this.state.notice = warning || confirmation(request.action, request.name);
        } catch (error) {
            this.state.error = message(error);
        }
        await this.select(project);
        if (request.action === "install" || request.action === "update") {
            const client = defaultClient?.client;
            if (client?.isRunning()) {
                const revisions = Object.fromEntries((this.state.data?.packages ?? [])
                    .filter(item => item.revision !== undefined && item.path === undefined)
                    .map(item => [item.name, item.revision]));
                await client.sendNotification("$/addons/changed", { revisions });
            }
        }
    }

    private send() {
        if (!this.disposed) void this.panel.webview.postMessage({ ...this.state, messages: uiMessages(this.state.lang) });
    }

    private async receive(request: PanelRequest) {
        if (this.disposed || !request || typeof request !== "object") return;
        if (this.state.busy) {
            if (request.action === "ready") this.send();
            return;
        }
        this.state.busy = true;
        this.state.error = undefined;
        this.state.notice = undefined;
        this.send();
        try {
            await this.handle(request);
        } catch (error) {
            this.state.error = [this.state.error, message(error)].filter(Boolean).join("\n");
        } finally {
            this.state.busy = false;
            this.send();
            if (this.rediscover && !this.disposed) {
                this.rediscover = false;
                this.reload();
            }
        }
    }
}

export function activate(context: vscode.ExtensionContext) {
    let manager: Manager | undefined;
    context.subscriptions.push(vscode.commands.registerCommand("lua.addon_manager.open", (uri?: vscode.Uri) => {
        if (!vscode.workspace.getConfiguration("Lua.addonManager").get("enable")) return;
        const resource = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
        if (manager) {
            manager.panel.reveal();
            manager.reload(resource);
        } else {
            manager = new Manager(context, resource);
            manager.panel.onDidDispose(() => { manager = undefined; });
        }
    }), new vscode.Disposable(() => manager?.panel.dispose()));
}
