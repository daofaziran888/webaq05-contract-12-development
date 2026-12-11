import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { SourceMap } from 'node:module'

const entryNames = ['index.html', 'desk.html']

export { entryNames }

export async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = prefix + entry.name
    if (entry.isDirectory()) {
      files.push(...await listFiles(join(directory, entry.name), `${path}/`))
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new Error(`发布目录仅接受常规文件：${path}`)
    }
  }
  return files.sort()
}

export function releaseId(version) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version)) throw new Error('发布编号无效')
  return version
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function writeArtifact(directory, path, bytes) {
  const output = join(directory, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes, { flag: 'wx' })
}

export async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'))
}

export function isWithin(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..')
}

export function checkPublicFile(path, bytes) {
  if (/\.map$/i.test(path)) throw new Error(`公开发布物含有调试映射：${path}`)
  if (!/\.(?:html|m?js|css)$/i.test(path)) return
  if (/(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(bytes.toString('utf8'))) {
    throw new Error(`公开发布物引用了调试映射：${path}`)
  }
}

export async function pack(version, build, output) {
  releaseId(version)
  if (isWithin(build, output) || isWithin(output, build)) throw new Error('构建目录与交接目录必须分开')
  const files = await listFiles(build)
  for (const entry of entryNames) {
    if (!files.includes(entry)) throw new Error(`构建缺少入口：${entry}`)
  }
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.release-set-'))
  try {
    const publicRoot = join(stage, 'public')
    const privateRoot = join(stage, 'private')
    await mkdir(publicRoot)
    await mkdir(privateRoot, { mode: 0o700 })
    const artifacts = Object.create(null)
    const maps = Object.create(null)
    for (const file of files) {
      const bytes = await readFile(join(build, file))
      if (/\.map$/i.test(file)) {
        const generated = file.slice(0, -4)
        if (!files.includes(generated)) throw new Error(`调试映射缺少对应发布物：${file}`)
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (parsed.version !== 3 || !Array.isArray(parsed.sources)) throw new Error(`调试映射格式无效：${file}`)
        maps[generated] = { path: file, sha256: sha256(bytes), sourceCount: parsed.sources.length }
        await writeArtifact(privateRoot, file, bytes)
      } else {
        checkPublicFile(file, bytes)
        artifacts[file] = { sha256: sha256(bytes), bytes: bytes.length }
        await writeArtifact(publicRoot, file, bytes)
      }
    }
    const manifest = { format: 1, version, entries: entryNames, artifacts, maps }
    await writeFile(join(stage, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    await verify(stage)
    await rename(stage, output)
    return { version, publicFiles: Object.keys(artifacts).length, privateMaps: Object.keys(maps).length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function verify(directory) {
  const manifest = await readManifest(directory)
  if (manifest.format !== 1) throw new Error('该版本的交接档案无法读取')
  releaseId(manifest.version)
  const publicRoot = join(directory, 'public')
  const privateRoot = join(directory, 'private')
  const publicFiles = await listFiles(publicRoot)
  const privateFiles = await listFiles(privateRoot)
  if (publicFiles.length !== Object.keys(manifest.artifacts).length) throw new Error('公开文件数与交接记录不符')
  if (privateFiles.length !== Object.keys(manifest.maps).length) throw new Error('私有映射数与交接记录不符')
  for (const entry of entryNames) {
    if (!publicFiles.includes(entry)) throw new Error(`公开目录缺少入口：${entry}`)
  }
  for (const path of publicFiles) {
    const bytes = await readFile(join(publicRoot, path))
    checkPublicFile(path, bytes)
    const identity = Object.hasOwn(manifest.artifacts, path) ? manifest.artifacts[path] : null
    if (!identity || identity.bytes !== bytes.length || identity.sha256 !== sha256(bytes)) {
      throw new Error(`公开文件与交接记录不符：${path}`)
    }
  }
  for (const path of privateFiles) {
    const generated = path.slice(0, -4)
    const identity = Object.hasOwn(manifest.maps, generated) ? manifest.maps[generated] : null
    if (!path.endsWith('.map') || !identity || identity.path !== path || !publicFiles.includes(generated)) {
      throw new Error(`私有映射缺少匹配的公开文件：${path}`)
    }
    if (identity.sha256 !== sha256(await readFile(join(privateRoot, path)))) {
      throw new Error(`私有映射与交接记录不符：${path}`)
    }
  }
  return { version: manifest.version, publicFiles: publicFiles.length, privateMaps: privateFiles.length }
}

export async function readMap(directory, artifact) {
  const verified = await verify(directory)
  const { maps } = await readManifest(directory)
  if (!Object.hasOwn(maps, artifact)) throw new Error(`该发布没有此公开文件的调试映射：${artifact}`)
  const bytes = await readFile(join(directory, 'private', maps[artifact].path), 'utf8')
  return { version: verified.version, artifact, map: JSON.parse(bytes) }
}

export async function sources(directory, artifact) {
  const data = await readMap(directory, artifact)
  return { version: data.version, artifact, sources: data.map.sources }
}

export function parsePosition(lineText, columnText) {
  const line = Number(lineText)
  const column = Number(columnText)
  if (!/^[1-9]\d*$/.test(lineText) || !/^[1-9]\d*$/.test(columnText) ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) throw new Error('行列从 1 开始计数')
  return { line, column }
}

export async function trace(directory, artifact, lineText, columnText) {
  const { line, column } = parsePosition(lineText, columnText)
  const data = await readMap(directory, artifact)
  const script = await readFile(join(directory, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
  const original = new SourceMap(data.map).findOrigin(line, column)
  if (!original.fileName || original.lineNumber < 1 || original.columnNumber < 1) throw new Error('该发布位置没有源码坐标')
  return { version: data.version, artifact, line, column, original }
}

export async function compare(previous, candidate) {
  const [before, after] = await Promise.all([verify(previous), verify(candidate)])
  const [a, b] = await Promise.all([readManifest(previous), readManifest(candidate)])
  const fileChanges = []
  for (const path of [...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)])].sort()) {
    const oldFile = a.artifacts[path]
    const newFile = b.artifacts[path]
    const oldMap = a.maps[path]
    const newMap = b.maps[path]
    const publicChange = !oldFile ? 'added' : !newFile ? 'removed' : oldFile.sha256 === newFile.sha256 ? 'same' : 'changed'
    const privateChange = !oldMap && !newMap ? 'none' : !oldMap ? 'added' : !newMap ? 'removed' : oldMap.sha256 === newMap.sha256 ? 'same' : 'changed'
    fileChanges.push({ path, publicChange, privateChange })
  }
  return { previous: before.version, candidate: after.version, fileChanges }
}

export async function locate(catalog, artifact, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  const entries = await readdir(catalog, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(catalog, entry.name)
    let manifest
    try {
      manifest = await readManifest(directory)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!Object.hasOwn(manifest.artifacts, artifact) || manifest.artifacts[artifact].sha256 !== digest) continue
    await verify(directory)
    matches.push({ version: manifest.version, directory: entry.name, hasPrivateMap: Object.hasOwn(manifest.maps, artifact) })
  }
  matches.sort((a, b) => a.directory.localeCompare(b.directory))
  return { artifact, digest, matches }
}

export async function loadRecord(root, category, id) {
  return JSON.parse(await readFile(join(root, category, `${releaseId(id)}.json`), 'utf8'))
}

export async function putRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeArtifact(directory, `${releaseId(id)}.json`, JSON.stringify(value, null, 2) + '\n')
  return value
}

export async function recordDeployment(root, id, channel, release) {
  releaseId(id)
  releaseId(channel)
  const { version } = await verify(release)
  const manifest = await readManifest(release)
  return putRecord(root, 'deployments', id, {
    id, channel, version, release, entries: manifest.entries,
    artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256])),
    recordedAt: new Date().toISOString(),
  })
}

export async function recordIncident(root, id, deploymentId, artifact, lineText, columnText, meta = {}) {
  releaseId(id)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const position = parsePosition(lineText, columnText)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  return putRecord(root, 'incidents', id, {
    id, deploymentId, artifact, ...position, digest: deployment.artifactDigests[artifact],
    recordedAt: new Date().toISOString(),
    ...(meta.reportedBy ? { reportedBy: meta.reportedBy } : {}),
    ...(meta.entry ? { entry: meta.entry } : {}),
  })
}

export async function resolveIncident(root, id) {
  const incident = await loadRecord(root, 'incidents', id)
  const deployment = await loadRecord(root, 'deployments', incident.deploymentId)
  const manifest = await readManifest(deployment.release)
  if (manifest.version !== deployment.version || !Object.hasOwn(manifest.artifacts, incident.artifact) ||
      manifest.artifacts[incident.artifact].sha256 !== incident.digest) {
    throw new Error('当前档案与故障单保存的发布凭据不符')
  }
  const position = await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
  const result = { incidentId: id, deploymentId: deployment.id, channel: deployment.channel, ...position }
  try {
    return await putRecord(root, 'resolved', id, result)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const previous = await loadRecord(root, 'resolved', id)
    if (JSON.stringify(previous) !== JSON.stringify(result)) throw new Error('本次定位与已完成的故障记录不符')
    return previous
  }
}
