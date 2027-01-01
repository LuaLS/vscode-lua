import { localizer } from './localization';
import { env, window, workspace } from 'vscode';

const guide = 'https://github.com/LuaLS/lua-language-server/blob/main/doc/';

/** Preview a setup or migration request for the selected folder before copying it. */
export async function copyV4Prompt(): Promise<void> {
    const t = localizer(env.language);
    const zh = env.language.toLowerCase().startsWith('zh');
    const folders = workspace.workspaceFolders;
    if (!folders?.length) {
        void window.showInformationMessage(t('ui.OpenAWorkspaceFolderFirstLabel'));
        return;
    }
    const action = await window.showQuickPick([
        { label: t('ui.SetUpLualsV4'), migrate: false },
        { label: t('ui.MoveFromLualsV3ToV4'), migrate: true },
    ], { placeHolder: t('ui.ChooseAPrompt') });
    if (!action) return;
    const folder = folders.length === 1 ? folders[0] : await window.showWorkspaceFolderPick({
        placeHolder: t('ui.SelectTheWorkspaceFolder'),
    });
    if (!folder) return;
    const path = folder.uri.fsPath;
    const detail = [
        t(action.migrate ? 'ui.PleaseMoveThisProjectFromLualsV3ToV4BackUpMy' : 'ui.PleaseSetUpLualsV4AndTestCompletionAndGoToDe'),
        t('ui.Follow', guide + (zh ? 'README.md' : 'README.en.md')),
        t('ui.Workspace', path),
        t('ui.AskMeIfNeeded'),
    ].join('\n');
    const copy = t('ui.Copy');
    const choice = await window.showInformationMessage(action.label, { modal: true, detail }, copy);
    if (choice === copy) {
        await env.clipboard.writeText(detail);
    }
}
