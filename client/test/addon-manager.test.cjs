const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { setTimeout: delay } = require('node:timers/promises')
const { JSDOM } = createRequire(require.resolve('../webvue/package.json'))('jsdom')
const { commandArgs } = require('../out/src/addon_manager/cli')
const root = path.resolve(__dirname, '../..')
const exe = path.join(root, 'server/bin', process.platform === 'win32' ? 'luals.exe' : 'luals')

test('only the selected project, known packages and declared options become CLI arguments', () => {
    const data = { project: 'client', packages: [
        { name: 'sdk', installed: true, explicit: true, path: 'private', features: [{ key: 'title' }] },
    ] }
    const args = request => commandArgs({ project: 'client', name: 'sdk', ...request }, data, 'game')
    assert.equal(args({ action: 'install', project: 'other' }), undefined)
    assert.equal(args({ action: 'install', name: '--from' }), undefined)
    assert.equal(args({ action: 'update' }), undefined)
    assert.equal(args({ action: 'option', key: 'other', value: 'text' }), undefined)
    assert.equal(args({ action: 'unknown' }), undefined)
    assert.deepEqual(args({ action: 'option', key: 'title', value: '--reset' }),
        ['option', 'sdk', 'title', '--value=--reset', '--project', 'client', '--workspace', 'game'])
})

test('built webview manages a split project through the bundled CLI without Git or network', async t => {
    const base = path.join(root, 'server/tmp')
    fs.mkdirSync(base, { recursive: true })
    const tmp = fs.mkdtempSync(path.join(base, 'addon panel-'))
    const cache = process.env.LUALS_ADDON_DIR
    process.env.LUALS_ADDON_DIR = path.join(tmp, 'cache')
    t.after(() => {
        if (cache === undefined) delete process.env.LUALS_ADDON_DIR
        else process.env.LUALS_ADDON_DIR = cache
        assert.equal(path.dirname(tmp), base)
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
    })
    const save = (rel, obj) => {
        const file = path.join(tmp, rel)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(obj))
    }
    save('.luarc.json', {
        'workspace.folders': ['client', 'server'],
        'workspace.addonOptions': { TeamSDK: { path: './sdk' }, Support: { path: './sub' } },
    })
    save('sdk/config.json', { dependencies: ['Support'], features: { globals: { type: 'boolean', default: true } } })
    save('sub/config.json', {})
    for (const name of ['sdk/library', 'sub/library', 'client', 'server']) fs.mkdirSync(path.join(tmp, name))
    const config = path.join(tmp, 'client', '.luarc.json')
    const configData = () => JSON.parse(fs.readFileSync(config, 'utf8'))
    class Uri {
        constructor(fsPath) { this.fsPath = fsPath; this.scheme = 'file' }
        static joinPath(base, ...parts) { return new Uri(path.join(base.fsPath, ...parts)) }
        toString() { return this.fsPath }
    }
    let open, receive, state, view, parentFolder
    const responses = []
    const webview = {
        cspSource: 'https://assets.invalid',
        asWebviewUri: uri => uri,
        onDidReceiveMessage(fn) { receive = fn; return new vscode.Disposable() },
        postMessage(data) {
            state = structuredClone(data)
            if (!state.busy) responses.push(state)
            view.dispatchEvent(new view.MessageEvent('message', { data: state }))
        },
    }
    const workspace = {
        textDocuments: [],
        getConfiguration: () => ({ get: () => true }),
        workspaceFolders: [{ name: 'Game', uri: new Uri(tmp) }],
        onDidChangeWorkspaceFolders: () => new vscode.Disposable(),
        onDidSaveTextDocument: () => new vscode.Disposable(),
    }
    const vscode = {
        Uri, workspace, env: { language: 'zh-cn' }, ViewColumn: { Active: 1 },
        Disposable: class { constructor(dispose) { this.dispose = dispose } },
        window: {
            createWebviewPanel: () => ({ webview, onDidDispose() {} }),
            async showOpenDialog(options) {
                assert.equal(options.defaultUri.fsPath, path.join(tmp, 'client'))
                assert.equal(options.canSelectFolders, true)
                assert.equal(options.canSelectFiles, false)
                assert.match(options.title, /父目录/)
                return parentFolder ? [new Uri(parentFolder)] : undefined
            },
        },
        commands: { registerCommand(name, fn) { assert.equal(name, 'lua.addon_manager.open'); open = fn } },
    }
    const file = require.resolve('../out/src/addon_manager/registration.js')
    const imports = { vscode, '../languageserver': { getCommand: async () => exe } }
    const api = {}
    new Function('require', 'exports', fs.readFileSync(file, 'utf8'))(id => imports[id] ?? createRequire(file)(id), api)
    api.activate({ extensionUri: new Uri(root), subscriptions: [] })
    open(new Uri(path.join(tmp, 'client', 'script.lua')))
    assert.match(webview.html, /Content-Security-Policy/)
    const bundle = webview.html.match(/src="([^"]+index.js)"/)[1]
    assert.ok(fs.existsSync(webview.html.match(/href="([^"]+index.css)"/)[1]))
    view = new JSDOM(webview.html, { runScripts: 'outside-only', url: 'https://panel.invalid/' }).window
    t.after(() => view.close())
    view.acquireVsCodeApi = () => ({ postMessage: receive })
    const get = selector => view.document.querySelector(selector)
    const input = (selector, value, type = 'change') => {
        const node = get(selector)
        node.value = value
        node.dispatchEvent(new view.Event(type, { bubbles: true }))
    }
    async function act(callback, error = false) {
        const count = responses.length
        callback()
        for (let i = 0; i < 500 && count === responses.length; i++) await delay(20)
        assert.ok(responses.length > count, 'no response from extension')
        assert.equal(Boolean(state.error), error, state.error)
    }
    await act(() => view.eval(fs.readFileSync(bundle, 'utf8')))
    assert.equal(state.projects.length, 2)
    assert.equal(path.normalize(state.project), path.join(tmp, 'client'))
    const client = state.project
    input('input[type=search]', 'teamsdk', 'input')
    await delay(0)
    assert.equal(get('h2').textContent, 'TeamSDK')
    await act(() => get('.actions button').click())
    assert.deepEqual(configData()['workspace.addons'], ['TeamSDK'])
    assert.deepEqual(state.data.packages.find(p => p.name === 'Support').parents, ['TeamSDK'])
    const feature = () => configData()['workspace.addonOptions'].TeamSDK.features.globals
    const saved = fs.readFileSync(config,'utf8')
    input('form select', '2')
    await delay(0)
    assert.equal(fs.readFileSync(config,'utf8'),saved)
    assert.equal(JSON.parse(get('pre').textContent)['workspace.addonOptions'].TeamSDK.features.globals,false)
    await act(() => get('.save-option').click())
    assert.equal(feature(), false)
    assert.equal(get('form select').value, '2')
    workspace.textDocuments.push({ isDirty: true, uri: new Uri(config) })
    await act(() => get('.actions button').click(), true)
    assert.deepEqual(configData()['workspace.addons'], ['TeamSDK'])
    workspace.textDocuments.length = 0
    await act(() => get('.actions button').click())
    assert.ok(!Object.hasOwn(configData(),'workspace.addons'))
    assert.equal(feature(), false)
    await act(() => input('header select', state.projects.find(p => p.dir !== client).dir))
    assert.deepEqual(state.data.config, {})
    await receive({ action: 'install', project: client, name: 'TeamSDK' })
    assert.ok(!Object.hasOwn(configData(),'workspace.addons'))
    assert.ok(!fs.existsSync(path.join(tmp, 'server/.luarc.json')))
    assert.ok(!fs.existsSync(process.env.LUALS_ADDON_DIR))

    const record = { name: 'LocalTest', revision: 1, sha256: 'a'.repeat(64), minimum: '4.0.0', release: 'fixture', size: 500, dependencies: [] }
    const local = path.join('cache/packages/LocalTest', 'r1-' + record.sha256)
    save(path.join(local, 'installed.json'), record)
    save(path.join(local, 'content/config.json'), {
        description: 'Example SDK', tags: ['special-test'],
        features: { globals: { type: 'boolean', default: true } },
    })
    fs.mkdirSync(path.join(tmp, local, 'leases'))
    fs.mkdirSync(path.join(tmp, local, 'content/library'))
    fs.writeFileSync(path.join(tmp, local, 'content/library/demo.lua'), '---@meta\nDemo = {}\n')
    await act(() => input('header select', client))
    input('input[type=search]', '#special-test', 'input')
    await delay(0)
    assert.equal(get('h2').textContent, 'LocalTest')
    const choose = async error => {
        get('.dropdown').click()
        await delay(0)
        await act(() => get('.locations button:last-child').click(), error)
    }
    await choose()
    assert.equal(state.destination, undefined)
    parentFolder = path.join(tmp, 'server')
    await choose(true)
    assert.equal(state.destination, undefined)
    const original = fs.readFileSync(config, 'utf8')
    parentFolder = client
    await choose()
    assert.equal(state.destination.path, './LocalTest')
    const occupied = path.join(client, 'LocalTest', 'keep.txt')
    fs.mkdirSync(path.dirname(occupied))
    fs.writeFileSync(occupied, 'untouched')
    await act(() => get('.actions button').click(), true)
    assert.match(state.error, /occupied/)
    assert.equal(fs.readFileSync(config, 'utf8'), original)
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'untouched')

    parentFolder = path.join(client, 'lib space')
    const destination = path.join(parentFolder, 'LocalTest')
    const sibling = path.join(parentFolder, 'OtherPackage', 'config.json')
    fs.mkdirSync(path.dirname(sibling), { recursive: true })
    fs.writeFileSync(sibling, '{}')
    await choose()
    assert.equal(state.destination.path, './lib space/LocalTest')
    input('form select', '2')
    await delay(0)
    const after = JSON.parse(get('pre').textContent)
    assert.deepEqual(after['workspace.addonOptions'].LocalTest, {
        path: './lib space/LocalTest', features: { globals: false },
    })
    assert.equal(fs.readFileSync(config, 'utf8'), original)
    assert.ok(!fs.existsSync(destination))
    assert.equal(fs.readFileSync(sibling, 'utf8'), '{}')
    await act(() => get('.actions button').click())
    assert.deepEqual(configData(), after)
    assert.equal(fs.readFileSync(sibling, 'utf8'), '{}')
    assert.deepEqual(fs.readdirSync(parentFolder).sort(), ['LocalTest', 'OtherPackage'])
    assert.ok(fs.existsSync(path.join(destination, 'config.json')))
    assert.equal(get('.dropdown'), null)
    assert.ok(fs.existsSync(path.join(destination, 'library/demo.lua')))
    await act(() => get('.actions button').click())
    assert.ok(!Object.hasOwn(configData(), 'workspace.addons'))
    assert.deepEqual(configData()['workspace.addonOptions'], after['workspace.addonOptions'])
    assert.ok(fs.existsSync(path.join(destination, 'library/demo.lua')))
})

test('extension locales resolve VS Code aliases and keep replacement text literal', () => {
    const { uiMessages, localizer } = require('../out/src/localization')
    for (const [language, suffix] of Object.entries({
        ja: 'ja-jp', es: 'es-419', 'zh-Hant-HK': 'zh-tw', 'zh-CN': 'zh-cn', pt: 'pt-br',
    })) {
        const messages = require('../../package.nls.' + suffix + '.json')
        assert.equal(uiMessages(language)['ui.InstallAndEnable'], messages['ui.InstallAndEnable'])
        assert.ok(Object.keys(uiMessages(language)).every(key => key.startsWith('ui.')))
    }
    assert.equal(localizer('unknown')('ui.Workspace', '$&'), 'Workspace: $&')
})
