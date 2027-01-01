// Run after compiling the extension with tsc -p client.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { readFileSync } = require('node:fs')
const { setImmediate: tick } = require('node:timers/promises')

function gate() {
    let release
    const promise = new Promise(resolve => { release = resolve })
    return { promise, release }
}

// Execute the compiled command handlers with independently controlled start/stop promises.
function fixture(trusted = true, executable = 'test-server', modules = {}) {
    const commands = new Map()
    const grants = new Set()
    const hovers = new Set()
    const events = []
    const context = { subscriptions: [], globalStorageUri: { fsPath: 'storage' } }
    const service = { events, hovers, commands, grants, context, channels: [], exports: [] }
    class Disposable {
        constructor(fn = () => {}) { this.fn = fn }
        dispose() { this.fn?.(); this.fn = undefined }
    }
    function listen(set, item) {
        set.add(item)
        return new Disposable(() => set.delete(item))
    }
    const workspace = {
        textDocuments: [], isTrusted: trusted,
        onDidOpenTextDocument: () => new Disposable(),
        onDidGrantWorkspaceTrust: listener => listen(grants, listener),
        getConfiguration: () => ({ get: key => key === 'Lua.misc.parameters' ? [] : executable }),
    }
    class LanguageClient {
        constructor(id, name, server, options) {
            this.options = options
            service.server = server
        }
        async start() {
            events.push(['start', this.options.initializationOptions().workspaceTrusted])
            await service.starting
            this.running = true
        }
        isRunning() { return this.running }
        async stop() {
            events.push(['stop', this.running])
            await service.stopping
            this.running = false
        }
        dispose() { return this.stop() }
        onNotification() { return new Disposable() }
        sendNotification() {}
    }
    const vscode = {
        env: { language: 'en' },
        Disposable, workspace, SyntaxTokenType: {}, StatusBarAlignment: {},
        languages: { registerHoverProvider: (_, provider) => listen(hovers, provider) },
        commands: {
            registerCommand(name, handler) {
                assert(!commands.has(name), 'Duplicate command ' + name)
                commands.set(name, handler)
                return new Disposable(() => commands.delete(name))
            },
        },
        window: {
            onDidChangeActiveTextEditor: () => new Disposable(),
            createStatusBarItem: () => new Disposable(),
            createOutputChannel() {
                const channel = new Disposable(() => { channel.closed = true })
                service.channels.push(channel)
                return channel
            },
            showOpenDialog: async () => [{ fsPath: 'output' }],
            showInformationMessage() {},
        },
    }
    workspace.workspaceFolders = [{ uri: { fsPath: 'project' } }]
    const api = {}
    const imports = {
        vscode,
        'vscode-languageclient/node': { LanguageClient },
        'vscode-languageserver-protocol': {},
        './localization': require('../out/src/localization'),
        './v4Prompt': { copyV4Prompt() {} },
        './exportDocument': { exportDocument: async (...args) => service.exports.push(args) },
        ...modules,
    }
    const source = readFileSync(require.resolve('../out/src/languageserver.js'), 'utf8')
    service.errors = []
    const logger = { error: (...args) => service.errors.push(args) }
    new Function('require', 'exports', 'console', source)(id => imports[id] ?? require(id), api, logger)
    api.activate(context)
    service.api = api
    service.start = commands.get('lua.startServer')
    service.stop = commands.get('lua.stopServer')
    service.grant = () => {
        workspace.isTrusted = true
        return Promise.all(Array.from(grants, listener => listener()))
    }
    return service
}

test('an explicit executable bypasses bundled binary lookup', async () => {
    const s = fixture(true, 'custom/lua-language-server.exe')
    await s.start()
    assert.equal(s.server.command, 'custom/lua-language-server.exe')
    await s.commands.get('lua.exportDocument')()
    assert.deepEqual(s.exports, [['custom/lua-language-server.exe', 'project', 'output']])
    await s.stop()
})

for (const [platform, directory, name] of [
    ['win32', 'bin-Windows', 'luals.exe'],
    ['linux', 'bin-Linux', 'luals'],
    ['darwin', 'bin-macOS', 'luals'],
]) {
    for (const dir of ['bin', directory]) {
        test(platform + ' starts the bundled LuaLS from ' + dir, async () => {
            const expected = path.join('extension', 'server', dir, name)
            const lookedUp = []
            const permissions = []
            const s = fixture(true, '', {
                os: { platform: () => platform },
                fs: { promises: {
                    async stat(file) {
                        lookedUp.push(file)
                        const legacy = path.join('extension', 'server', 'bin', name.replace('luals', 'lua-language-server'))
                        if (file !== expected && file !== legacy) {
                            throw Object.assign(new Error(file), { code: 'ENOENT' })
                        }
                        return { isFile: () => true, mode: dir === 'bin' ? 0o755 : 0o666 }
                    },
                    async chmod(file, mode) { permissions.push([file, mode]) },
                } },
            })
            s.context.asAbsolutePath = file => path.join('extension', file)
            await s.start()
            assert.equal(s.server.command, expected)
            assert.equal(s.server.options.cwd, path.join('extension', 'server'))
            const common = path.join('extension', 'server', 'bin', name)
            assert.deepEqual(lookedUp, dir === 'bin' ? [common] : [common, expected])
            assert.deepEqual(permissions, platform === 'win32' || dir === 'bin' ? [] : [[expected, 0o744]])
            await s.commands.get('lua.exportDocument')()
            assert.deepEqual(s.exports, [[expected, 'project', 'output']])
            await s.stop()
        })
    }
}

test('a legacy bundle still starts when neither location provides luals', async () => {
    const legacy = path.join('extension', 'server', 'bin', 'lua-language-server.exe')
    const s = fixture(true, '', {
        os: { platform: () => 'win32' },
        fs: { promises: {
            async stat(file) {
                if (file === legacy) return { isFile: () => true, mode: 0o755 }
                throw Object.assign(new Error(file), { code: 'ENOENT' })
            },
        } },
    })
    s.context.asAbsolutePath = file => path.join('extension', file)
    await s.start()
    assert.equal(s.server.command, legacy)
    await s.stop()
})

test('a failed stat on the V4 binary does not silently start a legacy binary', async () => {
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' })
    const s = fixture(true, '', {
        os: { platform: () => 'win32' },
        fs: { promises: {
            async stat(file) {
                if (file.endsWith('luals.exe')) throw denied
                return { isFile: () => true, mode: 0o755 }
            },
        } },
    })
    s.context.asAbsolutePath = file => path.join('extension', file)
    await assert.rejects(s.start(), error => error === denied)
    assert.equal(s.server, undefined)
    await s.stop()
})

test('restart waits for startup and disposal, then registers exactly one hover provider', async () => {
    const s = fixture()
    const start = gate(), stop = gate()
    s.starting = start.promise
    s.stopping = stop.promise
    const first = s.start()
    await tick()
    const second = s.start()
    await tick()
    assert.deepEqual(s.events, [['start', true]])
    start.release()
    await first
    await tick()
    assert.deepEqual(s.events, [['start', true], ['stop', true]])
    assert.equal(s.hovers.size, 0)
    stop.release()
    await second
    assert.deepEqual(s.events, [['start', true], ['stop', true], ['start', true]])
    assert.equal(s.hovers.size, 1)
    assert(s.commands.has('Lua.statusBar'))
    assert.equal(s.channels.length, 1)
    assert(!s.channels[0].closed)
    await s.stop()
    assert.equal(s.hovers.size, 0)
    assert(!s.commands.has('Lua.statusBar'))
    assert(s.channels[0].closed)
})

test('trust granted during startup is applied after initialization', async () => {
    const s = fixture(false)
    const start = gate()
    s.starting = start.promise
    const first = s.start()
    await tick()
    const granted = s.grant()
    start.release()
    await Promise.all([first, granted])
    assert.deepEqual(s.events, [['start', false], ['stop', true], ['start', true]])
    assert.equal(s.hovers.size, 1)
    await s.api.deactivate()
    assert.equal(s.grants.size, 0)
})

test('a queued stop prevents a stale trust event from restarting the client', async () => {
    const s = fixture(false)
    const start = gate()
    s.starting = start.promise
    const first = s.start()
    await tick()
    const stop = s.stop()
    const grant = s.grant()
    start.release()
    await Promise.all([first, stop, grant])
    assert.deepEqual(s.events, [['start', false], ['stop', true]])
    assert.equal(s.api.defaultClient, null)
    assert.equal(s.hovers.size, 0)
})

test('concurrent open requests share startup and recover after an initialization failure', async () => {
    const s = fixture()
    s.starting = Promise.resolve().then(() => { throw new Error('test failure') })
    await assert.rejects(s.start(), /test failure/)
    assert.equal(s.api.defaultClient, null)
    s.starting = undefined
    await Promise.all([s.api.createClient(s.context), s.api.createClient(s.context)])
    assert.equal(s.hovers.size, 1)
    assert.equal(s.events.filter(([name]) => name === 'start').length, 2)
    await s.api.deactivate()
})

test('failed trust restart releases its provider and allows another start', async () => {
    const s = fixture(false)
    await s.start()
    s.starting = Promise.reject(new Error('restart failed'))
    await s.grant()
    assert.equal(s.errors.length, 1)
    assert.equal(s.api.defaultClient, null)
    assert.equal(s.grants.size, 0)
    assert.equal(s.hovers.size, 0)
    s.starting = undefined
    await s.start()
    assert.equal(s.hovers.size, 1)
    await s.stop()
})

test('deactivation waits for shutdown and only disposes once', async () => {
    const s = fixture()
    await s.start()
    const stop = gate()
    s.stopping = stop.promise
    let finished = false
    const stopping = s.api.deactivate().then(() => { finished = true })
    await tick()
    assert.equal(finished, false)
    assert(!s.channels[0].closed)
    stop.release()
    await stopping
    assert(s.channels[0].closed)
    await s.api.deactivate()
    assert.deepEqual(s.events, [['start', true], ['stop', true]])
})
