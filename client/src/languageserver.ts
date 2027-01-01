import { localizer } from './localization';
import * as path from 'path';
import { exportDocument } from './exportDocument';
import { copyV4Prompt } from './v4Prompt';
import * as os from 'os';
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as LSP from 'vscode-languageserver-protocol';
import {
    workspace as Workspace,
    ExtensionContext,
    commands as Commands,
    TextDocument,
    Uri,
    window,
    Disposable,
} from 'vscode';
import {
    LanguageClient,
    LanguageClientOptions,
    ServerOptions,
    DocumentSelector,
    LSPAny,
    ExecuteCommandRequest,
    TransportKind,
} from 'vscode-languageclient/node';

export let defaultClient: LuaClient | null = null;
let outputChannel: vscode.OutputChannel | undefined;

// LanguageClient cannot be stopped while it is starting. Commands, document
// opens and trust changes must all wait for the previous transition to finish.
let lifecycle = Promise.resolve();

function scheduleClient(action: () => Promise<void>): Promise<void> {
    const result = lifecycle.then(action);
    // Keep the queue usable after a failed start. The caller still sees the error.
    lifecycle = result.catch(() => {});
    return result;
}

export async function getCommand(context: ExtensionContext, config: vscode.WorkspaceConfiguration) {
    const executablePath = config.get("Lua.misc.executablePath");

    if (typeof executablePath !== "string")
        throw new Error("Lua.misc.executablePath must be a string!");

    if (executablePath && executablePath !== "") {
        return executablePath;
    }

    const platform = os.platform();
    const legacy = { win32: 'bin-Windows', linux: 'bin-Linux', darwin: 'bin-macOS' };
    if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') {
        throw new Error(`Unsupported operating system "${platform}"!`);
    }
    const suffix = platform === 'win32' ? '.exe' : '';
    for (const name of ['luals', 'lua-language-server']) {
        for (const dir of ['bin', legacy[platform]]) {
            const command = context.asAbsolutePath(path.join('server', dir, name + suffix));
            let file: fs.Stats;
            try {
                file = await fs.promises.stat(command);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            if (!file.isFile()) continue;
            if (platform !== 'win32') {
                const permissions = (file.mode & 0o755) | 0o500;
                if ((file.mode & 0o777) !== permissions) await fs.promises.chmod(command, permissions);
            }
            return command;
        }
    }
    throw new Error(`LuaLS executable not found in server/bin or server/${legacy[platform]}`);
}

function registerCustomCommands(context: ExtensionContext) {
    context.subscriptions.push(Commands.registerCommand('lua.copyV4Prompt', copyV4Prompt));
    context.subscriptions.push(Commands.registerCommand('lua.config', (changes) => {
        const propMap: Record<string, Record<string, unknown>> = {};

        for (const data of changes) {
            const config = Workspace.getConfiguration(undefined, Uri.parse(data.uri));

            if (data.action === 'add') {
                const value = config.get(data.key);
                if (!Array.isArray(value)) throw new Error(`${data.key} is not an Array!`);
                value.push(data.value);
                config.update(data.key, value, data.global);
                continue;
            }
            if (data.action === 'set') {
                config.update(data.key, data.value, data.global);
                continue;
            }
            if (data.action === 'prop') {
                if (!(data.key in propMap)) {
                    let prop = config.get(data.key);
                    if (typeof prop === 'object' && prop !== null) {
                        propMap[data.key] = prop as Record<string, unknown>;
                    }
                }
                propMap[data.key][data.prop] = data.value;
                config.update(data.key, propMap[data.key], data.global);
                continue;
            }
        }
    }));

    context.subscriptions.push(Commands.registerCommand('lua.exportDocument', async () => {
        const t = localizer(vscode.env.language);
        const folders = Workspace.workspaceFolders;
        if (!folders?.length) {
            void window.showErrorMessage(t('ui.OpenALuaWorkspaceFolderBeforeExportingDocume'));
            return;
        }
        const project = folders.length === 1 ? folders[0] : await window.showWorkspaceFolderPick({
            placeHolder: t('ui.SelectTheLuaProjectToExport'),
        });
        if (!project) return;
        const [output] = await window.showOpenDialog({
            defaultUri: project.uri,
            openLabel: t('ui.ExportHere'),
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
        }) ?? [];
        if (!output) return;
        try {
            const command = await getCommand(context, Workspace.getConfiguration(undefined, project));
            await exportDocument(command, project.uri.fsPath, output.fsPath);
            void window.showInformationMessage(t('ui.ExportedDocJsonAndDocMdTo', output.fsPath));
        } catch (error) {
            void window.showErrorMessage(t('ui.LuaDocumentationExportFailed', error instanceof Error ? error.message : String(error)));
        }
    }));

    context.subscriptions.push(Commands.registerCommand('lua.reloadFFIMeta', async () => {
        defaultClient?.client?.sendRequest(ExecuteCommandRequest.type, {
            command: 'lua.reloadFFIMeta',
        })
    }))

    context.subscriptions.push(Commands.registerCommand('lua.startServer', () =>
        scheduleClient(() => restartClient(context))
    ));

    context.subscriptions.push(Commands.registerCommand('lua.stopServer', deactivate));

    context.subscriptions.push(Commands.registerCommand('lua.showReferences', (uri: string, position: Record<string, number>, locations: any[]) => {
        vscode.commands.executeCommand(
            'editor.action.showReferences',
            vscode.Uri.parse(uri),
            new vscode.Position(position.line, position.character),
            locations.map((value) => {
                return new vscode.Location(
                    vscode.Uri.parse(value.uri as any as string),
                    new vscode.Range(
                        value.range.start.line,
                        value.range.start.character,
                        value.range.end.line,
                        value.range.end.character,
                    ),
                );
            })
        );
    }));
}

async function startClient(context: ExtensionContext) {
    const client = new LuaClient(context, [{ language: 'lua' }]);
    defaultClient = client;
    try {
        await client.start();
    } catch (error) {
        await stopClient();
        throw error;
    }
}

async function stopClient() {
    const client = defaultClient;
    defaultClient = null;
    await client?.stop();
}

async function restartClient(context: ExtensionContext) {
    await stopClient();
    await startClient(context);
}

/** Ensure document and add-on requests share the same running client. */
export function createClient(context: ExtensionContext) {
    return scheduleClient(async () => {
        if (!defaultClient) {
            await startClient(context);
        }
    });
}

class LuaClient extends Disposable {
    public client: LanguageClient | undefined;
    private disposables = new Array<Disposable>();
    constructor(
        private context: ExtensionContext,
        private documentSelector: DocumentSelector
    ) {
        super(() => {
            for (const disposable of this.disposables) {
                disposable.dispose();
            }
        });
    }

    async start() {
        // 复用或创建输出通道
        if (!outputChannel) {
            outputChannel = vscode.window.createOutputChannel("Lua", { log: true });
        }

        // Options to control the language client
        const clientOptions: LanguageClientOptions = {
            // Register the server for plain text documents
            documentSelector: this.documentSelector,
            progressOnInitialization: true,
            markdown: {
                isTrusted: { enabledCommands: ['extension.lua.doc'] },
                supportHtml: true,
            },
            outputChannel: outputChannel,
            initializationOptions: () => ({
                changeConfiguration: true,
                statusBar: true,
                viewDocument: true,
                workspaceTrusted: Workspace.isTrusted,
                useSemanticByRange: true,
                codeLensViewReferences: true,
                fixIndents: true,
                languageConfiguration: true,
                storagePath: this.context.globalStorageUri.fsPath,
            }),
            middleware: {
                provideHover: async () => undefined,
            }
        };

        const config = Workspace.getConfiguration(
            undefined,
            vscode.workspace.workspaceFolders?.[0]
        );
        const commandParam = config.get("Lua.misc.parameters");
        const command = await getCommand(this.context, config);

        if (!Array.isArray(commandParam))
            throw new Error("Lua.misc.parameters must be an Array!");

        const port = this.getPort(commandParam);

        const serverOptions: ServerOptions = {
            command: command,
            transport: port
                ? {
                      kind: TransportKind.socket,
                      port: port,
                  }
                : undefined,
            args: commandParam,
            options: {
                cwd: path.dirname(path.dirname(command)),
            },
        };

        const client = new LanguageClient(
            "Lua",
            "Lua",
            serverOptions,
            clientOptions
        );
        this.client = client;
        if (!Workspace.isTrusted) {
            this.disposables.push(Workspace.onDidGrantWorkspaceTrust(() =>
                scheduleClient(async () => {
                    if (defaultClient === this && client.isRunning()) {
                        await restartClient(this.context);
                    }
                }).catch(error => console.error('LuaLS trust restart failed', error))
            ));
        }
        await client.start();
        const reportActive = (editor: vscode.TextEditor | undefined) => {
            if (!client.isRunning()) return;
            const document = editor?.document;
            const textDocument = document?.languageId === 'lua' ? { uri: document.uri.toString() } : undefined;
            void client.sendNotification('$/activeDocument', { textDocument });
        };
        this.disposables.push(window.onDidChangeActiveTextEditor(reportActive));
        reportActive(window.activeTextEditor);
        this.onCommand();
        this.statusBar();
        this.languageConfiguration();
        this.provideHover();
    }

    // Generated by Copilot
    private getPort(commandParam: string[]): number | undefined {
        // "--socket=xxxx" or "--socket xxxx"
        const portIndex = commandParam.findIndex((value) => {
            return value.startsWith("--socket");
        });
        if (portIndex === -1) {
            return undefined;
        }
        const port =
            commandParam[portIndex].split("=")[1] ||
            commandParam[portIndex].split(" ")[1] ||
            commandParam[portIndex + 1];
        if (!port) {
            return undefined;
        }
        return Number(port);
    }

    async stop() {
        this.dispose();
        // dispose() already stops the language client and waits for shutdown.
        if (this.client?.isRunning()) {
            await this.client.dispose();
        }
    }

    private statusBar() {
        const client = this.client!;
        const bar = window.createStatusBarItem(vscode.StatusBarAlignment.Right);
        bar.text = "Lua";
        bar.command = "Lua.statusBar";
        this.disposables.push(
            Commands.registerCommand(bar.command, () => {
                client.sendNotification("$/status/click");
            })
        );
        this.disposables.push(
            client.onNotification("$/status/show", () => {
                bar.show();
            })
        );
        this.disposables.push(
            client.onNotification("$/status/hide", () => {
                bar.hide();
            })
        );
        this.disposables.push(
            client.onNotification("$/status/report", (params) => {
                bar.text = params.text;
                bar.tooltip = params.tooltip;
            })
        );
        client.sendNotification("$/status/refresh");
        this.disposables.push(bar);
    }

    private onCommand() {
        if (!this.client) {
            return;
        }
        this.disposables.push(
            this.client.onNotification("$/command", (params) => {
                Commands.executeCommand(params.command, params.data);
            })
        );
    }

    private languageConfiguration() {
        if (!this.client) {
            return;
        }

        function convertStringsToRegex(config: any): any {
            if (typeof config !== 'object' || config === null) {
                return config;
            }

            for (const key in config) {
                if (config.hasOwnProperty(key)) {
                    const value = config[key];

                    if (typeof value === 'object' && value !== null) {
                        convertStringsToRegex(value);
                    }

                    if (key === 'beforeText' || key === 'afterText') {
                        if (typeof value === 'string') {
                            config[key] = new RegExp(value);
                        }
                    }
                }
            }

            return config;
        }

        let configuration: Disposable | undefined;
        this.disposables.push(
            this.client.onNotification('$/languageConfiguration', (params) => {
                configuration?.dispose();
                configuration = vscode.languages.setLanguageConfiguration(params.id, convertStringsToRegex(params.configuration));
                this.disposables.push(configuration);
            })
        )
    }

    private provideHover() {
        const client = this.client;
        const levelMap = new WeakMap<vscode.VerboseHover, number>();
        let provider = vscode.languages.registerHoverProvider('lua', {
            provideHover: async (document, position, token, context?: vscode.HoverContext) => {
                if (!client) {
                    return null;
                }
                let level = 1;
                if (context?.previousHover) {
                    level = levelMap.get(context.previousHover) ?? 0;
                    if (context.verbosityDelta !== undefined) {
                        level += context.verbosityDelta;
                    }
                }
                let params = {
                    level: level,
                    ...client.code2ProtocolConverter.asTextDocumentPositionParams(document, position),
                }
                return client?.sendRequest(
                    LSP.HoverRequest.type,
                    params,
                    token,
                ).then((result) => {
                    if (token.isCancellationRequested) {
                        return null;
                    }
                    if (result === null) {
                        return null;
                    }
                    let verboseResult = result as LSP.Hover & { maxLevel?: number };
                    let maxLevel = verboseResult.maxLevel ?? 0;
                    let hover = client.protocol2CodeConverter.asHover(result);
                    let verboseHover = new vscode.VerboseHover(
                        hover.contents,
                        hover.range,
                        level < maxLevel,
                        level > 0,
                    );
                    if (level > maxLevel) {
                        level = maxLevel;
                    }
                    levelMap.set(verboseHover, level);
                    return verboseHover;
                }, (error) => {
                    return client.handleFailedRequest(LSP.HoverRequest.type, token, error, null);
                });
            }
        })
        this.disposables.push(provider)
    }
}

export function activate(context: ExtensionContext) {
    registerCustomCommands(context);
    function didOpenTextDocument(document: TextDocument) {
        // We are only interested in language mode text
        if (document.languageId !== 'lua') {
            return;
        }

        // Untitled files go to a default client.
        if (!defaultClient) {
            createClient(context).catch(error => console.error('LuaLS startup failed', error));
        }
    }

    context.subscriptions.push(Workspace.onDidOpenTextDocument(didOpenTextDocument));
    const opened = Workspace.textDocuments.find(document => document.languageId === 'lua');
    if (opened) {
        didOpenTextDocument(opened);
    }
}

export function deactivate() {
    return scheduleClient(async () => {
        try {
            await stopClient();
        } finally {
            outputChannel?.dispose();
            outputChannel = undefined;
        }
    });
}
vscode.SyntaxTokenType.String
export async function reportAPIDoc(params: unknown) {
    if (!defaultClient) {
        return;
    }
    defaultClient.client?.sendNotification('$/api/report', params);
}

export type ConfigChange = {
    action:  "set",
    key:     string,
    value:   LSPAny,
    uri:     vscode.Uri,
    global?: boolean,
} | {
    action:  "add",
    key:     string,
    value:   LSPAny,
    uri:     vscode.Uri,
    global?: boolean,
} | {
    action:  "prop",
    key:     string,
    prop:    string;
    value:   LSPAny,
    uri:     vscode.Uri,
    global?: boolean,
}

export async function setConfig(changes: ConfigChange[]): Promise<boolean> {
    if (!defaultClient) {
        return false;
    }
    const params = [];
    for (const change of changes) {
        params.push({
            action: change.action,
            prop:   (change.action === "prop") ? change.prop : undefined as never,
            key:    change.key,
            value:  change.value,
            uri:    change.uri.toString(),
            global: change.global,
        });
    }
    await defaultClient.client?.sendRequest(ExecuteCommandRequest.type, {
        command: 'lua.setConfig',
        arguments: params,
    });
    return true;
}

export async function getConfig(key: string, uri: vscode.Uri): Promise<LSPAny> {
    if (!defaultClient) {
        return undefined;
    }
    return await defaultClient.client?.sendRequest(ExecuteCommandRequest.type, {
        command: 'lua.getConfig',
        arguments: [{
            uri: uri.toString(),
            key: key,
        }]
    });
}
