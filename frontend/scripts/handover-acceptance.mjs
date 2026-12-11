#!/usr/bin/env node
// 现场简报故障“受控交班”端到端验收脚本。
//
// 用同一次真实生产构建（INTERNAL_DEBUG=1，带私有映射）打出 R1 交接包，
// 工作台（index.html）与现场简报（desk.html）各报一单：工作台办结，
// 简报原号同时登记 joint（联合复核）与 delegate（主管委派）两种交班资格，
// 然后按任务叙述逐拍验证：办理中可见、撤回停止交付、接班人不能代签、
// 委派接回与原岗重新确认、撤回前已发凭据仍可核回原号、工作台权限隔离、
// 旧资格不能补发/改写、公开构建两个入口在服且不含定位资料。
//
// 运行：node scripts/handover-acceptance.mjs   （或 npm run handover:check）
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SourceMap } from 'node:module'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const RELEASE_CLI = join(REPO, 'scripts', 'release-set.mjs')
const HANDOVER_CLI = join(REPO, 'scripts', 'handover.mjs')
const VITE_BIN = join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')

const ROLES = {
  duty: 'duty',          // 原值班人（仍持原岗权限）
  supervisor: 'supervisor', // 主管
  successor: 'successor',   // 继任者（从未获准查工作台位置）
  checker: 'checker',       // 授权查验人
}

const failures = []
let checks = 0
function check(name, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push({ name, detail })
    console.error(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`)
  }
}
function section(title) {
  console.log(`\n=== ${title} ===`)
}

function runCli(args, { cli = RELEASE_CLI, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function cliJson(args, opts) {
  const run = runCli(args, opts)
  if (run.code !== 0) {
    throw new Error(`命令失败：node ${args.join(' ')}\n${run.stderr.trim() || run.stdout.trim()}`)
  }
  try {
    return JSON.parse(run.stdout)
  } catch (error) {
    throw new Error(`命令输出不是 JSON：node ${args.join(' ')}\n${run.stdout.slice(0, 500)}`)
  }
}

function expectFailure(name, args, messagePattern, opts) {
  const run = runCli(args, opts)
  const ok = run.code !== 0 && (!messagePattern || messagePattern.test(run.stderr))
  check(name, ok, run.code === 0 ? '命令意外成功' : `输出：${run.stderr.trim().slice(0, 160)}`)
  return run
}

async function buildDebugDist() {
  const build = spawnSync(process.execPath, [VITE_BIN, 'build'], {
    cwd: REPO,
    env: { ...process.env, INTERNAL_DEBUG: '1' },
    encoding: 'utf8',
  })
  if (build.status !== 0) {
    console.error(build.stdout, build.stderr)
    throw new Error('带调试映射的生产构建失败')
  }
}

// 在真实 sourcemap 里挑一个确实能映回源码的 1 基行列。
async function pickPosition(releaseDir, artifactPattern, sourceSuffix) {
  const manifest = JSON.parse(await readFile(join(releaseDir, 'release.json'), 'utf8'))
  const artifact = Object.keys(manifest.maps).find((path) => artifactPattern.test(path))
  if (!artifact) throw new Error(`找不到映射产物：${artifactPattern}`)
  const map = JSON.parse(await readFile(join(releaseDir, 'private', manifest.maps[artifact].path), 'utf8'))
  const sm = new SourceMap(map)
  const script = await readFile(join(releaseDir, 'public', artifact), 'utf8')
  const lines = script.split(/\r?\n/)
  for (let line = 1; line <= lines.length; line += 1) {
    const text = lines[line - 1] ?? ''
    for (let column = 1; column <= text.length; column += 1) {
      const origin = sm.findOrigin(line, column)
      if (origin?.fileName && origin.fileName.replace(/^\.\.[/\\]/g, '').includes(sourceSuffix)) {
        return { artifact, line, column, origin }
      }
    }
  }
  throw new Error(`未能为 ${artifact} 找到映向 ${sourceSuffix} 的位置`)
}

async function listFilesRecursive(directory, prefix = '') {
  const out = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...await listFilesRecursive(join(directory, entry.name), rel))
    else out.push(rel)
  }
  return out
}

function serveStatic(directory) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json' }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      let pathname = decodeURIComponent(url.pathname)
      if (pathname === '/') pathname = '/index.html'
      const filePath = normalize(join(directory, pathname))
      if (!filePath.startsWith(resolve(directory) + sep)) {
        res.writeHead(403); res.end('forbidden'); return
      }
      const bytes = await readFile(filePath)
      res.writeHead(200, { 'content-type': types[extname(filePath)] ?? 'application/octet-stream' })
      res.end(bytes)
    } catch {
      res.writeHead(404); res.end('not found')
    }
  })
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => resolveServer({
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }))
  })
}

async function main() {
  const lab = await mkdtemp(join(tmpdir(), 'handover-accept-'))
  console.log(`验收实验室：${lab}`)
  const release = join(lab, 'R1')
  const mainRoot = join(lab, 'main', 'duty-archive')
  const round2Root = join(lab, 'round2', 'duty-archive')

  section('0. 同次发布：构建并打包工作台+简报，各报一单')
  await buildDebugDist()
  const packed = cliJson(['pack', 'R1', join(REPO, 'dist'), release])
  check('R1 打包成功（两个公开入口、私有映射入 private/）', packed.version === 'R1' && packed.privateMaps >= 2, JSON.stringify(packed))

  const briefPos = await pickPosition(release, /^assets\/desk-.*\.js$/, 'bulletin.js')
  const wbPos = await pickPosition(release, /^assets\/app-.*\.js$/, 'main.ts')
  console.log(`  简报坐标：${briefPos.artifact} ${briefPos.line}:${briefPos.column} -> ${briefPos.origin.fileName}`)
  console.log(`  工作台坐标：${wbPos.artifact} ${wbPos.line}:${wbPos.column} -> ${wbPos.origin.fileName}`)
  check('简报坐标属于 desk 简报产物（bulletin.js/desk.js）', /desk-.*\.js$/.test(briefPos.artifact))
  check('工作台坐标属于 app 工作台产物', /app-.*\.js$/.test(wbPos.artifact))

  // 同一交接包、两个渠道的独立部署回执。
  cliJson(['deploy', mainRoot, 'dep-wb', 'workbench', release])
  cliJson(['deploy', mainRoot, 'dep-br', 'bulletin', release])
  cliJson(['report', mainRoot, 'INC-WB', 'dep-wb', wbPos.artifact, String(wbPos.line), String(wbPos.column)])
  cliJson(['report', mainRoot, 'INC-BR', 'dep-br', briefPos.artifact, String(briefPos.line), String(briefPos.column)])
  const wbResolved = cliJson(['resolve', mainRoot, 'INC-WB'])
  check('工作台故障已办结（resolve 保存源码定位）', wbResolved.incidentId === 'INC-WB' && /main\.ts$/.test(wbResolved.original.fileName), wbResolved.original?.fileName)
  const board0 = cliJson(['ho-list', mainRoot])
  const wbRow0 = board0.incidents.find((r) => r.incidentId === 'INC-WB')
  const brRow0 = board0.incidents.find((r) => r.incidentId === 'INC-BR')
  check('值班总览：工作台已办结', wbRow0?.completed === true && wbRow0.dutyState === '已办结')
  check('值班总览：简报仍在交班（未办结）', brRow0?.completed === false && /交班/.test(brRow0.dutyState), brRow0?.dutyState)

  cliJson(['roster', mainRoot, 'add', ROLES.checker, 'verifier'])

  section('1. 同一简报原号登记两种交班资格')
  const joint = cliJson(['ho-grant', mainRoot, 'INC-BR', 'joint', '--as', ROLES.duty, '--successor', ROLES.successor])
  const delegate = cliJson(['ho-grant', mainRoot, 'INC-BR', 'delegate', '--as', ROLES.supervisor, '--original', ROLES.duty, '--successor', ROLES.successor])
  check('联合资格 HG-...-joint-1 生效且只绑定简报 desk.html', joint.grantId === 'HG-INC-BR-joint-1' && joint.scope.entry === 'desk.html' && joint.scope.artifact === briefPos.artifact)
  check('委派资格 HG-...-delegate-1 生效，主管/原岗/继任者齐备', delegate.grantId === 'HG-INC-BR-delegate-1' && delegate.supervisorActor === 'supervisor' && delegate.originalActor === 'duty' && delegate.successorActor === 'successor')
  check('同一原号同时列出两种资格（委派登记后可见两份）', joint.qualifications.length === 1 && delegate.qualifications.length === 2, `joint=${joint.qualifications.length} delegate=${delegate.qualifications.length}`)
  check('继任者未被授予工作台范围（资格 scope 只有简报脚本）', JSON.stringify(joint.scope).includes('desk-') && !JSON.stringify(joint.scope).includes('app-'))

  section('2. 联合路线：经办开始定位 → 值班端“办理中” → 接班人不能代签 → 原岗核准交出')
  const startedJoint = cliJson(['ho-start', mainRoot, joint.grantId, '--as', ROLES.successor])
  check('继任者从简报原号发起办理，返回办理中', startedJoint.status === 'in_progress' && startedJoint.dutyState === '办理中')
  const openDutyDuring = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.duty])
  check('值班端打开原号可见“办理中”', openDutyDuring.dutyState === '办理中', openDutyDuring.dutyState)
  const openSuccDuring = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.successor])
  check('继任者分别打开原号成功且看到同一办理状态', openSuccDuring.ok && openSuccDuring.dutyState === '办理中')
  expectFailure('接班人代签联合核准被拒绝', ['ho-approve', mainRoot, joint.grantId, '--as', ROLES.successor], /不能代签/)
  const jointDelivery = cliJson(['ho-approve', mainRoot, joint.grantId, '--as', ROLES.duty])
  check('仍有原岗权限的原值班人核准并交出简报位置', jointDelivery.status === 'delivered' && jointDelivery.issuedBy === 'duty' && jointDelivery.issuedTo === 'successor')
  check('交付位置正是该简报单所需的私有源码坐标', jointDelivery.position.artifact === briefPos.artifact && jointDelivery.position.original.fileName === briefPos.origin.fileName && jointDelivery.position.original.lineNumber === briefPos.origin.lineNumber)
  check('受控交付不产生值班端办结提示', jointDelivery.dutyCompletion === false && jointDelivery.completionNotice === false)
  const jointVerify = cliJson(['ho-verify', mainRoot, jointDelivery.credentialToken, '--as', ROLES.checker])
  check('授权查验人凭联合路线实发凭据核回简报原号', jointVerify.verified && jointVerify.incidentId === 'INC-BR' && jointVerify.route === 'joint' && jointVerify.originalNumber === 'INC-BR')
  const jointVerifyBySucc = cliJson(['ho-verify', mainRoot, jointDelivery.credentialId, '--as', ROLES.successor])
  check('继任者只核回凭据（凭据号方式）', jointVerifyBySucc.verified && jointVerifyBySucc.incidentId === 'INC-BR')
  const openDutyAfter = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.duty])
  const openSuccAfter = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.successor])
  check('原值班人打开原号可见已交付位置', openDutyAfter.dutyState.includes('已交付') && openDutyAfter.handoverGrants.some((g) => g.grantId === joint.grantId && g.deliveries[0]?.position))
  check('继任者打开原号可见自己获交付的位置（权限投影）', openSuccAfter.handoverGrants.some((g) => g.grantId === joint.grantId && g.deliveries[0]?.position?.original))
  check('值班端仍未收到简报办结（无 resolved/INC-BR）', openDutyAfter.completionNotice === false && openDutyAfter.resolved === null)

  section('3. 委派路线：办理中撤回 → 未出具位置停止交付 → 原岗接回并重新确认')
  const startedDelegate = cliJson(['ho-start', mainRoot, delegate.grantId, '--as', ROLES.successor])
  check('继任者凭有效委派开始办理', startedDelegate.dutyState === '办理中')
  const openBeforeWithdrawSucc = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.successor])
  const delegateViewBefore = openBeforeWithdrawSucc.handoverGrants.find((g) => g.grantId === delegate.grantId)
  check('撤回前值班端可见办理中，且继任者视角有 deliver 动作', openBeforeWithdrawSucc.dutyState === '办理中' && delegateViewBefore.status === 'in_progress' && delegateViewBefore.actions.deliver === true)
  // 另一窗口（独立进程）撤回临时交班/撤下委派。
  const withdrawn = cliJson(['ho-withdraw', mainRoot, delegate.grantId, '--as', ROLES.supervisor, '--reason', '本班撤下委派'])
  check('主管在另一窗口撤下委派', withdrawn.status === 'withdrawn' && withdrawn.deliveryStopped === true && withdrawn.deliveriesIssuedBeforeWithdrawal === 0)
  const openAfterWithdraw = cliJson(['ho-open', mainRoot, 'INC-BR', '--as', ROLES.successor])
  const delegateViewAfter = openAfterWithdraw.handoverGrants.find((g) => g.grantId === delegate.grantId)
  check('继任者重新打开原号看到资格已撤回、deliver 动作关闭', delegateViewAfter.status === 'withdrawn' && delegateViewAfter.actions.deliver === false)
  expectFailure('撤回后继任者交付被停止（旧资格不能补发）', ['ho-deliver', mainRoot, delegate.grantId, '--as', ROLES.successor], /撤回|停止交付|旧的交班资格/)
  expectFailure('撤回后继任者不能自行接回', ['ho-takeback', mainRoot, delegate.grantId, '--as', ROLES.successor], /原值班岗/)
  const takeback = cliJson(['ho-takeback', mainRoot, delegate.grantId, '--as', ROLES.duty])
  check('原岗接回这一单', takeback.status === 'taken_back' && takeback.takenBackBy === 'duty')
  expectFailure('接回后继任者此前发起的办理仍不能交出位置', ['ho-deliver', mainRoot, delegate.grantId, '--as', ROLES.successor], /接回|重新确认/)
  expectFailure('接回状态下继任者不能代行确认', ['ho-confirm', mainRoot, delegate.grantId, '--as', ROLES.successor], /原值班岗/)
  const reconfirmed = cliJson(['ho-confirm', mainRoot, delegate.grantId, '--as', ROLES.duty])
  check('原岗重新确认本次交付并交出位置', reconfirmed.status === 'delivered' && reconfirmed.issuedBy === 'duty' && reconfirmed.credential.phase === 'delegate-original-reconfirm')
  const delegateVerify = cliJson(['ho-verify', mainRoot, reconfirmed.credentialToken, '--as', ROLES.checker])
  check('委派接回后由原岗确认的凭据可核回简报原号', delegateVerify.verified && delegateVerify.route === 'delegate' && delegateVerify.incidentId === 'INC-BR')
  // 继任者最初的 running attempt 必须已被中止，且没有留下它的交付。
  const grantOnDisk = JSON.parse(await readFile(join(mainRoot, 'handover', 'grants', `${delegate.grantId}.json`), 'utf8'))
  check('继任者发起的 attempt 已随撤回中止，交付只来自原岗重新确认',
    grantOnDisk.attempts.some((a) => a.state === 'aborted') &&
    grantOnDisk.deliveries.length === 1 && grantOnDisk.deliveries[0].by === 'duty')

  section('3b. 联合路线撤回交错：撤回继任临时窗口后，原岗仍可核准交出，接班人不能代签')
  const jwRoot = join(lab, 'case-joint-withdraw', 'duty-archive')
  cliJson(['deploy', jwRoot, 'dep-wb', 'workbench', release])
  cliJson(['deploy', jwRoot, 'dep-br', 'bulletin', release])
  cliJson(['report', jwRoot, 'INC-WB', 'dep-wb', wbPos.artifact, String(wbPos.line), String(wbPos.column)])
  cliJson(['report', jwRoot, 'INC-BR', 'dep-br', briefPos.artifact, String(briefPos.line), String(briefPos.column)])
  cliJson(['resolve', jwRoot, 'INC-WB'])
  cliJson(['roster', jwRoot, 'add', ROLES.checker, 'verifier'])
  const jw = cliJson(['ho-grant', jwRoot, 'INC-BR', 'joint', '--as', ROLES.duty, '--original', ROLES.duty, '--successor', ROLES.successor])
  cliJson(['ho-start', jwRoot, jw.grantId, '--as', ROLES.successor])
  const jwOpenRunning = cliJson(['ho-open', jwRoot, 'INC-BR', '--as', ROLES.duty])
  check('联合单办理中在值班端可见', jwOpenRunning.dutyState === '办理中', jwOpenRunning.dutyState)
  const jwWithdrawn = cliJson(['ho-withdraw', jwRoot, jw.grantId, '--as', ROLES.supervisor, '--reason', '另一窗口撤回临时交班'])
  check('另一窗口撤回联合临时交班但不锁死原岗核准权', jwWithdrawn.temporaryWithdrawn === true && jwWithdrawn.originalApprovalStillAllowed === true, JSON.stringify(jwWithdrawn))
  const jwOpenAfter = cliJson(['ho-open', jwRoot, 'INC-BR', '--as', ROLES.successor])
  const jwGrantView = jwOpenAfter.handoverGrants[0]
  check('继任者重开原号看到临时窗口已撤回且 start 动作关闭', Boolean(jwGrantView.temporaryWithdrawnAt) && jwGrantView.actions.start === false)
  expectFailure('撤回后继任者不能重新发起办理', ['ho-start', jwRoot, jw.grantId, '--as', ROLES.successor], /临时办理窗口已撤回/)
  expectFailure('撤回后继任者仍不能代签联合核准', ['ho-approve', jwRoot, jw.grantId, '--as', ROLES.successor], /不能代签/)
  const jwDelivery = cliJson(['ho-approve', jwRoot, jw.grantId, '--as', ROLES.duty])
  check('联合路线由仍有原岗权限的人核准并交出位置', jwDelivery.status === 'delivered' && jwDelivery.issuedBy === 'duty' && jwDelivery.position.original.fileName.includes('bulletin.js'))
  const jwVerify = cliJson(['ho-verify', jwRoot, jwDelivery.credentialToken, '--as', ROLES.checker])
  check('该联合凭据可核回简报原号', jwVerify.verified && jwVerify.incidentId === 'INC-BR' && jwVerify.route === 'joint')
  const jwOnDisk = JSON.parse(await readFile(join(jwRoot, 'handover', 'grants', `${jw.grantId}.json`), 'utf8'))
  check('撤回时在途 attempt 已中止，交付仅一份且来自原岗', jwOnDisk.attempts.some((a) => a.state === 'aborted') && jwOnDisk.deliveries.length === 1 && jwOnDisk.deliveries[0].by === 'duty')

  section('4. 再做一次：撤回前已领到真实凭据，值班端无办结提示；撤回后重开两张故障')
  const round2 = join(lab, 'round2', 'duty-archive')
  cliJson(['deploy', round2, 'dep-wb', 'workbench', release])
  cliJson(['deploy', round2, 'dep-br', 'bulletin', release])
  cliJson(['report', round2, 'INC-WB', 'dep-wb', wbPos.artifact, String(wbPos.line), String(wbPos.column)])
  cliJson(['report', round2, 'INC-BR', 'dep-br', briefPos.artifact, String(briefPos.line), String(briefPos.column)])
  cliJson(['resolve', round2, 'INC-WB'])
  cliJson(['roster', round2, 'add', ROLES.checker, 'verifier'])
  const d2 = cliJson(['ho-grant', round2, 'INC-BR', 'delegate', '--as', ROLES.supervisor, '--original', ROLES.duty, '--successor', ROLES.successor])
  cliJson(['ho-start', round2, d2.grantId, '--as', ROLES.successor])
  const earlyDelivery = cliJson(['ho-deliver', round2, d2.grantId, '--as', ROLES.successor])
  check('撤回前继任者用有权账号领到一份实际定位凭据', earlyDelivery.credentialToken.startsWith('hc1.') && earlyDelivery.position.original.fileName.includes('bulletin.js'))
  const openBeforeR2Withdraw = cliJson(['ho-open', round2, 'INC-BR', '--as', ROLES.duty])
  check('凭据已出具但值班端未收到办结提示', openBeforeR2Withdraw.completionNotice === false && openBeforeR2Withdraw.resolved === null)
  check('档案中不存在简报 resolved 记录', await (async () => {
    try { await readFile(join(round2, 'resolved', 'INC-BR.json')); return false } catch { return true }
  })())
  const credentialFile = join(lab, 'round2', 'successor-credential.json')
  await writeFile(credentialFile, JSON.stringify(earlyDelivery.credential, null, 2))
  const deliveryHashBefore = (await readFile(join(round2, 'handover', 'deliveries', `${earlyDelivery.deliveryId}.json`))).toString('utf8')
  const credHashBefore = (await readFile(join(round2, 'handover', 'credentials', `${earlyDelivery.credentialId}.json`))).toString('utf8')

  cliJson(['ho-withdraw', round2, d2.grantId, '--as', ROLES.supervisor, '--reason', '撤回临时委派'])
  // 撤回后重新打开两张故障（原值班窗口）。
  const openWb = cliJson(['ho-open', round2, 'INC-WB', '--as', ROLES.duty])
  const openBr = cliJson(['ho-open', round2, 'INC-BR', '--as', ROLES.duty])
  const boardR2 = cliJson(['ho-list', round2])
  check('撤回后原值班人可重新打开工作台故障（仍办结）', openWb.incident.id === 'INC-WB' && openWb.dutyState === '已办结' && openWb.resolved?.original?.fileName)
  check('撤回后原值班人可重新打开简报原号', openBr.incident.id === 'INC-BR' && openBr.handoverGrants[0].status === 'withdrawn')
  check('总览仍同时列出两张故障且状态各自正确', boardR2.incidents.length === 2 && boardR2.incidents.some((r) => r.incidentId === 'INC-WB' && r.completed) && boardR2.incidents.some((r) => r.incidentId === 'INC-BR' && !r.completed))

  section('5. 授权查验人凭实发凭据核回原号；工作台仍只对原权限开放')
  const verifiedAfter = cliJson(['ho-verify', round2, earlyDelivery.credentialToken, '--as', ROLES.checker])
  check('撤回后实发凭据仍可核回简报原号与位置', verifiedAfter.verified && verifiedAfter.incidentId === 'INC-BR' && verifiedAfter.position.artifact === briefPos.artifact)
  check('核验结果标明资格在出具之后被撤回（不溯及已发凭据）', verifiedAfter.withdrawnAfterIssue === true && verifiedAfter.grantStatus === 'withdrawn')
  const verifiedFromFile = cliJson(['ho-verify', round2, credentialFile, '--as', ROLES.checker])
  check('查验人凭接班人转交的凭据 JSON 文件核回原号', verifiedFromFile.verified && verifiedFromFile.credentialId === earlyDelivery.credentialId)
  expectFailure('继任者打开工作台故障被拒', ['ho-open', round2, 'INC-WB', '--as', ROLES.successor], /工作台.*原值班权限|从未获准查工作台位置/)
  expectFailure('继任者不能对工作台故障登记交班', ['ho-grant', round2, 'INC-WB', 'joint', '--as', ROLES.successor, '--successor', ROLES.successor], /只面向现场简报/)
  expectFailure('继任者不能从工作台原号发起办理', ['ho-start', round2, 'INC-WB', '--as', ROLES.successor], /没有.*交班资格|不是该交班资格/)
  // 原权限路径保持可用：旧的整包 trace/resolve 仍是原值班岗的工具。
  const wbTrace = cliJson(['trace', release, wbPos.artifact, String(wbPos.line), String(wbPos.column)])
  check('原值班权限仍可经发布交接目录 trace 工作台位置', /main\.ts$/.test(wbTrace.original.fileName))
  const wbResolveAgain = cliJson(['resolve', round2, 'INC-WB'])
  check('工作台办结记录重复 resolve 结果不变（不改写）', wbResolveAgain.incidentId === 'INC-WB' && wbResolveAgain.original.lineNumber === wbResolved.original.lineNumber)

  section('6. 旧资格不能补发位置，已出具结果不能改写')
  expectFailure('撤回后用旧委派资格重试交付被拒', ['ho-deliver', round2, d2.grantId, '--as', ROLES.successor], /撤回|旧的交班资格/)
  expectFailure('撤回后用旧资格要求原岗确认也被拒', ['ho-confirm', round2, d2.grantId, '--as', ROLES.duty], /撤回状态|接回/)
  expectFailure('撤回后旧资格重新发起办理也被拒', ['ho-start', round2, d2.grantId, '--as', ROLES.successor], /已撤回/)
  // 专项：round2 已撤回资格上的任何补发都失败；文件内容保持原样。
  const deliveryHashAfter = (await readFile(join(round2, 'handover', 'deliveries', `${earlyDelivery.deliveryId}.json`))).toString('utf8')
  const credHashAfter = (await readFile(join(round2, 'handover', 'credentials', `${earlyDelivery.credentialId}.json`))).toString('utf8')
  check('已出具的定位结果文件未被重试改写', deliveryHashBefore === deliveryHashAfter)
  check('已出具的凭据文件未被重试改写', credHashBefore === credHashAfter)
  const verifiedAgain = cliJson(['ho-verify', round2, earlyDelivery.credentialToken, '--as', ROLES.checker])
  check('重复核验得到同一结果摘要', verifiedAgain.resultDigest === verifiedAfter.resultDigest)
  // 篡改凭据文件必须验签失败。
  const tamperedFile = join(lab, 'round2', 'tampered-credential.json')
  const tampered = JSON.parse((await readFile(credentialFile, 'utf8')))
  tampered.position.original.lineNumber = 999
  await writeFile(tamperedFile, JSON.stringify(tampered))
  expectFailure('篡改后的凭据文件验签失败', ['ho-verify', round2, tamperedFile, '--as', ROLES.checker], /签名校验失败|不匹配/)
  // 新资格才能继续：主管重新委派一单（新资格号），继任者可正常交付。
  const d3 = cliJson(['ho-grant', round2, 'INC-BR', 'delegate', '--grant', 'HG-INC-BR-delegate-renew-1', '--as', ROLES.supervisor, '--original', ROLES.duty, '--successor', ROLES.successor])
  const renewed = cliJson(['ho-deliver', round2, d3.grantId, '--as', ROLES.successor])
  check('旧资格失效后，凭新的交班资格可以继续办理且出具新凭据', d3.grantId === 'HG-INC-BR-delegate-renew-1' && renewed.credentialId !== earlyDelivery.credentialId && renewed.verified !== false)

  section('7. 独立入口与别名可用')
  const viaHandoverCli = runCli(['ho-list', mainRoot], { cli: HANDOVER_CLI })
  check('scripts/handover.mjs 可作为独立入口执行', viaHandoverCli.code === 0 && JSON.parse(viaHandoverCli.stdout).ok === true, viaHandoverCli.stderr)
  const viaAlias = cliJson(['board', mainRoot])
  check('release-set.mjs 支持别名动作 board', viaAlias.incidents?.length === 2)
  const viaEnvActor = runCli(['ho-open', mainRoot, 'INC-BR'], { env: { DUTY_ACTOR: ROLES.duty } })
  check('支持 DUTY_ACTOR 环境变量指定值班账号', viaEnvActor.code === 0 && JSON.parse(viaEnvActor.stdout).viewer === 'duty', viaEnvActor.stderr)

  section('8. 实际公开构建：两个入口在服，公开文件不含调试映射/源码映射引用')
  const publicFiles = await listFilesRecursive(join(release, 'public'))
  check('交接包 public/ 内没有任何 .map 文件', !publicFiles.some((f) => /\.map$/i.test(f)), publicFiles.filter((f) => /map/i.test(f)).join(','))
  const publicScriptHits = []
  for (const file of publicFiles) {
    if (!/\.(html|m?js|css)$/i.test(file)) continue
    const bytes = await readFile(join(release, 'public', file))
    if (/sourceMappingURL\s*=/.test(bytes.toString('utf8'))) publicScriptHits.push(file)
  }
  check('公开产物没有 sourceMappingURL 引用', publicScriptHits.length === 0, publicScriptHits.join(','))
  check('两个入口都在公开目录', publicFiles.includes('index.html') && publicFiles.includes('desk.html'))
  const server = await serveStatic(join(release, 'public'))
  try {
    const [wbPage, brPage, brAsset, mapMissing] = await Promise.all([
      fetch(`${server.base}/`).then(async (r) => ({ status: r.status, text: await r.text() })),
      fetch(`${server.base}/desk.html`).then(async (r) => ({ status: r.status, text: await r.text() })),
      fetch(`${server.base}/${briefPos.artifact}`).then((r) => ({ status: r.status })),
      fetch(`${server.base}/${briefPos.artifact}.map`).then((r) => ({ status: r.status })),
    ])
    check('工作台入口 / (index.html) 在线且为合同审阅编辑台正文', wbPage.status === 200 && wbPage.text.includes('合同审阅编辑台') && wbPage.text.includes('<div id="app">'))
    check('简报入口 /desk.html 在线且保留简报正文区', brPage.status === 200 && brPage.text.includes('现场简报编辑台') && brPage.text.includes('id="published"'))
    check('简报公开脚本可正常获取（正文逻辑在服）', brAsset.status === 200)
    check('公开服务不提供调试映射（.map 返回 404）', mapMissing.status === 404, `status=${mapMissing.status}`)
  } finally {
    await server.close()
  }
  // 不带 INTERNAL_DEBUG 的真实生产构建：dist 本身也不应产出映射。
  const plainEnv = { ...process.env }
  delete plainEnv.INTERNAL_DEBUG
  const plainBuild = spawnSync(process.execPath, [VITE_BIN, 'build'], { cwd: REPO, env: plainEnv, encoding: 'utf8' })
  check('无调试变量的实际生产构建成功', plainBuild.status === 0, plainBuild.stderr.slice(-300))
  const distFiles = await listFilesRecursive(join(REPO, 'dist'))
  check('实际公开构建 dist/ 不含 .map 定位资料', !distFiles.some((f) => /\.map$/i.test(f)), distFiles.filter((f) => /map/i.test(f)).join(','))
  check('实际公开构建保留两个入口', distFiles.includes('index.html') && distFiles.includes('desk.html'))
  const distServer = await serveStatic(join(REPO, 'dist'))
  try {
    const [a, b] = await Promise.all([
      fetch(`${distServer.base}/`).then((r) => r.status),
      fetch(`${distServer.base}/desk.html`).then((r) => r.status),
    ])
    check('实际公开构建两个入口经静态服务均为 200', a === 200 && b === 200, `${a}/${b}`)
  } finally {
    await distServer.close()
  }

  console.log(`\n────────────────────────────────────────`)
  console.log(`验收检查 ${checks} 项，失败 ${failures.length} 项。实验室目录：${lab}`)
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL: ${failure.name}${failure.detail ? ` —— ${failure.detail}` : ''}`)
    process.exit(1)
  }
  console.log('CONTROLLED HANDOVER ACCEPTANCE PASSED')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exit(1)
})
