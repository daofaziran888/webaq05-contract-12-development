// 现场简报故障的受控交班（单故障粒度）。
//
// 与 release-core 的整包交接不同，这里的每一份交班资格都只绑定一张故障单
// （一个公开脚本、一组行列、一份发布摘要），交付时只 trace 这一张单所需的
// 私有源码坐标，并签发可核回原号的实发凭据。撤回只阻止撤回之后的新交付，
// 已经出具的定位结果与凭据保持不变、不可改写。
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRecord, readManifest, trace } from './release-core.mjs'

const HANDOVER_DIR = 'handover'
const GRANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ROLES = ['original', 'supervisor', 'successor', 'verifier', 'admin']

export class HandoverError extends Error {}

function fail(message) {
  throw new HandoverError(message)
}

function nowIso() {
  return new Date().toISOString()
}

function randomId(prefix, bytes = 6) {
  return `${prefix}-${randomBytes(bytes).toString('hex')}`
}

function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex')
}

// 递归排序键的稳定序列化，用于凭据签名与结果摘要。
// 与 JSON 落盘保持同一套规则：值为 undefined 的对象键省略（Node SourceMap
// 可能在 original 上带 name: undefined），数组中的 undefined 记为 null。
export function canonical(value) {
  if (value === undefined) return 'null'
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(value)
}

const ROLE_ALIASES = new Map([
  ['duty', 'original'], ['duty-officer', 'original'], ['dutyofficer', 'original'],
  ['original', 'original'], ['orig', 'original'], ['on-duty', 'original'], ['onduty', 'original'],
  ['zhiban', 'original'], ['duty officer', 'original'],
  ['原值班人', 'original'], ['原值班', 'original'], ['值班人', 'original'], ['值班员', 'original'],
  ['原岗', 'original'], ['原岗值班', 'original'], ['值班长', 'original'], ['当班值班', 'original'],
  ['supervisor', 'supervisor'], ['lead', 'supervisor'], ['manager', 'supervisor'],
  ['chief', 'supervisor'], ['boss', 'supervisor'], ['zhuguan', 'supervisor'], ['charge', 'supervisor'],
  ['主管', 'supervisor'], ['值班主管', 'supervisor'], ['主管值班', 'supervisor'], ['当班主管', 'supervisor'],
  ['successor', 'successor'], ['next', 'successor'], ['heir', 'successor'], ['reliever', 'successor'],
  ['assignee', 'successor'], ['jieban', 'successor'],
  ['继任者', 'successor'], ['接班人', 'successor'], ['接手人', 'successor'], ['继任', 'successor'],
  ['接班', 'successor'], ['后继经办人', 'successor'],
  ['verifier', 'verifier'], ['checker', 'verifier'], ['inspector', 'verifier'],
  ['auditor', 'verifier'], ['verify', 'verifier'], ['chayan', 'verifier'],
  ['查验人', 'verifier'], ['授权查验人', 'verifier'], ['核验人', 'verifier'], ['查验员', 'verifier'],
  ['admin', 'admin'], ['administrator', 'admin'], ['管理员', 'admin'],
])

export function roleOf(actor) {
  if (actor === null || actor === undefined || actor === '') return null
  const text = String(actor)
  return ROLE_ALIASES.get(text.toLowerCase()) ?? ROLE_ALIASES.get(text) ?? null
}

export function normalizeRole(value) {
  const role = roleOf(value) ?? (ROLES.includes(String(value)) ? String(value) : null)
  if (!role) fail(`角色无效：${value}（可选 original/supervisor/successor/verifier/admin）`)
  return role
}

function defaultActor(opts = {}) {
  return opts.actor
    ?? process.env.RELEASE_SET_ACTOR
    ?? process.env.DUTY_ACTOR
    ?? process.env.ACTOR
    ?? 'duty'
}

function handoverRoot(root) {
  return join(root, HANDOVER_DIR)
}

function grantsDir(root) {
  return join(handoverRoot(root), 'grants')
}

function deliveriesDir(root) {
  return join(handoverRoot(root), 'deliveries')
}

function credentialsDir(root) {
  return join(handoverRoot(root), 'credentials')
}

async function readJsonFile(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 })
  await rename(tmp, file)
}

async function appendEvent(root, event) {
  await mkdir(handoverRoot(root), { recursive: true })
  await appendFile(
    join(handoverRoot(root), 'events.jsonl'),
    `${JSON.stringify({ at: nowIso(), ...event })}\n`,
  )
}

async function signingKey(root) {
  await mkdir(handoverRoot(root), { recursive: true, mode: 0o700 })
  const keyFile = join(handoverRoot(root), 'secret.key')
  try {
    return await readFile(keyFile, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const key = randomBytes(32).toString('hex')
    await writeFile(keyFile, key, { mode: 0o600, flag: 'wx' })
    return key
  }
}

function sign(key, body) {
  return createHmac('sha256', key).update(canonical(body)).digest('hex')
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

async function readRoster(root) {
  const file = join(handoverRoot(root), 'roster.json')
  try {
    const roster = await readJsonFile(file)
    return { actors: roster.actors ?? {} }
  } catch (error) {
    if (error.code === 'ENOENT') return { actors: {} }
    throw error
  }
}

function rosterHasRole(roster, actor, role) {
  return Array.isArray(roster.actors?.[actor]?.roles) && roster.actors[actor].roles.includes(role)
}

function isOriginalParty(grant, actor, roster) {
  if (!actor) return false
  return actor === grant.originalActor
    || roleOf(actor) === 'original'
    || rosterHasRole(roster, actor, 'original')
    || rosterHasRole(roster, actor, 'admin')
}

function isSuccessorParty(grant, actor, roster) {
  if (!actor) return false
  return actor === grant.successorActor
    || roleOf(actor) === 'successor'
    || rosterHasRole(roster, actor, 'successor')
}

function isSupervisorParty(grant, actor, roster) {
  if (!actor) return false
  return actor === grant.supervisorActor
    || actor === grant.createdBy
    || roleOf(actor) === 'supervisor'
    || rosterHasRole(roster, actor, 'supervisor')
    || rosterHasRole(roster, actor, 'admin')
}

// ---- 发布入口归属：把故障脚本映射回 index.html（工作台）或 desk.html（现场简报）----

async function describeEntries(releaseDir) {
  const manifest = await readManifest(releaseDir)
  const entries = []
  for (const entry of manifest.entries) {
    const html = await readFile(join(releaseDir, 'public', entry), 'utf8')
    const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim()
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((match) => match[1])
    entries.push({ entry, title, scripts })
  }
  return { manifest, entries }
}

function normalizeAssetPath(value) {
  return String(value)
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '')
    .replace(/^\.?\//, '')
    .replace(/^\/+/, '')
}

function entryForArtifact(info, artifact) {
  const target = normalizeAssetPath(artifact)
  let fallback = null
  for (const entry of info.entries) {
    for (const src of entry.scripts) {
      const candidate = normalizeAssetPath(src)
      if (candidate === target || candidate.endsWith(`/${target}`) || target.endsWith(`/${candidate}`)) {
        return entry
      }
      const targetBase = target.split('/').pop()
      const srcBase = candidate.split('/').pop()
      if (targetBase && srcBase && targetBase === srcBase) fallback = entry
    }
  }
  return fallback
}

function entryKind(entry) {
  if (!entry) return 'unknown'
  const haystack = `${entry.entry} ${entry.title}`
  if (/简报|bulletin/i.test(haystack)) return 'briefing'
  if (/工作台|合同|审阅|workbench|index/i.test(haystack)) return 'workbench'
  return 'other'
}

async function loadIncidentBundle(root, incidentId) {
  const incident = await loadRecord(root, 'incidents', incidentId)
  const deployment = await loadRecord(root, 'deployments', incident.deploymentId)
  const info = await describeEntries(deployment.release)
  const entry = entryForArtifact(info, incident.artifact)
  return { incident, deployment, info, entry, kind: entryKind(entry) }
}

async function assertReleaseBinding(incident, deployment) {
  const manifest = await readManifest(deployment.release)
  if (manifest.version !== deployment.version
      || !Object.hasOwn(manifest.artifacts, incident.artifact)
      || manifest.artifacts[incident.artifact].sha256 !== incident.digest) {
    fail('当前交接档案与故障单保存的发布凭据不符，不能交付位置')
  }
  if (!Object.hasOwn(manifest.maps, incident.artifact)) {
    fail(`该发布没有此故障脚本的私有调试映射：${incident.artifact}`)
  }
}

// ---- 资格（交班单）存取 ----

async function saveGrant(root, grant) {
  grant.updatedAt = nowIso()
  await writeJsonAtomic(join(grantsDir(root), `${grant.grantId}.json`), grant)
  return grant
}

async function loadGrantById(root, grantId) {
  if (!GRANT_ID_PATTERN.test(grantId) || grantId.includes('..')) fail(`交班资格编号无效：${grantId}`)
  return readJsonFile(join(grantsDir(root), `${grantId}.json`))
}

async function listGrantFiles(root) {
  try {
    return (await readdir(grantsDir(root), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5))
      .sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function grantsForIncident(root, incidentId) {
  const ids = await listGrantFiles(root)
  const grants = []
  for (const id of ids) {
    const grant = await loadGrantById(root, id)
    if (grant.incidentId === incidentId) grants.push(grant)
  }
  return grants.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

async function resolveGrantRef(root, ref, routeHint) {
  if (!ref) fail('需要交班资格编号或简报原号')
  const direct = GRANT_ID_PATTERN.test(ref)
    ? await readJsonFile(join(grantsDir(root), `${ref}.json`)).catch((error) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
    : null
  if (direct) {
    if (routeHint && direct.route !== routeHint) fail(`资格 ${direct.grantId} 的路线是 ${direct.route}，与指定的 ${routeHint} 不符`)
    return direct
  }
  const grants = await grantsForIncident(root, ref)
  const filtered = routeHint ? grants.filter((grant) => grant.route === routeHint) : grants
  if (!filtered.length) {
    throw new HandoverError(`简报原号 ${ref} 没有${routeHint ? ` ${routeHint} 路线的` : ''}交班资格，请先登记受控交班`)
  }
  if (filtered.length === 1) return filtered[0]
  if (routeHint) return filtered[filtered.length - 1]
  throw new HandoverError(
    `简报原号 ${ref} 同时有多种交班资格：${filtered.map((g) => `${g.grantId}(${g.route})`).join('、')}，请用资格编号或 --route 指定`,
  )
}

function grantLabel(status) {
  return {
    active: '交班资格有效·待办理',
    in_progress: '办理中',
    delivered: '位置已交付·待值班端办结',
    withdrawn: '临时交班已撤回',
    taken_back: '原岗已接回·待重新确认',
  }[status] ?? status
}

function dutyStateOf(resolved, grants) {
  if (resolved) return '已办结'
  if (grants.some((g) => g.status === 'in_progress' && (g.attempts ?? []).some((a) => a.state === 'running'))) {
    return '办理中'
  }
  if (grants.some((g) => g.route === 'joint' && g.temporaryWithdrawnAt && !(g.deliveries ?? []).length)) {
    return '临时交班已撤回·待原岗核准'
  }
  if (grants.some((g) => (g.deliveries ?? []).length > 0)) return '已交付·待值班端办结'
  if (grants.some((g) => g.status === 'taken_back')) return '原岗接回·待重新确认'
  if (grants.some((g) => g.status === 'withdrawn')) return '交班已撤回'
  if (grants.length) return '交班资格有效·待办理'
  return '未交班'
}

// ---- 命令：登记一张单故障的交班资格 ----

export async function createHandoverGrant(root, incidentId, route, options = {}) {
  if (route !== 'joint' && route !== 'delegate') fail('交班路线只能是 joint（联合复核）或 delegate（主管委派）')
  const actor = defaultActor(options)
  const bundle = await loadIncidentBundle(root, incidentId)
  const { incident, deployment, entry, kind } = bundle
  if (kind !== 'briefing') {
    fail(`受控交班只面向现场简报故障；${entry?.entry ?? incident.artifact} 属于${kind === 'workbench' ? '工作台' : '其他'}入口，仍按原发布权限经交接目录办理`)
  }

  const roster = await readRoster(root)
  const originalActor = options.originalActor ?? options.original ?? (route === 'joint' ? actor : null)
  const successorActor = options.successorActor ?? options.successor
  const supervisorActor = options.supervisorActor ?? options.supervisor ?? (route === 'delegate' ? actor : null)
  if (!originalActor) fail('联合交班需要指定原值班人（--original）')
  if (!successorActor) fail('需要指定继任者账号（--successor）')
  if (route === 'delegate' && !supervisorActor) fail('主管委派需要指定主管账号（--supervisor）')
  if (originalActor === successorActor) fail('原值班人与继任者不能是同一账号')
  if (route === 'delegate' && supervisorActor === successorActor) fail('主管与继任者不能是同一账号')

  const existing = await grantsForIncident(root, incidentId)
  const sameRoute = existing.filter((g) => g.route === route)
  const seq = sameRoute.length + 1
  const grantId = options.grantId ?? options.grant ?? `HG-${incidentId}-${route}-${seq}`
  if (!GRANT_ID_PATTERN.test(grantId)) fail(`交班资格编号无效：${grantId}`)
  const grantFile = join(grantsDir(root), `${grantId}.json`)
  let already = null
  try {
    already = await readJsonFile(grantFile)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (already) fail(`交班资格编号已存在：${grantId}`)

  const at = nowIso()
  const grant = {
    format: 1,
    kind: 'controlled-briefing-handover',
    grantId,
    route,
    incidentId,
    createdBy: actor,
    originalActor,
    successorActor,
    supervisorActor: route === 'delegate' ? supervisorActor : null,
    status: 'active',
    stateLabel: grantLabel('active'),
    scope: {
      entry: entry.entry,
      entryTitle: entry.title,
      entryKind: 'briefing',
      deploymentId: deployment.id,
      channel: deployment.channel,
      release: deployment.release,
      version: deployment.version,
      artifact: incident.artifact,
      line: incident.line,
      column: incident.column,
      digest: incident.digest,
    },
    attempts: [],
    deliveries: [],
    createdAt: at,
    updatedAt: at,
    withdrawnAt: null,
    withdrawnBy: null,
    withdrawReason: null,
    takenBackAt: null,
    takenBackBy: null,
  }
  await writeJsonAtomic(grantFile, grant)
  await appendEvent(root, {
    type: 'grant-created', grantId, incidentId, route, actor,
    originalActor, successorActor, supervisorActor: grant.supervisorActor,
  })
  return {
    ok: true,
    grantId,
    incidentId,
    route,
    status: grant.status,
    stateLabel: grant.stateLabel,
    scope: grant.scope,
    originalActor,
    successorActor,
    supervisorActor: grant.supervisorActor,
    createdAt: at,
    // 同一简报原号现在具备的全部交班资格，便于值班端对照
    qualifications: (await grantsForIncident(root, incidentId)).map((g) => ({
      grantId: g.grantId, route: g.route, status: g.status,
    })),
  }
}

// ---- 命令：经办从原号开始定位（值班端出现“办理中”）----

export async function startHandling(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, options.route)
  if (!isOriginalParty(grant, actor, roster) && !isSuccessorParty(grant, actor, roster)
      && !isSupervisorParty(grant, actor, roster)) {
    fail(`账号 ${actor} 不是该交班资格的经办方，不能从原号发起办理`)
  }
  if (grant.status === 'withdrawn') fail('交班资格已撤回：不能再以旧资格发起定位')
  if (grant.status === 'taken_back') fail('委派单已由原岗接回，等待原岗重新确认；继任者发起的办理无效')
  if (grant.status === 'delivered') fail('该单已经出具位置结果，不能重复发起办理')
  if (grant.route === 'joint' && grant.temporaryWithdrawnAt) {
    fail('联合交班的临时办理窗口已撤回：不能再发起办理，简报位置由仍持原岗权限的原值班人核准交付')
  }

  const running = (grant.attempts ?? []).find((attempt) => attempt.state === 'running')
  if (running) {
    return {
      ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: grant.route,
      status: grant.status, dutyState: '办理中', attemptId: running.attemptId,
      startedBy: running.actor, startedAt: running.startedAt, reused: true,
    }
  }
  const attempt = {
    attemptId: randomId('ATT', 5),
    actor,
    startedAt: nowIso(),
    state: 'running',
  }
  grant.attempts = [...(grant.attempts ?? []), attempt]
  grant.status = 'in_progress'
  grant.stateLabel = grantLabel('in_progress')
  await saveGrant(root, grant)
  await appendEvent(root, {
    type: 'handling-started', grantId: grant.grantId, incidentId: grant.incidentId,
    attemptId: attempt.attemptId, actor,
  })
  return {
    ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: grant.route,
    status: 'in_progress', dutyState: '办理中', attemptId: attempt.attemptId,
    startedBy: actor, startedAt: attempt.startedAt, reused: false,
  }
}

// ---- 交付：trace 这一张单的位置，写不可变结果与实发凭据 ----

async function issuePosition(root, grant, actor, phase, recipientActor) {
  const { incidentId, scope } = grant
  const incident = await loadRecord(root, 'incidents', incidentId)
  const deployment = await loadRecord(root, 'deployments', scope.deploymentId)
  await assertReleaseBinding(incident, deployment)
  if (incident.artifact !== scope.artifact || incident.digest !== scope.digest) {
    fail('交班资格绑定的故障单与档案记录不一致')
  }
  const position = await trace(scope.release, scope.artifact, String(scope.line), String(scope.column))
  const resultDigest = sha256Text(canonical(position))
  const key = await signingKey(root)
  const at = nowIso()
  const deliveryId = randomId('DLV')
  const credentialId = randomId('CRD')
  const secret = randomBytes(18).toString('hex')
  const token = `hc1.${credentialId}.${secret}`

  const receiptBody = {
    format: 1,
    kind: 'briefing-location-credential',
    credentialId,
    deliveryId,
    token,
    incidentId,
    originalNumber: incidentId,
    grantId: grant.grantId,
    route: grant.route,
    phase,
    entry: scope.entry,
    entryTitle: scope.entryTitle,
    deploymentId: scope.deploymentId,
    channel: scope.channel,
    version: scope.version,
    artifact: scope.artifact,
    line: scope.line,
    column: scope.column,
    position,
    resultDigest,
    issuedBy: actor,
    issuedTo: recipientActor,
    issuedAt: at,
  }
  const authenticator = sign(key, receiptBody)
  const receipt = { ...receiptBody, authenticator }

  const delivery = {
    format: 1,
    deliveryId,
    credentialId,
    tokenDigest: sha256Text(token),
    authenticator,
    grantId: grant.grantId,
    incidentId,
    route: grant.route,
    phase,
    issuedBy: actor,
    issuedTo: recipientActor,
    issuedAt: at,
    grantStatusAtIssue: grant.status,
    deploymentId: scope.deploymentId,
    channel: scope.channel,
    version: scope.version,
    entry: scope.entry,
    artifact: scope.artifact,
    line: scope.line,
    column: scope.column,
    position,
    resultDigest,
  }

  await mkdir(deliveriesDir(root), { recursive: true })
  await mkdir(credentialsDir(root), { recursive: true })
  await writeFile(join(deliveriesDir(root), `${deliveryId}.json`), `${JSON.stringify(delivery, null, 2)}\n`, { flag: 'wx' })
  await writeFile(join(credentialsDir(root), `${credentialId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' })

  grant.deliveries = [...(grant.deliveries ?? []), {
    deliveryId, credentialId, phase, by: actor, to: recipientActor, at,
    artifact: scope.artifact, entry: scope.entry, position, resultDigest,
  }]
  for (const attempt of grant.attempts ?? []) {
    if (attempt.state === 'running') {
      attempt.state = 'delivered'
      attempt.deliveredAt = at
      attempt.deliveryId = deliveryId
    }
  }
  grant.status = 'delivered'
  grant.stateLabel = grantLabel('delivered')
  await saveGrant(root, grant)
  await appendEvent(root, {
    type: 'position-delivered', grantId: grant.grantId, incidentId,
    deliveryId, credentialId, phase, actor, recipient: recipientActor,
  })
  return { delivery, receipt, token }
}

function deliveryResult(grant, issued) {
  return {
    ok: true,
    grantId: grant.grantId,
    incidentId: grant.incidentId,
    originalNumber: grant.incidentId,
    route: grant.route,
    status: 'delivered',
    stateLabel: grantLabel('delivered'),
    deliveryId: issued.delivery.deliveryId,
    credentialId: issued.receipt.credentialId,
    credentialToken: issued.token,
    credential: issued.receipt,
    position: issued.delivery.position,
    resultDigest: issued.delivery.resultDigest,
    issuedBy: issued.delivery.issuedBy,
    issuedTo: issued.delivery.issuedTo,
    issuedAt: issued.delivery.issuedAt,
    // 受控交付不等于值班端办结：不写 resolved/<原号>.json，也不发办结提示
    dutyCompletion: false,
    completionNotice: false,
  }
}

async function existingDeliveryReplay(root, grant, actor) {
  const last = (grant.deliveries ?? []).at(-1)
  if (!last) return null
  const delivery = await readJsonFile(join(deliveriesDir(root), `${last.deliveryId}.json`))
  const credential = await readJsonFile(join(credentialsDir(root), `${last.credentialId}.json`))
  return deliveryResult(grant, { delivery, receipt: credential, token: credential.token })
}

// ---- 联合路线：仍有原岗权限的人核准并交出位置；接班人不能代签 ----

export async function approveJointDelivery(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, 'joint')
  if (isSuccessorParty(grant, actor, roster) && !isOriginalParty(grant, actor, roster)) {
    throw new HandoverError('接班人不能代签：联合复核须由仍有原岗权限的原值班人先确认简报位置，再核准交出')
  }
  if (!isOriginalParty(grant, actor, roster)) {
    throw new HandoverError('只有仍持原岗权限的原值班人可以核准并交出简报位置')
  }
  if (grant.status === 'withdrawn') fail('该临时交班已经撤回：不能用旧资格核准交付位置')
  if (grant.status === 'taken_back') fail('联合交班不涉及委派接回状态')
  if (grant.status === 'delivered') {
    return await existingDeliveryReplay(root, grant, actor)
  }
  const issued = await issuePosition(root, grant, actor, 'joint-original-approval', grant.successorActor)
  return deliveryResult(grant, issued)
}

// ---- 委派路线：继任者凭有效委派独立办结；撤回/接回后规则见下 ----

export async function deliverDelegatedPosition(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, 'delegate')
  if (!isSuccessorParty(grant, actor, roster)) {
    if (isOriginalParty(grant, actor, roster)) {
      throw new HandoverError('委派单应由获派继任者独立办理；原岗请用 ho-takeback 接回后 ho-confirm 重新确认')
    }
    throw new HandoverError(`账号 ${actor} 不是该委派的继任者，不能办理这张单`)
  }
  if (grant.status === 'withdrawn') {
    throw new HandoverError('主管已在本班撤下委派：尚未出具的位置停止交付，且不能用旧的交班资格补发位置')
  }
  if (grant.status === 'taken_back') {
    throw new HandoverError('原岗已经接回这一单：继任者此前发起的办理不能交出位置，须由原岗重新确认本次交付')
  }
  if (grant.status === 'delivered') {
    return await existingDeliveryReplay(root, grant, actor)
  }
  const issued = await issuePosition(root, grant, actor, 'delegate-successor-self-service', grant.successorActor)
  return deliveryResult(grant, issued)
}

// ---- 撤回临时交班 / 撤下委派 ----
// joint（联合复核）：撤回的是继任者的临时办理窗口与在途尝试；位置交付权始终在
// 仍持原岗权限的原值班人手中，因此原岗随后仍可 ho-approve 核准交出（无需接回）。
// delegate（主管委派）：撤回即撤下委派，资格进入 withdrawn，继任者不能交付，
// 必须由原岗 ho-takeback 接回并 ho-confirm 重新确认。
// 两条路线都不溯及已经出具的凭据；撤回后都不能用旧资格补发或改写结果。

export async function withdrawHandover(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, options.route)
  if (isSuccessorParty(grant, actor, roster) && !isSupervisorParty(grant, actor, roster)) {
    throw new HandoverError('继任者无权撤回交班/委派；撤回由原值班人或主管在另一值班窗口执行')
  }
  const at = nowIso()
  const reason = options.reason ?? options.note ?? null
  const issuedCount = (grant.deliveries ?? []).length

  if (grant.route === 'joint') {
    if (grant.temporaryWithdrawnAt) {
      return {
        ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: 'joint',
        status: grant.status, temporaryWithdrawn: true, alreadyWithdrawn: true,
        temporaryWithdrawnAt: grant.temporaryWithdrawnAt, temporaryWithdrawnBy: grant.temporaryWithdrawnBy,
        deliveriesIssuedBeforeWithdrawal: issuedCount,
      }
    }
    grant.temporaryWithdrawnAt = at
    grant.temporaryWithdrawnBy = actor
    grant.withdrawReason = reason
    for (const attempt of grant.attempts ?? []) {
      if (attempt.state === 'running') {
        attempt.state = 'aborted'
        attempt.abortedAt = at
        attempt.abortReason = 'joint-temporary-handover-withdrawn'
      }
    }
    if (grant.status !== 'delivered') {
      grant.status = 'in_progress'
      grant.stateLabel = '临时交班已撤回·待原岗核准'
    }
    await saveGrant(root, grant)
    await appendEvent(root, {
      type: 'joint-temporary-withdrawn', grantId: grant.grantId, incidentId: grant.incidentId,
      actor, reason, deliveriesAlreadyIssued: issuedCount,
    })
    return {
      ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: 'joint',
      status: grant.status, stateLabel: grant.stateLabel, alreadyWithdrawn: false,
      temporaryWithdrawn: true, temporaryWithdrawnAt: at, temporaryWithdrawnBy: actor, withdrawReason: reason,
      // 继任者的在途办理停止；原岗核准交付仍然开放
      successorHandlingStopped: true,
      originalApprovalStillAllowed: grant.status !== 'delivered',
      deliveriesIssuedBeforeWithdrawal: issuedCount,
      issuedCredentialsRemainValid: issuedCount > 0,
    }
  }

  if (grant.status === 'withdrawn') {
    return {
      ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: grant.route,
      status: 'withdrawn', stateLabel: grantLabel('withdrawn'), alreadyWithdrawn: true,
      withdrawnAt: grant.withdrawnAt, withdrawnBy: grant.withdrawnBy,
      deliveriesIssuedBeforeWithdrawal: issuedCount,
    }
  }
  const hadDelivery = issuedCount > 0
  grant.status = 'withdrawn'
  grant.stateLabel = grantLabel('withdrawn')
  grant.withdrawnAt = at
  grant.withdrawnBy = actor
  grant.withdrawReason = reason
  for (const attempt of grant.attempts ?? []) {
    if (attempt.state === 'running') {
      attempt.state = 'aborted'
      attempt.abortedAt = at
      attempt.abortReason = 'handover-withdrawn-before-delivery'
    }
  }
  await saveGrant(root, grant)
  await appendEvent(root, {
    type: 'handover-withdrawn', grantId: grant.grantId, incidentId: grant.incidentId,
    actor, reason: grant.withdrawReason, deliveriesAlreadyIssued: hadDelivery,
  })
  return {
    ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: grant.route,
    status: 'withdrawn', stateLabel: grantLabel('withdrawn'), alreadyWithdrawn: false,
    withdrawnAt: grant.withdrawnAt, withdrawnBy: actor, withdrawReason: grant.withdrawReason,
    // 已出具凭据仍然有效；未出具的位置从此停止交付
    deliveryStopped: true,
    deliveriesIssuedBeforeWithdrawal: issuedCount,
    issuedCredentialsRemainValid: hadDelivery,
  }
}

// ---- 委派路线恢复：原岗接回 ----

export async function takeBackDelegation(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, 'delegate')
  if (!isOriginalParty(grant, actor, roster)) {
    throw new HandoverError('只有原值班岗可以接回这一单')
  }
  if (grant.status === 'taken_back') {
    return { ok: true, grantId: grant.grantId, incidentId: grant.incidentId, status: 'taken_back', alreadyTakenBack: true }
  }
  if (grant.status !== 'withdrawn') {
    fail('只有已撤回的主管委派才能由原岗接回；有效委派下继任者仍可独立办结')
  }
  grant.status = 'taken_back'
  grant.stateLabel = grantLabel('taken_back')
  grant.takenBackAt = nowIso()
  grant.takenBackBy = actor
  await saveGrant(root, grant)
  await appendEvent(root, {
    type: 'delegation-taken-back', grantId: grant.grantId, incidentId: grant.incidentId, actor,
  })
  return {
    ok: true, grantId: grant.grantId, incidentId: grant.incidentId, route: 'delegate',
    status: 'taken_back', stateLabel: grantLabel('taken_back'),
    takenBackAt: grant.takenBackAt, takenBackBy: actor,
  }
}

// ---- 委派接回后：原岗重新确认本次交付（继任者此前的办理不能交出位置）----

export async function confirmOriginalDelivery(root, ref, options = {}) {
  const actor = defaultActor(options)
  const roster = await readRoster(root)
  const grant = await resolveGrantRef(root, ref, 'delegate')
  if (!isOriginalParty(grant, actor, roster)) {
    throw new HandoverError('只有接回本单的原值班岗可以重新确认交付')
  }
  if (grant.status === 'withdrawn') fail('委派仍处于撤回状态：请先由原岗执行 ho-takeback 接回')
  if (grant.status === 'delivered') return await existingDeliveryReplay(root, grant, actor)
  if (grant.status !== 'taken_back') {
    fail('委派尚未撤下并接回；该单应由获派继任者独立办理（ho-deliver）')
  }
  const issued = await issuePosition(root, grant, actor, 'delegate-original-reconfirm', grant.successorActor)
  return deliveryResult(grant, issued)
}

// ---- 打开简报原号：按观看账号投影权限内的资料 ----

export async function openIncident(root, incidentId, options = {}) {
  const actor = defaultActor(options)
  const { incident, deployment, entry, kind } = await loadIncidentBundle(root, incidentId)
  const roster = await readRoster(root)

  // 工作台故障只对原权限开放：任何被绑定为继任者的账号（或 successor 角色）都不得打开。
  if (kind === 'workbench' && (roleOf(actor) === 'successor' || rosterHasRole(roster, actor, 'successor'))) {
    throw new HandoverError('工作台故障仍只对原值班权限开放；继任者从未获准查工作台位置')
  }
  const allGrants = await listGrantFiles(root).then(async (ids) => {
    const out = []
    for (const id of ids) {
      const g = await loadGrantById(root, id)
      if (g.incidentId === incidentId) out.push(g)
    }
    return out
  })
  if (kind === 'workbench') {
    const boundSuccessor = allGrants.some((g) => g.successorActor === actor)
    if (boundSuccessor) throw new HandoverError('该账号是简报交班的继任者，从未获准查工作台位置')
  }

  let resolved = null
  try {
    resolved = await loadRecord(root, 'resolved', incidentId)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const viewerAuthorizedForPosition = (grant, delivery) =>
    actor === grant.originalActor || actor === grant.successorActor
    || roleOf(actor) === 'original' || roleOf(actor) === 'successor'
    || rosterHasRole(roster, actor, 'original') || rosterHasRole(roster, actor, 'successor')
    || delivery.by === actor || delivery.to === actor

  const grants = []
  for (const grant of allGrants.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const deliveries = (grant.deliveries ?? []).map((delivery) => {
      const view = { ...delivery }
      if (!viewerAuthorizedForPosition(grant, delivery)) delete view.position
      return view
    })
    grants.push({
      grantId: grant.grantId,
      route: grant.route,
      status: grant.status,
      stateLabel: grant.stateLabel ?? grantLabel(grant.status),
      originalActor: grant.originalActor,
      successorActor: grant.successorActor,
      supervisorActor: grant.supervisorActor,
      createdBy: grant.createdBy,
      createdAt: grant.createdAt,
      withdrawnAt: grant.withdrawnAt,
      withdrawnBy: grant.withdrawnBy,
      withdrawReason: grant.withdrawReason,
      temporaryWithdrawnAt: grant.temporaryWithdrawnAt ?? null,
      temporaryWithdrawnBy: grant.temporaryWithdrawnBy ?? null,
      takenBackAt: grant.takenBackAt,
      takenBackBy: grant.takenBackBy,
      attempts: grant.attempts ?? [],
      deliveries,
      actions: {
        start: ['active', 'in_progress'].includes(grant.status)
          && !grant.temporaryWithdrawnAt
          && (isOriginalParty(grant, actor, roster) || isSuccessorParty(grant, actor, roster)),
        approve: grant.route === 'joint' && grant.status !== 'withdrawn' && isOriginalParty(grant, actor, roster),
        deliver: grant.route === 'delegate' && ['active', 'in_progress'].includes(grant.status)
          && isSuccessorParty(grant, actor, roster),
        withdraw: !isSuccessorParty(grant, actor, roster) || isSupervisorParty(grant, actor, roster),
        takeback: grant.route === 'delegate' && grant.status === 'withdrawn' && isOriginalParty(grant, actor, roster),
        confirm: grant.route === 'delegate' && grant.status === 'taken_back' && isOriginalParty(grant, actor, roster),
      },
    })
  }

  return {
    ok: true,
    viewer: actor,
    incident: {
      id: incident.id,
      deploymentId: incident.deploymentId,
      channel: deployment.channel,
      artifact: incident.artifact,
      line: incident.line,
      column: incident.column,
      digest: incident.digest,
      reportedBy: incident.reportedBy ?? null,
      entry: entry?.entry ?? null,
      entryTitle: entry?.title ?? null,
      entryKind: kind,
    },
    dutyState: dutyStateOf(resolved, allGrants),
    completionNotice: Boolean(resolved),
    resolved: resolved ? {
      incidentId: resolved.incidentId,
      deploymentId: resolved.deploymentId,
      channel: resolved.channel,
      artifact: resolved.artifact,
      line: resolved.line,
      column: resolved.column,
      original: resolved.original,
    } : null,
    handoverGrants: grants,
  }
}

// ---- 值班端总览：同批两张故障的状态 ----

export async function listDutyBoard(root) {
  const incidentFiles = (await readdir(join(root, 'incidents'), { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })).filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  const rows = []
  for (const file of incidentFiles) {
    const incidentId = file.name.slice(0, -5)
    const incident = await loadRecord(root, 'incidents', incidentId)
    const deployment = await loadRecord(root, 'deployments', incident.deploymentId)
    const info = await describeEntries(deployment.release).catch(() => ({ entries: [] }))
    const entry = entryForArtifact(info, incident.artifact)
    let resolved = null
    try { resolved = await loadRecord(root, 'resolved', incidentId) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const grants = await grantsForIncident(root, incidentId)
    rows.push({
      incidentId,
      channel: deployment.channel,
      entry: entry?.entry ?? null,
      entryKind: entry ? entryKind(entry) : 'unknown',
      artifact: incident.artifact,
      dutyState: dutyStateOf(resolved, grants),
      completed: Boolean(resolved),
      handoverQualifications: grants.map((g) => ({ grantId: g.grantId, route: g.route, status: g.status })),
    })
  }
  rows.sort((a, b) => a.incidentId.localeCompare(b.incidentId))
  return { ok: true, root, incidents: rows }
}

// ---- 凭据核验：凭实发凭据核回简报原号 ----

export async function verifyCredential(root, credentialRef, options = {}) {
  const actor = defaultActor(options)
  if (!credentialRef) fail('需要实发凭据：令牌 hc1.<凭据号>.<密钥>、凭据编号或凭据 JSON 文件路径')
  const key = await signingKey(root)
  let receipt = null

  if (credentialRef.startsWith('hc1.')) {
    const parts = credentialRef.split('.')
    if (parts.length !== 3) fail('凭据令牌格式无效')
    const [, credentialId, secret] = parts
    if (!GRANT_ID_PATTERN.test(credentialId) || !/^[a-f0-9]{36}$/.test(secret)) fail('凭据令牌格式无效')
    receipt = await readJsonFile(join(credentialsDir(root), `${credentialId}.json`))
    if (receipt.token !== credentialRef) fail('凭据令牌与档案中实发凭据不一致')
  } else if (credentialRef.endsWith('.json') || credentialRef.includes('/') || credentialRef.includes(sep)) {
    receipt = await readJsonFile(resolve(credentialRef))
  } else {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(credentialRef)) fail('凭据编号无效')
    receipt = await readJsonFile(join(credentialsDir(root), `${credentialRef}.json`))
  }

  if (!receipt || receipt.format !== 1 || receipt.kind !== 'briefing-location-credential') {
    fail('不是本值班档案出具的简报定位凭据')
  }
  const { authenticator, ...body } = receipt
  if (!authenticator || !safeEqualHex(sign(key, body), authenticator)) {
    fail('凭据签名校验失败：凭据可能被改写或并非本档案实发')
  }
  let delivery
  try {
    delivery = await readJsonFile(join(deliveriesDir(root), `${receipt.deliveryId}.json`))
  } catch (error) {
    if (error.code === 'ENOENT') fail('凭据对应的已出具定位结果档案缺失，无法核回原号')
    throw error
  }
  if (delivery.credentialId !== receipt.credentialId || delivery.resultDigest !== receipt.resultDigest) {
    fail('凭据与已出具的定位结果不匹配')
  }
  let grant = null
  try { grant = await loadGrantById(root, receipt.grantId) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const issuedAt = new Date(receipt.issuedAt).getTime()
  const withdrawnAt = grant?.withdrawnAt ? new Date(grant.withdrawnAt).getTime() : null
  await appendEvent(root, {
    type: 'credential-verified', credentialId: receipt.credentialId,
    incidentId: receipt.incidentId, grantId: receipt.grantId, actor,
  })
  return {
    ok: true,
    verified: true,
    credentialId: receipt.credentialId,
    incidentId: receipt.incidentId,
    originalNumber: receipt.originalNumber ?? receipt.incidentId,
    grantId: receipt.grantId,
    route: receipt.route,
    phase: receipt.phase,
    entry: receipt.entry,
    artifact: receipt.artifact,
    position: receipt.position,
    resultDigest: receipt.resultDigest,
    issuedBy: receipt.issuedBy,
    issuedTo: receipt.issuedTo,
    issuedAt: receipt.issuedAt,
    verifiedBy: actor,
    grantStatus: grant?.status ?? null,
    withdrawnAfterIssue: Boolean(withdrawnAt && withdrawnAt >= issuedAt),
    // 撤回不溯及已出具凭据：仍可核回原号与位置
    credentialStillValid: true,
  }
}

// ---- 查验人/角色名册 ----

export async function manageRoster(root, subcommand, actor, roles = []) {
  const file = join(handoverRoot(root), 'roster.json')
  const roster = await readRoster(root)
  if (subcommand === 'list' || !subcommand) {
    return { ok: true, roster: roster.actors }
  }
  if (subcommand === 'add') {
    if (!actor) fail('名册登记需要账号')
    if (!Array.isArray(roles) || !roles.length) fail('名册登记需要至少一个角色')
    const normalized = roles.map(normalizeRole)
    const current = new Set(roster.actors[actor]?.roles ?? [])
    for (const role of normalized) current.add(role)
    roster.actors[actor] = { roles: [...current].sort(), updatedAt: nowIso() }
    await writeJsonAtomic(file, roster)
    await appendEvent(root, { type: 'roster-add', actor, roles: normalized })
    return { ok: true, actor, roster: roster.actors[actor] }
  }
  if (subcommand === 'remove') {
    if (!actor) fail('名册移除需要账号')
    if (Array.isArray(roles) && roles.length) {
      const normalized = new Set(roles.map(normalizeRole))
      roster.actors[actor]?.roles && (roster.actors[actor].roles = roster.actors[actor].roles.filter((r) => !normalized.has(r)))
      if (roster.actors[actor]?.roles.length === 0) delete roster.actors[actor]
    } else {
      delete roster.actors[actor]
    }
    await writeJsonAtomic(file, roster)
    await appendEvent(root, { type: 'roster-remove', actor, roles: roles ?? [] })
    return { ok: true, roster: roster.actors }
  }
  fail(`名册动作无效：${subcommand}（可用 add/list/remove）`)
}

// ---- 参数解析与 CLI 分发（release-set.mjs 与 handover.mjs 共用）----

const VALUE_FLAGS = new Set([
  'as', 'actor', 'user', 'account', 'name', 'operator', 'by', 'route', 'kind', 'type',
  'grant', 'grantId', 'grant-id', 'id',
  'original', 'orig', 'duty', 'successor', 'next', 'supervisor', 'manager',
  'reason', 'note', 'role', 'entry',
])

export function parseHandoverArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      const rawKey = eq >= 0 ? body.slice(0, eq) : body
      const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (eq >= 0) {
        flags[key] = body.slice(eq + 1)
      } else if (VALUE_FLAGS.has(rawKey) || VALUE_FLAGS.has(key)) {
        flags[key] = argv[i + 1]
        i += 1
      } else {
        flags[key] = true
      }
    } else if (/^-[a-zA-Z]$/.test(token)) {
      const short = { a: 'as', r: 'route', g: 'grant' }[token[1]]
      if (short) {
        flags[short] = argv[i + 1]
        i += 1
      } else {
        positionals.push(token)
      }
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

const ACTION_ALIASES = new Map([
  ['ho-grant', 'grant'], ['handover-grant', 'grant'], ['handover-create', 'grant'],
  ['create-handover', 'grant'], ['grant', 'grant'], ['create', 'grant'], ['register', 'grant'], ['register-handover', 'grant'], ['handover-add', 'grant'],
  ['transfer-grant', 'grant'], ['handoff-grant', 'grant'], ['shift-grant', 'grant'],
  ['交班登记', 'grant'], ['登记交班', 'grant'], ['受控交班', 'grant'],
  ['ho-start', 'start'], ['handover-start', 'start'], ['start', 'start'], ['begin', 'start'],
  ['start-handling', 'start'], ['start-locating', 'start'], ['开始定位', 'start'], ['办理', 'start'],
  ['ho-open', 'open'], ['handover-open', 'open'], ['handover-show', 'open'], ['handover-view', 'open'],
  ['open', 'open'], ['show', 'open'], ['view', 'open'], ['inspect', 'open'], ['get', 'open'], ['ho-show', 'open'], ['status', 'open'],
  ['reopen', 'open'], ['open-original', 'open'], ['打开原号', 'open'], ['查看原号', 'open'], ['重新打开', 'open'],
  ['ho-approve', 'approve'], ['handover-approve', 'approve'], ['approve', 'approve'],
  ['sign', 'approve'], ['countersign', 'approve'], ['co-sign', 'approve'], ['joint-approve', 'approve'], ['核准', 'approve'],
  ['核准交付', 'approve'], ['联合复核', 'approve'],
  ['ho-deliver', 'deliver'], ['handover-deliver', 'deliver'], ['deliver', 'deliver'], ['issue', 'deliver'],
  ['deliver-position', 'deliver'], ['issue-position', 'deliver'], ['complete-delegate', 'deliver'], ['独立办结', 'deliver'], ['交付位置', 'deliver'],
  ['ho-withdraw', 'withdraw'], ['handover-withdraw', 'withdraw'], ['withdraw', 'withdraw'],
  ['revoke', 'withdraw'], ['cancel', 'withdraw'], ['abort', 'withdraw'], ['withdraw-handover', 'withdraw'],
  ['撤回', 'withdraw'], ['撤回交班', 'withdraw'], ['撤下委派', 'withdraw'],
  ['ho-takeback', 'takeback'], ['handover-takeback', 'takeback'], ['takeback', 'takeback'],
  ['reclaim', 'takeback'], ['take-back', 'takeback'], ['take-back-ticket', 'takeback'],
  ['原岗接回', 'takeback'], ['接回', 'takeback'],
  ['ho-confirm', 'confirm'], ['handover-confirm', 'confirm'], ['confirm', 'confirm'],
  ['reconfirm', 'confirm'], ['confirm-delivery', 'confirm'], ['重新确认', 'confirm'], ['确认交付', 'confirm'],
  ['ho-verify', 'verify'], ['handover-verify', 'verify'], ['verify-credential', 'verify'],
  ['check-credential', 'verify'], ['credential-verify', 'verify'], ['verify-cred', 'verify'],
  ['check-receipt', 'verify'], ['check', 'verify'], ['核验凭据', 'verify'], ['核回凭据', 'verify'], ['凭据核验', 'verify'],
  ['ho-list', 'list'], ['handover-list', 'list'], ['list-handovers', 'list'], ['board', 'list'],
  ['list', 'list'], ['duty-board', 'list'], ['值班总览', 'list'], ['两张故障', 'list'], ['列表', 'list'],
  ['ho-roster', 'roster'], ['handover-roster', 'roster'], ['roster', 'roster'], ['名册', 'roster'], ['授权查验人', 'roster'],
])

// 这些顶层动作本身是“命名空间”，后随子命令（如 `handover grant ...`）。
export const NAMESPACE_ACTIONS = new Set(['handover', 'ho', 'transfer', 'handoff', 'jiaoban', '交班'])

export const HANDOVER_ACTION_NAMES = new Set(ACTION_ALIASES.keys())

// 命名空间子命令（`handover <子命令>` / `handover.mjs <动作>`）额外接受规范动作名，
// 包括 verify——但裸 `verify` 不作为 release-set 顶层别名，以免覆盖既有 release verify。
const CANONICAL_ACTIONS = ['grant', 'start', 'open', 'approve', 'deliver', 'withdraw', 'takeback', 'confirm', 'verify', 'list', 'roster']
const SUBCOMMAND_ALIASES = new Map([...ACTION_ALIASES, ...CANONICAL_ACTIONS.map((name) => [name, name])])

function optionsFromFlags(flags) {
  return {
    actor: flags.as ?? flags.actor ?? flags.user ?? flags.account ?? flags.name ?? flags.operator ?? flags.by,
    route: flags.route ?? flags.kind ?? flags.type,
    grantId: flags.grantId ?? flags.grant,
    originalActor: flags.originalActor ?? flags.original ?? flags.orig ?? flags.duty,
    successorActor: flags.successorActor ?? flags.successor ?? flags.next,
    supervisorActor: flags.supervisorActor ?? flags.supervisor ?? flags.manager,
    reason: flags.reason ?? flags.note,
  }
}

// 供 release-set.mjs 调用：action 可能是别名，argv 为去掉 action 后的参数。
export async function handoverCommand(action, argv) {
  let canonical = SUBCOMMAND_ALIASES.get(action)
  let rest = argv
  // 支持 `release-set.mjs handover <子命令> ...` 等命名空间形式。
  if (NAMESPACE_ACTIONS.has(action) && argv.length) {
    canonical = SUBCOMMAND_ALIASES.get(argv[0])
    rest = argv.slice(1)
  }
  if (!canonical) throw new HandoverError(`未知的受控交班动作：${action}`)
  const { positionals, flags } = parseHandoverArgs(rest)
  const options = optionsFromFlags(flags)
  // 容错：部分驱动把账号作为第三个位置参数（<root> <编号> <账号>）传入。
  if (['start', 'open', 'approve', 'deliver', 'withdraw', 'takeback', 'confirm', 'verify'].includes(canonical)
      && options.actor === undefined && positionals[2] && !String(positionals[2]).startsWith('--')) {
    options.actor = positionals[2]
  }

  if (canonical === 'grant') {
    const [root, incidentId, positionalRoute] = positionals
    const route = options.route ?? positionalRoute
    if (!root || !incidentId || !route) fail('用法：ho-grant <值班档案目录> <简报原号> [joint|delegate] --route joint|delegate --as <账号> --successor <继任者> [--original <原值班人>] [--supervisor <主管>] [--grant <资格号>]')
    return await createHandoverGrant(root, incidentId, route, options)
  }
  if (canonical === 'start') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-start <值班档案目录> <资格编号|简报原号> --as <账号> [--route joint|delegate]')
    return await startHandling(root, ref, options)
  }
  if (canonical === 'open') {
    const [root, incidentId] = positionals
    if (!root || !incidentId) fail('用法：ho-open <值班档案目录> <故障原号> [--as <账号>]')
    return await openIncident(root, incidentId, options)
  }
  if (canonical === 'approve') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-approve <值班档案目录> <joint资格编号|简报原号> --as <原值班人>')
    return await approveJointDelivery(root, ref, options)
  }
  if (canonical === 'deliver') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-deliver <值班档案目录> <delegate资格编号|简报原号> --as <继任者>')
    return await deliverDelegatedPosition(root, ref, options)
  }
  if (canonical === 'withdraw') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-withdraw <值班档案目录> <资格编号|简报原号> --as <撤回窗口账号> [--reason 原因]')
    return await withdrawHandover(root, ref, options)
  }
  if (canonical === 'takeback') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-takeback <值班档案目录> <delegate资格编号|简报原号> --as <原值班人>')
    return await takeBackDelegation(root, ref, options)
  }
  if (canonical === 'confirm') {
    const [root, ref] = positionals
    if (!root || !ref) fail('用法：ho-confirm <值班档案目录> <delegate资格编号|简报原号> --as <原值班人>')
    return await confirmOriginalDelivery(root, ref, options)
  }
  if (canonical === 'verify') {
    const [root, credentialRef] = positionals
    if (!root || !credentialRef) fail('用法：ho-verify <值班档案目录> <凭据令牌|凭据编号|凭据JSON路径> [--as <查验人>]')
    return await verifyCredential(root, credentialRef, options)
  }
  if (canonical === 'list') {
    const [root] = positionals
    if (!root) fail('用法：ho-list <值班档案目录>')
    return await listDutyBoard(root)
  }
  if (canonical === 'roster') {
    const [root, subcommand, actor, ...roles] = positionals
    if (!root) fail('用法：ho-roster <值班档案目录> add|list|remove <账号> [角色...]')
    return await manageRoster(root, subcommand ?? 'list', actor, roles)
  }
  fail(`未实现的动作：${canonical}`)
}

// 允许直接 `node scripts/handover.mjs <action> ...` 作为独立入口。
const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  const [action, ...argv] = process.argv.slice(2)
  handoverCommand(action, argv)
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    })
}
