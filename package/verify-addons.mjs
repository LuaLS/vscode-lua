import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { selectAddons } from './addons.mjs'

if (process.argv.length !== 4) {
    throw new Error('Usage: node package/verify-addons.mjs <lightExtractedVsixDir> <fullExtractedVsixDir>')
}
const light = resolve(process.argv[2])
const full = resolve(process.argv[3])

function compare(path) {
    const a = join(light, path)
    const b = join(full, path)
    const first = lstatSync(a)
    const second = lstatSync(b)
    if (first.isFile() && second.isFile()) {
        assert(readFileSync(a).equals(readFileSync(b)), 'Different file contents: ' + path)
        return
    }
    assert(first.isDirectory() && second.isDirectory(), 'Unexpected file type: ' + path)
    const names = readdirSync(a).sort()
    const expected = [...names]
    if (path === join('extension', 'server')) {
        assert(!names.includes('addons'), 'Light VSIX contains server/addons')
        expected.push('addons')
    }
    assert.deepEqual(readdirSync(b).sort(), expected.sort(), 'Different directory contents: ' + path)
    for (const name of names) compare(join(path, name))
}

function verifyArchives() {
    const server = join(full, 'extension', 'server')
    const index = JSON.parse(readFileSync(join(server, 'script/addon/index.json'), 'utf8'))
    const selected = selectAddons(index, readFileSync(join(server, 'VERSION'), 'utf8').trim())
    assert(selected.has('bee'), 'Expected a compatible bee addon')
    const dir = join(server, 'addons')
    assert(lstatSync(dir).isDirectory(), 'Expected server/addons directory')
    assert.deepEqual(readdirSync(dir).sort(), [...selected.keys()].map(name => name + '.zip').sort())
    for (const [name, item] of selected) {
        const file = join(dir, name + '.zip')
        const stat = lstatSync(file)
        assert(stat.isFile(), 'Expected regular file: ' + file)
        assert.equal(stat.size, item.size, 'Incorrect size: ' + file)
        const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
        assert.equal(hash, item.sha256.toLowerCase(), 'Incorrect SHA-256: ' + file)
    }
    return selected
}

function installOffline(root, names) {
    const project = mkdtempSync(join(tmpdir(), 'luals-offline-'))
    try {
        const server = join(project, 'server')
        cpSync(join(root, 'extension', 'server'), server, { recursive: true })
        const windows = process.platform === 'win32'
        const host = join(server, 'bin', windows ? 'luals.exe' : 'luals')
        if (!windows) chmodSync(host, 0o755)
        writeFileSync(join(project, '.luarc.json'), JSON.stringify({ 'workspace.addons': names }))
        const result = spawnSync(host, ['addon', 'install', '--offline', '--project', project], {
            cwd: project,
            env: { ...process.env, LUALS_ADDON_DIR: join(project, 'cache') },
            encoding: 'utf8',
            timeout: 60000,
        })
        if (result.error) throw result.error
        return result
    } finally {
        rmSync(project, { recursive: true, force: true, maxRetries: 3 })
    }
}

compare('extension.vsixmanifest')
compare('extension')
const selected = verifyArchives()
const missing = installOffline(light, ['bee'])
assert.equal(missing.status, 1, 'Expected light VSIX offline failure: ' + missing.stderr)
assert.match(missing.stderr, /bee: Not available offline\. Retry with the full LuaLS release/)
const installed = installOffline(full, [...selected.keys()])
assert.equal(installed.status, 0, 'Full VSIX offline installation failed: ' + installed.stderr)
const lines = installed.stdout.split(/\r?\n/)
for (const [name, item] of selected) {
    assert(lines.some(line => line.startsWith(name + ' [explicit') && line.endsWith('] shared r' + item.revision)),
        'Missing installed revision for ' + name + ': ' + installed.stdout)
}
console.log('Verified matching VSIX contents, light offline guidance and ' + selected.size + ' offline addons')
