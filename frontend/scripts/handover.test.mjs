import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  approveJointDelivery,
  createHandoverGrant,
  deliverDelegatedPosition,
  handoverCommand,
  listDutyBoard,
  manageRoster,
  openIncident,
  startHandling,
  takeBackDelegation,
  confirmOriginalDelivery,
  verifyCredential,
  withdrawHandover,
} from './handover.mjs'
import { pack, recordDeployment, recordIncident, resolveIncident } from './release-core.mjs'

async function setupLab() {
  const lab = await mkdtemp(join(tmpdir(), 'ho-vitest-'))
  const build = join(lab, 'build')
  const release = join(lab, 'R1')
  const root = join(lab, 'duty')
  await mkdir(build, { recursive: true })
  await writeFile(join(build, 'index.html'), '<!doctype html><title>合同审阅编辑台</title><script src="./app.js"></script>')
  await writeFile(join(build, 'desk.html'), '<!doctype html><title>现场简报编辑台</title><script src="./desk.js"></script>')
  await writeFile(join(build, 'desk.js'), 'function saveBulletin(){return 1}\nsaveBulletin();')
  await writeFile(join(build, 'desk.js.map'), JSON.stringify({ version: 3, sources: ['desk.js'], names: [], mappings: 'AAAA' }))
  await writeFile(join(build, 'app.js'), 'const app=1;')
  await writeFile(join(build, 'app.js.map'), JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }))
  await pack('R1', build, release)
  await recordDeployment(root, 'dep-wb', 'workbench', release)
  await recordDeployment(root, 'dep-br', 'bulletin', release)
  await recordIncident(root, 'INC-WB', 'dep-wb', 'app.js', '1', '1')
  await recordIncident(root, 'INC-BR', 'dep-br', 'desk.js', '1', '1')
  await resolveIncident(root, 'INC-WB')
  return { lab, release, root }
}

describe('受控交班资格', () => {
  it('同一简报原号可登记 joint 与 delegate 两种资格，且范围只绑简报脚本', async () => {
    const { root } = await setupLab()
    const joint = await createHandoverGrant(root, 'INC-BR', 'joint', { actor: 'duty', successorActor: 'successor' })
    const delegate = await createHandoverGrant(root, 'INC-BR', 'delegate', {
      actor: 'supervisor', originalActor: 'duty', successorActor: 'successor', supervisorActor: 'supervisor',
    })
    expect(joint.grantId).toBe('HG-INC-BR-joint-1')
    expect(delegate.grantId).toBe('HG-INC-BR-delegate-1')
    expect(joint.scope.entry).toBe('desk.html')
    expect(joint.scope.artifact).toBe('desk.js')
    expect(delegate.scope.artifact).toBe('desk.js')
    expect(joint.qualifications).toHaveLength(1)
    expect(delegate.qualifications).toHaveLength(2)
  })

  it('拒绝为工作台故障登记简报交班，且拒绝同账号兼任', async () => {
    const { root } = await setupLab()
    await expect(createHandoverGrant(root, 'INC-WB', 'joint', { actor: 'duty', successorActor: 'successor' }))
      .rejects.toThrow(/只面向现场简报/)
    await expect(createHandoverGrant(root, 'INC-BR', 'joint', { actor: 'duty', originalActor: 'duty', successorActor: 'duty' }))
      .rejects.toThrow(/不能是同一账号/)
    await expect(createHandoverGrant(root, 'INC-BR', 'bogus', { actor: 'duty', successorActor: 's' }))
      .rejects.toThrow(/joint.*delegate/)
  })

  it('支持中文角色别名与名册授权查验人', async () => {
    const { root } = await setupLab()
    await manageRoster(root, 'add', 'checker', ['授权查验人'])
    const roster = await manageRoster(root, 'list')
    expect(roster.roster.checker.roles).toContain('verifier')
    const grant = await createHandoverGrant(root, 'INC-BR', 'joint', { actor: '原值班人', successorActor: '接班人' })
    expect(grant.originalActor).toBe('原值班人')
    const opened = await openIncident(root, 'INC-BR', { actor: '接班人' })
    expect(opened.viewer).toBe('接班人')
    expect(opened.handoverGrants[0].actions.start).toBe(true)
  })
})

describe('联合复核路线', () => {
  it('办理中可见、接班人不能代签、原岗核准交付并可凭凭据核回原号', async () => {
    const { root } = await setupLab()
    const grant = await createHandoverGrant(root, 'INC-BR', 'joint', { actor: 'duty', successorActor: 'successor' })
    const started = await startHandling(root, grant.grantId, { actor: 'successor' })
    expect(started.dutyState).toBe('办理中')
    expect((await openIncident(root, 'INC-BR', { actor: 'duty' })).dutyState).toBe('办理中')

    await expect(approveJointDelivery(root, grant.grantId, { actor: 'successor' }))
      .rejects.toThrow(/接班人不能代签/)

    const delivered = await approveJointDelivery(root, grant.grantId, { actor: 'duty' })
    expect(delivered.status).toBe('delivered')
    expect(delivered.issuedBy).toBe('duty')
    expect(delivered.issuedTo).toBe('successor')
    expect(delivered.position.original.fileName).toBe('desk.js')
    expect(delivered.completionNotice).toBe(false)

    const byToken = await verifyCredential(root, delivered.credentialToken, { actor: 'checker' })
    expect(byToken.verified).toBe(true)
    expect(byToken.incidentId).toBe('INC-BR')
    expect(byToken.route).toBe('joint')
    const byId = await verifyCredential(root, delivered.credentialId, { actor: 'checker' })
    expect(byId.incidentId).toBe('INC-BR')

    const board = await listDutyBoard(root)
    const br = board.incidents.find((r) => r.incidentId === 'INC-BR')
    expect(br.completed).toBe(false)
    expect(br.dutyState).toContain('已交付')
  })

  it('凭据被篡改后验签失败', async () => {
    const { root } = await setupLab()
    const grant = await createHandoverGrant(root, 'INC-BR', 'joint', { actor: 'duty', successorActor: 'successor' })
    const delivered = await approveJointDelivery(root, grant.grantId, { actor: 'duty' })
    const credentialPath = join(root, 'handover', 'credentials', `${delivered.credentialId}.json`)
    const receipt = JSON.parse(await readFile(credentialPath, 'utf8'))
    receipt.position.original.lineNumber = 42
    const tamperedPath = join(root, 'tampered.json')
    await writeFile(tamperedPath, JSON.stringify(receipt))
    await expect(verifyCredential(root, tamperedPath, { actor: 'checker' })).rejects.toThrow(/签名校验失败/)
  })

  it('联合临时交班撤回后继任者停止，原岗仍可核准交付（无需接回）', async () => {
    const { root } = await setupLab()
    const grant = await createHandoverGrant(root, 'INC-BR', 'joint', { actor: 'duty', successorActor: 'successor' })
    await startHandling(root, grant.grantId, { actor: 'successor' })
    const withdrawn = await withdrawHandover(root, grant.grantId, { actor: 'supervisor', reason: '另一窗口撤回' })
    expect(withdrawn.temporaryWithdrawn).toBe(true)
    expect(withdrawn.originalApprovalStillAllowed).toBe(true)
    await expect(startHandling(root, grant.grantId, { actor: 'successor' })).rejects.toThrow(/临时办理窗口已撤回/)
    await expect(approveJointDelivery(root, grant.grantId, { actor: 'successor' })).rejects.toThrow(/不能代签/)
    const delivered = await approveJointDelivery(root, grant.grantId, { actor: 'duty' })
    expect(delivered.status).toBe('delivered')
    expect(delivered.issuedBy).toBe('duty')
    const verified = await verifyCredential(root, delivered.credentialToken, { actor: 'checker' })
    expect(verified.incidentId).toBe('INC-BR')
    expect(verified.route).toBe('joint')
    const opened = await openIncident(root, 'INC-BR', { actor: 'duty' })
    expect(opened.dutyState).toContain('已交付')
  })
})

describe('主管委派路线与撤回', () => {
  it('撤回后交付停止，原岗接回并重新确认；继任者此前办理不能交位置', async () => {
    const { root } = await setupLab()
    const grant = await createHandoverGrant(root, 'INC-BR', 'delegate', {
      actor: 'supervisor', originalActor: 'duty', successorActor: 'successor',
    })
    await startHandling(root, grant.grantId, { actor: 'successor' })
    await withdrawHandover(root, grant.grantId, { actor: 'supervisor', reason: '撤下委派' })

    await expect(deliverDelegatedPosition(root, grant.grantId, { actor: 'successor' }))
      .rejects.toThrow(/停止交付|撤(回|下)/)
    await expect(takeBackDelegation(root, grant.grantId, { actor: 'successor' }))
      .rejects.toThrow(/原值班岗/)

    const taken = await takeBackDelegation(root, grant.grantId, { actor: 'duty' })
    expect(taken.status).toBe('taken_back')
    await expect(deliverDelegatedPosition(root, grant.grantId, { actor: 'successor' }))
      .rejects.toThrow(/接回/)

    const confirmed = await confirmOriginalDelivery(root, grant.grantId, { actor: 'duty' })
    expect(confirmed.credential.phase).toBe('delegate-original-reconfirm')
    const verified = await verifyCredential(root, confirmed.credentialToken, { actor: 'checker' })
    expect(verified.route).toBe('delegate')
    expect(verified.incidentId).toBe('INC-BR')
  })

  it('撤回前已发凭据在撤回后仍可核回，旧资格不能补发且结果不可改写', async () => {
    const { root } = await setupLab()
    const grant = await createHandoverGrant(root, 'INC-BR', 'delegate', {
      actor: 'supervisor', originalActor: 'duty', successorActor: 'successor',
    })
    await startHandling(root, grant.grantId, { actor: 'successor' })
    const issued = await deliverDelegatedPosition(root, grant.grantId, { actor: 'successor' })
    const deliveryPath = join(root, 'handover', 'deliveries', `${issued.deliveryId}.json`)
    const credentialPath = join(root, 'handover', 'credentials', `${issued.credentialId}.json`)
    const deliveryBefore = await readFile(deliveryPath, 'utf8')
    const credentialBefore = await readFile(credentialPath, 'utf8')

    await withdrawHandover(root, grant.grantId, { actor: 'supervisor' })
    const verified = await verifyCredential(root, issued.credentialToken, { actor: 'checker' })
    expect(verified.verified).toBe(true)
    expect(verified.incidentId).toBe('INC-BR')
    expect(verified.withdrawnAfterIssue).toBe(true)

    await expect(deliverDelegatedPosition(root, grant.grantId, { actor: 'successor' })).rejects.toThrow(/旧的交班资格/)
    await expect(confirmOriginalDelivery(root, grant.grantId, { actor: 'duty' })).rejects.toThrow(/撤回状态/)

    expect(await readFile(deliveryPath, 'utf8')).toBe(deliveryBefore)
    expect(await readFile(credentialPath, 'utf8')).toBe(credentialBefore)

    // 新资格可以继续，旧资格不被复用。
    const renewed = await createHandoverGrant(root, 'INC-BR', 'delegate', {
      grantId: 'HG-INC-BR-delegate-renew', actor: 'supervisor', originalActor: 'duty', successorActor: 'successor',
    })
    const next = await deliverDelegatedPosition(root, renewed.grantId, { actor: 'successor' })
    expect(next.credentialId).not.toBe(issued.credentialId)
  })
})

describe('权限边界与 CLI 分发', () => {
  it('继任者不能打开工作台故障，原岗仍可走原 resolve 路径', async () => {
    const { root } = await setupLab()
    await createHandoverGrant(root, 'INC-BR', 'delegate', {
      actor: 'supervisor', originalActor: 'duty', successorActor: 'successor',
    })
    await expect(openIncident(root, 'INC-WB', { actor: 'successor' })).rejects.toThrow(/工作台/)
    const wb = await openIncident(root, 'INC-WB', { actor: 'duty' })
    expect(wb.dutyState).toBe('已办结')
    const again = await resolveIncident(root, 'INC-WB')
    expect(again.incidentId).toBe('INC-WB')
  })

  it('handoverCommand 支持 ho- 别名与位置参数路由', async () => {
    const { root } = await setupLab()
    const listed = await handoverCommand('ho-list', [root])
    expect(listed.ok).toBe(true)
    expect(listed.incidents.map((r) => r.incidentId).sort()).toEqual(['INC-BR', 'INC-WB'])
    const granted = await handoverCommand('ho-grant', [root, 'INC-BR', 'joint', '--as', 'duty', '--successor', 'successor'])
    expect(granted.grantId).toBe('HG-INC-BR-joint-1')
    const started = await handoverCommand('ho-start', [root, 'HG-INC-BR-joint-1', '--as', 'successor'])
    expect(started.dutyState).toBe('办理中')
  })
})
