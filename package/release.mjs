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
        if (dirname(dir) === output) rmSync(dir, { recursive: true, maxRetries: 6, retryDelay: 200 })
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
        for (const lang of ['', 'zh-cn', 'zh-tw', 'ja-jp', 'es-419', 'pt-br']) {
            const suffix = lang ? '.' + lang : ''
            const name = 'package.nls' + suffix + '.json'
            const messages = { ...json(name), ...generated(name) }
            files.set(name, messages)
            if (lang === 'ja-jp' || lang === 'es-419') files.set('package.nls.' + lang.slice(0, 2) + '.json', messages)
            const schema = lang ? 'schema-' + lang : 'schema'
            files.set('setting/' + schema + '.json', generated('luarc' + suffix + '.schema.json'))
        }
        return files
    })
}

function sync(version, destination, verify = false) {
    const changed = []
    for (const [file, value] of generate(version)) {
        if (destination !== root && file === 'package-lock.json') continue
        const path = join(destination, file)
        if (existsSync(path) && isDeepStrictEqual(value, json(path))) continue
        changed.push(file)
        if (!verify) {
            const indent = file === 'package.json' || file === 'package-lock.json' ? '\t' : 4
            mkdirSync(dirname(path), { recursive: true })
            writeFileSync(path, JSON.stringify(value, null, indent).replaceAll('\n', '\r\n') + '\r\n')
        }
    }
    if (verify && read(join(destination, 'server/meta/metaprogram.lua')) !== read('server/meta/metaprogram.lua')) {
        throw new Error('VSIX metaprogram declarations do not match the server')
    }
    const changelog = read('server/changelog.md')
    const paths = destination === root ? ['changelog.md'] : ['changelog.md', 'server/changelog.md']
    for (const file of paths) {
        const path = join(destination, file)
        if (existsSync(path) && read(path) === changelog) continue
        changed.push(file)
        if (!verify) writeFileSync(path, changelog)
    }
    if (verify && changed.length) throw new Error('VSIX content mismatch: ' + changed.join(', '))
    if (changed.length) console.log('Generated ' + changed.join(', '))
}

function preview(version) {
    return /^4\.0\.\d+$/.test(version)
}

function releaseTag(version) {
    return 'v' + version + (preview(version) ? '-preview' : '')
}

function pack(version, target, extensionVersion) {
    if (!targets.includes(target)) throw new Error('Unsupported VSIX target: ' + target)
    const [platform, arch] = target.split('-')
    if (platform !== process.platform) throw new Error('Build on the target operating system')
    const actual = run(host, ['-e', "print(require 'bee.platform'.Arch)"], true)
    if (actual !== (arch === 'x64' ? 'x86_64' : arch)) {
        throw new Error('Server architecture ' + actual + ' does not match ' + target)
    }
    const base = join(output, 'vscode-lua-' + version + '-' + target)
    temporary('vsix-', stage => {
        const copy = name => cpSync(name, join(stage, name), { recursive: true })
        for (const name of [
            'README.md', 'LICENSE', '.vscodeignore', 'images/logo.png',
            'server/main.lua', 'server/VERSION', 'server/LICENSE',
            'server/locale', 'server/script', 'server/meta/metaprogram.lua', 'server/meta/template', 'server/meta/spell',
            'server/bin/main.lua', host,
            'client/package.json', 'client/package-lock.json', 'client/tsconfig.json', 'client/src',
            'client/web/dist',
        ]) copy(name)
        for (const name of readdirSync(root)) {
            if (/^package\.nls(?:\.[\w-]+)?\.json$/.test(name)) copy(name)
        }
        sync(extensionVersion, stage)
        if (platform === 'linux' && existsSync('server/bin/licenses')) copy('server/bin/licenses')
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
        const vsix = file => run(process.execPath, [process.env.npm_execpath, 'exec', '--offline', '--no', '--',
            'vsce', 'package', '--no-dependencies', '-t', target, '-o', file,
            ...(preview(extensionVersion) ? ['--pre-release'] : [])], false, stage)
        vsix(base + '.vsix')
        run(process.execPath, ['package/addons.mjs', stage])
        vsix(base + '-full.vsix')
    })
    console.log('VSIX: ' + base + '.vsix and ' + base + '-full.vsix')
}

function release(version, publish) {
    const git = (...args) => run('git', args, true)
    const commit = git('rev-parse', 'HEAD')
    const tag = releaseTag(version)
    console.log('Extension commit ' + commit + ', tag ' + tag)
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
        throw new Error('Marketplace releases require a stable server/VERSION. Use npm run package for a local build.')
    }
    if (git('diff', '--cached', '--name-only')
        || git('status', '--porcelain', '--untracked-files=no', '--ignore-submodules=untracked',
            '--', '.', ':(exclude)client/3rd/vscode-lua-doc')) {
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
    const verify = command === 'verify' && args.length === 1
    if (!verify && (!['sync', 'package', 'release'].includes(command) || args.length && !publish && !target)) {
        throw new Error('Usage: npm run sync | npm run package [-- --target platform] | npm run release [-- --publish] | node package/release.mjs verify <directory>')
    }
    const version = read('server/VERSION').trim()
    const match = /^(\d+\.\d+\.\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version)
    if (!match) throw new Error('Invalid server/VERSION')
    const tag = process.env.GITHUB_REF?.match(/^refs\/tags\/(.+)$/)?.[1]
    if (tag && (version !== match[1] || tag !== releaseTag(version))) {
        throw new Error('Unexpected release tag ' + tag + ' for server/VERSION ' + version)
    }
    if (run(host, ['--version'], true) !== version) throw new Error('Server executable version mismatch')
    console.log('LuaLS ' + version + ', extension ' + match[1])
    if (verify) return sync(match[1], resolve(args[0]), true)
    if (command === 'sync') sync(match[1], root)
    if (command === 'package') pack(version, target ? args[1] : process.platform + '-' + process.arch, match[1])
    if (command === 'release') release(version, publish)
}

try {
    main(process.argv.slice(2))
} catch (error) {
    console.error(error.message)
    process.exitCode = 1
}
