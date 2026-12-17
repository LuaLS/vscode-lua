import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';

/** Export the saved project with the same LuaLS executable as the language client. */
export async function exportDocument(command: string, project: string, output: string): Promise<void> {
    await promisify(execFile)(command, ['--doc=' + project, '--doc-out-path=' + output, '--quiet'], {
        cwd: path.dirname(path.dirname(command)),
        windowsHide: true,
    });
}
