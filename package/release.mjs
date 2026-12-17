import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
process.chdir(root)
const host = process.platform === 'win32' ? 'server/bin/luals.exe' : 'server/bin/luals'
const output = resolve('publish')
const read = file => readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
const targets = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64']

function run(command, args, capture = false, cwd = root) {
    const child = spawnSync(command, args, {
        cwd, encoding: 'utf8',
        stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    })
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' failed')
    return child.stdout?.trim()
}

function npm(...args) {
    run(process.execPath, [process.env.npm_execpath, ...args])
}

function temporary(prefix, action) {
    mkdirSync(output, { recursive: true })
    const dir = mkdtempSync(join(output, prefix))
    try {
        return action(dir)
    } finally {
        if (dirname(dir) === output) rmSync(dir, { recursive: true })
    }
}

function generate(version) {
    return temporary('config-', dir => {
        run(host, ['--build-config=' + dir], true)
        const generated = name => json(join(dir, name))
        const manifest = json('package.json')
        const lock = json('package-lock.json')
        manifest.version = lock.version = lock.packages[''].version = version
        const settings = manifest.contributes.configuration
        const other = Object.entries(settings.properties).filter(([key]) => !key.startsWith('Lua.'))
        settings.properties = {
            ...Object.fromEntries(other),
            ...generated('package.json').contributes.configuration.properties,
        }
        const lua = manifest.contributes.semanticTokenScopes.find(group => group.language === 'lua')
        lua.scopes = JSON.parse(run(host, ['package/build.lua'], true))

        const files = new Map([['package.json', manifest], ['package-lock.json', lock]])
        for (const name of ['package.nls.json', 'package.nls.zh-cn.json']) {
            files.set(name, { ...json(name), ...generated(name) })
        }
        files.set('setting/schema.json', generated('luarc.schema.json'))
        files.set('setting/schema-zh-cn.json', generated('luarc.zh-cn.schema.json'))
        return files
    })
}

function sync(version, write) {
    const changed = []
    for (const [file, value] of generate(version)) {
        if (existsSync(file) && isDeepStrictEqual(value, json(file))) continue
        changed.push(file)
        if (write) {
            const indent = file === 'package.json' || file === 'package-lock.json' ? '\t' : 4
            writeFileSync(file, JSON.stringify(value, null, indent).replaceAll('\n', '\r\n') + '\r\n')
        }
    }
    if (!changed.length) return
    if (!write) throw new Error('Run npm run sync and review changes to ' + changed.join(', '))
    console.log('Updated ' + changed.join(', '))
}

function pack(version, target) {
    if (!targets.includes(target)) throw new Error('Unsupported VSIX target: ' + target)
    const [platform, arch] = target.split('-')
    if (platform !== process.platform) throw new Error('Build on the target operating system')
    const actual = run(host, ['-e', "print(require 'bee.platform'.Arch)"], true)
    if (actual !== (arch === 'x64' ? 'x86_64' : arch)) {
        throw new Error('Server architecture ' + actual + ' does not match ' + target)
    }
    const file = join(output, 'vscode-lua-' + version + '-' + target + '.vsix')
    temporary('vsix-', stage => {
        const copy = name => cpSync(name, join(stage, name), { recursive: true })
        for (const name of [
            'package.json', 'README.md', 'LICENSE', 'changelog.md', '.vscodeignore', 'images/logo.png',
            'setting/schema.json', 'setting/schema-zh-cn.json',
            'server/main.lua', 'server/VERSION', 'server/LICENSE', 'server/changelog.md',
            'server/locale', 'server/script', 'server/meta/template', 'server/meta/spell',
            'server/bin/main.lua', host,
            'client/package.json', 'client/package-lock.json', 'client/tsconfig.json', 'client/src',
            'client/web/dist',
        ]) copy(name)
        for (const name of readdirSync(root)) {
            if (/^package\.nls(?:\.[\w-]+)?\.json$/.test(name)) copy(name)
        }
        if (process.platform === 'win32') {
            for (const dll of readdirSync('server/bin')) {
                if (/^(?:msvcp|vcruntime|concrt)\d+(?:_\d+|_atomic_wait|_codecvt_ids|_threads)?\.dll$/i.test(dll)) {
                    copy('server/bin/' + dll)
                }
            }
        }
        const docs = 'client/3rd/vscode-lua-doc'
        const revision = run('git', ['rev-parse', ':' + docs], true)
        const archive = join(stage, 'manual.tar')
        mkdirSync(join(stage, docs), { recursive: true })
        run('git', ['-C', docs, 'archive', '--format=tar', '--output=' + archive, revision, 'doc', 'extension.js', 'LICENSE'])
        run('tar', ['-xf', archive, '-C', join(stage, docs)])
        cpSync('client/webvue', join(stage, 'client/webvue'), {
            recursive: true,
            filter: path => !['.git', 'build', 'node_modules'].includes(basename(path)),
        })
        const install = ['--no-fund', '--no-audit', '--prefer-offline']
        for (const name of ['client', 'client/webvue']) {
            const dir = join(stage, name)
            npm('--prefix', dir, 'ci', ...install)
            npm('--prefix', dir, 'run', 'build')
        }
        npm('--prefix', join(stage, 'client'), 'prune', '--omit=dev', '--ignore-scripts', ...install)
        run(process.execPath, [process.env.npm_execpath, 'exec', '--offline', '--no', '--',
            'vsce', 'package', '--no-dependencies', '-t', target, '-o', file], false, stage)
    })
    console.log('VSIX: ' + file)
}

function release(version, publish) {
    const git = (...args) => run('git', args, true)
    const commit = git('rev-parse', 'HEAD')
    const tag = 'v' + version
    console.log('Extension commit ' + commit + ', tag ' + tag)
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
        throw new Error('Marketplace releases require a stable server/VERSION. Use npm run package for a local build.')
    }
    if (git('status', '--porcelain', '--untracked-files=no', '--ignore-submodules=untracked')) {
        throw new Error('Commit the reviewed changes and verify the submodule revisions first.')
    }
    if (git('ls-remote', '--tags', 'origin', 'refs/tags/' + tag)) {
        throw new Error('Remote tag already exists: ' + tag)
    }
    const ref = commit + ':refs/tags/' + tag
    if (!publish) {
        console.log('Dry run. npm run release -- --publish will push only ' + ref)
        return
    }
    run('git', ['push', '--no-follow-tags', '--recurse-submodules=no', 'origin', ref])
}

function main([command, ...args]) {
    const publish = command === 'release' && args.length === 1 && args[0] === '--publish'
    const target = command === 'package' && args.length === 2 && args[0] === '--target'
    if (!['sync', 'package', 'release'].includes(command) || args.length && !publish && !target) {
        throw new Error('Usage: npm run sync | npm run package [-- --target platform] | npm run release [-- --publish]')
    }
    const version = read('server/VERSION').trim()
    const match = /^(\d+\.\d+\.\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version)
    if (!match) throw new Error('Invalid server/VERSION')
    const tag = process.env.GITHUB_REF?.match(/^refs\/tags\/(.+)$/)?.[1]
    if (tag && (version !== match[1] || tag.replace(/^v/, '') !== version)) {
        throw new Error('Release tag ' + tag + ' does not match a stable server/VERSION: ' + version)
    }
    if (run(host, ['--version'], true) !== version) throw new Error('Server executable version mismatch')
    console.log('LuaLS ' + version + ', extension ' + match[1])
    sync(match[1], command === 'sync')
    if (command === 'package') pack(version, target ? args[1] : process.platform + '-' + process.arch)
    if (command === 'release') release(version, publish)
}

try {
    main(process.argv.slice(2))
} catch (error) {
    console.error(error.message)
    process.exitCode = 1
}
