import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { exportDocument } from '../out/src/exportDocument.js'

const command = resolve('server/bin', process.platform === 'win32' ? 'luals.exe' : 'luals')
mkdirSync('server/tmp', { recursive: true })
const root = mkdtempSync(resolve('server/tmp', 'export-test-'))
try {
    const project = join(root, '示例 project')
    const output = join(root, 'docs & more')
    mkdirSync(project)
    writeFileSync(join(project, 'sample.lua'), 'function SampleExport(name) return name end\n')
    await exportDocument(command, project, output)
    const json = JSON.parse(readFileSync(join(output, 'doc.json'), 'utf8'))
    assert.ok(json.some(entry => entry.name === 'SampleExport'))
    assert.match(readFileSync(join(output, 'doc.md'), 'utf8'), /SampleExport/)
    await assert.rejects(exportDocument(command, join(root, 'missing'), output))
    await assert.rejects(exportDocument(command, project, join(project, 'sample.lua')))
    assert.equal(readFileSync(join(project, 'sample.lua'), 'utf8'), 'function SampleExport(name) return name end\n')
    console.log('LuaLS document export passed')
} finally {
    rmSync(root, { recursive: true, force: true })
}
