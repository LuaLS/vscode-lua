import { env, window, workspace } from 'vscode';

const guide = 'https://github.com/LuaLS/lua-language-server/blob/4.0.0/doc/v4/';

/** Preview a setup or migration request for the selected folder before copying it. */
export async function copyV4Prompt(): Promise<void> {
    const zh = env.language.toLowerCase().startsWith('zh');
    const folders = workspace.workspaceFolders;
    if (!folders?.length) {
        void window.showInformationMessage(zh ? '请先打开要配置的工作区。' : 'Open a workspace folder first.');
        return;
    }
    const action = await window.showQuickPick([
        { label: zh ? '配置 LuaLS V4' : 'Set up LuaLS V4', migrate: false },
        { label: zh ? '从 LuaLS V3 迁到 V4' : 'Move from LuaLS V3 to V4', migrate: true },
    ], { placeHolder: zh ? '选择一条咒语' : 'Choose a prompt' });
    if (!action) return;
    const folder = folders.length === 1 ? folders[0] : await window.showWorkspaceFolderPick({
        placeHolder: zh ? '选择工作区' : 'Select the workspace folder',
    });
    if (!folder) return;
    const path = folder.uri.fsPath;
    const request = zh
        ? (action.migrate
            ? '请帮我把当前项目从 LuaLS V3 迁到 V4，先备份配置，改完对比一下诊断。'
            : '请帮我配置当前项目的 LuaLS V4，配好后试一下补全和跳转。')
        : (action.migrate
            ? 'Please move this project from LuaLS V3 to V4. Back up my settings first and compare the diagnostics.'
            : 'Please set up LuaLS V4 and test completion and Go to Definition.');
    const detail = zh
        ? request + '\n请参考 ' + guide + 'README.md\n工作区为 ' + path + '\n有问题请问我。'
        : request + '\nFollow ' + guide + 'README.en.md\nWorkspace: ' + path + '\nAsk me if needed.';
    const copy = zh ? '复制' : 'Copy';
    const choice = await window.showInformationMessage(action.label, { modal: true, detail }, copy);
    if (choice === copy) {
        await env.clipboard.writeText(detail);
    }
}
