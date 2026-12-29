import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function version(text) {
    if (typeof text !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(text)) {
        throw new Error('Invalid addon compatibility version: ' + text)
    }
    return BigInt(text.split('.').map(part => part.padStart(6, '0')).join(''))
}

function safeName(name) {
    return typeof name === 'string' && /^\w[\w.-]{0,127}$/.test(name) && !name.endsWith('.')
        && !/^(?:con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(name)
}

export function selectAddons(index, serverVersion) {
    const current = version(serverVersion.split(/[-+]/)[0])
    if (index.format !== 1 || !index.packages || typeof index.packages !== 'object'
        || Array.isArray(index.packages) || !Object.keys(index.packages).length) {
        throw new Error('Invalid addon index')
    }
    const seen = new Set()
    const selected = new Map()
    for (const [name, history] of Object.entries(index.packages)) {
        if (!safeName(name) || seen.has(name.toLowerCase()) || !Array.isArray(history) || !history.length) {
            throw new Error('Invalid addon entry: ' + name)
        }
        seen.add(name.toLowerCase())
        let revision = 0
        for (const item of history) {
            if (!Number.isSafeInteger(item.revision) || item.revision <= revision || !safeName(item.release)
                || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > 32 * 1024 * 1024
                || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256)
                || !Array.isArray(item.dependencies) || item.dependencies.some(dep =>
                    !safeName(dep) || dep === name || !Object.hasOwn(index.packages, dep))) {
                throw new Error('Invalid addon revision: ' + name)
            }
            revision = item.revision
            if (version(item.minimum) <= current) selected.set(name, item)
        }
    }
    for (const [name, item] of selected) {
        for (const dep of item.dependencies) {
            if (!selected.has(dep)) throw new Error('Missing compatible dependency for ' + name + ': ' + dep)
        }
    }
    return selected
}

async function download(name, item) {
    const url = 'https://github.com/LuaLS/LLS-Addons/releases/download/' + item.release + '/' + name + '.zip'
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
            if (!response.ok) {
                await response.body?.cancel()
                throw new Error('HTTP ' + response.status)
            }
            const data = Buffer.alloc(item.size)
            let offset = 0
            for await (const chunk of response.body) {
                if (offset + chunk.length > data.length) throw new Error('Archive too large')
                data.set(chunk, offset)
                offset += chunk.length
            }
            if (offset !== item.size) throw new Error('Archive too short')
            if (createHash('sha256').update(data).digest('hex') !== item.sha256.toLowerCase()) {
                throw new Error('SHA-256 mismatch')
            }
            return data
        } catch (error) {
            if (attempt >= 3) throw new Error('Cannot download ' + url + ': ' + error.message, { cause: error })
            await delay(attempt * 1000)
        }
    }
}

if (import.meta.main) {
    const server = join(process.argv[2], 'server')
    const index = JSON.parse(readFileSync(join(server, 'script/addon/index.json'), 'utf8'))
    const selected = selectAddons(index, readFileSync(join(server, 'VERSION'), 'utf8').trim())
    const output = join(server, 'addons')
    mkdirSync(output)
    const queue = selected.entries()
    async function worker() {
        for (const [name, item] of queue) {
            writeFileSync(join(output, name + '.zip'), await download(name, item), { flag: 'wx' })
        }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
    console.log('Bundled ' + selected.size + ' addons')
}
