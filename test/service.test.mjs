import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { createService } from '../src/server.mjs'

test('移动边界后的停复工与合同停计', async t => {
  const contract = await loadPartnerContract()
  const partner = createPartner(contract)
  partner.listen(0, '127.0.0.1')
  await once(partner, 'listening')
  t.after(() => new Promise(resolve => partner.close(resolve)))
  const partnerBase = 'http://127.0.0.1:' + partner.address().port

  const service = await createService({ partnerBase })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => new Promise(resolve => service.close(resolve)))
  const base = 'http://127.0.0.1:' + service.address().port

  const get = async path => {
    const res = await fetch(base + path)
    return { status: res.status, body: await res.json() }
  }
  const post = async (path, payload) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json() }
  }
  const at = iso => `?at=${encodeURIComponent(iso)}`
  const work = async (id, iso) => (await get(`/works/${id}${at(iso)}`)).body

  await t.test('扩界前各工区按开工确认可开做', async () => {
    const { body } = await get(`/works${at('2026-12-15T10:00:00+08:00')}`)
    const byId = Object.fromEntries(body.map(w => [w.id, w]))
    assert.equal(byId.W1.canOperate, true)
    assert.equal(byId.W2.canOperate, true)
    assert.equal(byId.W3.canOperate, true)
    assert.equal(byId.W1.canStartEntry, true)
  })

  await t.test('临时扩界暂停相交工作与依赖通道的进场，邻片继续', async () => {
    const w1 = await work('W1', '2026-12-16T09:00:00+08:00')
    assert.equal(w1.canOperate, false)
    assert.ok(w1.blockers.some(b => b.type === 'work-cell-held' && b.cell === 'A2'))

    const w2 = await work('W2', '2026-12-16T09:00:00+08:00')
    assert.equal(w2.canOperate, false)
    assert.deepEqual(w2.blockers, [{ type: 'route-cell-held', cell: 'A1' }])
    const old2 = w2.entry.permits.find(p => p.permit === 'OLD2')
    assert.equal(old2.usable, false)
    assert.ok(old2.reasons.some(r => r.type === 'route-cell-held' && r.cell === 'A1'))

    const w3 = await work('W3', '2026-12-16T09:00:00+08:00')
    assert.equal(w3.canOperate, true)

    const { body: boundary } = await get(`/boundary${at('2026-12-16T09:00:00+08:00')}`)
    assert.deepEqual(boundary.occupiedCells, ['A1', 'A2'])
    assert.deepEqual(boundary.preservedAccess, ['A1'])
  })

  await t.test('部分释放不得用总面积相减放行仍须穿越保护区的工作', async () => {
    // N8 已释放 A2，但 W1 的路线仍必须穿过被占用的 A1
    const w1 = await work('W1', '2026-12-17T08:00:00+08:00')
    assert.equal(w1.canOperate, false)
    assert.deepEqual(w1.blockers, [{ type: 'route-cell-held', cell: 'A1' }])
  })

  await t.test('改线签认只在生效时段内对相应承建方有效', async () => {
    const before = await work('W2', '2026-12-17T08:59:00+08:00')
    assert.equal(before.canOperate, false)
    assert.equal(before.currentScope.source, 'original')
    assert.equal(before.entry.canStartEntry, false)

    const during = await work('W2', '2026-12-17T10:00:00+08:00')
    assert.equal(during.canOperate, true)
    assert.equal(during.currentScope.source, 'ALT6')
    assert.deepEqual(during.currentScope.route, ['B3', 'B2'])
    assert.equal(during.entry.canStartEntry, true)
    assert.deepEqual(during.entry.usablePermits, ['ALT6'])
    assert.deepEqual(
      during.entry.openSessions.map(s => s.crew),
      ['TEAM2'],
    )

    const after = await work('W2', '2026-12-17T18:01:00+08:00')
    assert.equal(after.entry.canStartEntry, false)
    const alt6 = after.entry.permits.find(p => p.permit === 'ALT6')
    assert.ok(alt6.reasons.some(r => r.type === 'outside-effective-window'))
  })

  await t.test('争议段暂停，未争议的签认保留，在场班组按实际进出接续', async () => {
    const w2 = await work('W2', '2026-12-17T11:00:00+08:00')
    assert.equal(w2.canOperate, true)
    assert.equal(w2.entry.canStartEntry, false)
    const alt6 = w2.entry.permits.find(p => p.permit === 'ALT6')
    assert.ok(alt6.reasons.some(r => r.type === 'segment-disputed' && r.dispute === 'DIS8' && r.cell === 'B3'))
    // 未争议的签认保留在案
    assert.equal(w2.entry.permits.length, 2)
    // TEAM2 10:00 进入、11:20 才退出：11:00 时按已发生记录接续，下一批须按当前签认办理
    assert.equal(w2.entry.openSessions.length, 1)
    assert.equal(w2.entry.openSessions[0].crew, 'TEAM2')
    assert.equal(w2.entry.openSessions[0].permitUsableNow, false)
  })

  await t.test('复核驳回后争议段恢复', async () => {
    const resolved = await post('/disputes/DIS8/resolve', {
      outcome: 'rejected',
      at: '2026-12-17T12:00:00+08:00',
    })
    assert.equal(resolved.status, 200)
    const w2 = await work('W2', '2026-12-17T13:00:00+08:00')
    assert.equal(w2.entry.canStartEntry, true)
    assert.deepEqual(w2.entry.usablePermits, ['ALT6'])
  })

  await t.test('临时转移考古出入口只改变当前路径，不自动复工', async () => {
    const { body: boundary } = await get(`/boundary${at('2026-12-18T10:00:00+08:00')}`)
    assert.deepEqual(boundary.preservedAccess, ['A3'])
    assert.deepEqual(boundary.occupiedCells, ['A1'])
    const w1 = await work('W1', '2026-12-18T10:00:00+08:00')
    assert.equal(w1.canOperate, false)
    assert.deepEqual(w1.blockers, [{ type: 'route-cell-held', cell: 'A1' }])
  })

  await t.test('待工补偿：主管部门停工且设备留场待命才计入，休假日不计', async () => {
    const { status, body } = await get(
      '/contracts/GC9/idle?from=2026-12-15T00:00:00%2B08:00&to=2026-12-22T00:00:00%2B08:00',
    )
    assert.equal(status, 200)
    assert.equal(body.records.length, 2)

    const day16 = body.records.find(r => r.id === 'IDLE-EQ1-2026-12-16')
    assert.equal(day16.eligibleMinutes, 952)
    assert.equal(day16.amountFen, 72986)
    assert.equal(day16.status, 'pending')
    assert.deepEqual(day16.standbyWindows, [
      { work: 'W1', from: '2026-12-16T08:08:00+08:00', to: '2026-12-17T00:00:00+08:00' },
    ])

    // 12-17 是约定休假日：设备虽待命到 13:30 改派，当日不计
    const day17 = body.records.find(r => r.id === 'IDLE-EQ1-2026-12-17')
    assert.equal(day17.status, 'excluded')
    assert.equal(day17.amountFen, 0)
    assert.deepEqual(day17.excluded, [{ reason: 'blackout-date', minutes: 810 }])

    // 设备改派去 W3 后同一时刻不会出现在第二张停工记录上
    assert.ok(body.records.every(r => r.equipment === 'EQ1'))
    assert.deepEqual(body.totals, { approvedFen: 0, pendingFen: 72986 })
  })

  await t.test('核准与仍等复核的停工补偿分账', async () => {
    const approved = await post('/idle-records/IDLE-EQ1-2026-12-16/approve', {
      by: '合同办公室',
      at: '2026-12-18T09:00:00+08:00',
    })
    assert.equal(approved.status, 200)
    const { body } = await get('/contracts/GC9/idle')
    assert.deepEqual(body.totals, { approvedFen: 72986, pendingFen: 0 })
    const record = body.records.find(r => r.id === 'IDLE-EQ1-2026-12-16')
    assert.equal(record.status, 'approved')
  })

  await t.test('合同办公室按工作查原范围、当日保留边界与实际待工', async () => {
    const { status, body } = await get('/works/W1/contract-view?date=2026-12-17')
    assert.equal(status, 200)
    assert.deepEqual(body.originalScope, { workCells: ['A2'], route: ['A1', 'A2'], machine: 'EQ1', crew: 'TEAM1' })
    assert.deepEqual(body.boundary.occupiedCells, ['A1'])
    assert.deepEqual(body.boundary.preservedAccess, ['A1'])
    assert.equal(body.boundary.activeHolds.length, 1)
    assert.equal(body.standbyRecords.length, 2)
    assert.deepEqual(body.compensation, { approvedFen: 72986, pendingFen: 0 })
  })

  await t.test('签认影响台账：哪份签认改变了哪份合同的履行', async () => {
    const { body: impacts } = await get('/contracts/GC9/impacts')
    const byRef = Object.fromEntries(impacts.map(i => [i.ref + ':' + i.kind, i]))

    const n7 = byRef['N7:hold']
    const w1Change = n7.changes.find(c => c.work === 'W1')
    assert.equal(w1Change.before.canOperate, true)
    assert.equal(w1Change.after.canOperate, false)
    const w2Change = n7.changes.find(c => c.work === 'W2')
    assert.equal(w2Change.after.canOperate, false)
    assert.ok(!n7.changes.some(c => c.work === 'W3'))

    const n8 = byRef['N8:release']
    const n8w1 = n8.changes.find(c => c.work === 'W1')
    assert.ok(n8w1.before.blockers.includes('work-cell-held:A2'))
    assert.ok(!n8w1.after.blockers.includes('work-cell-held:A2'))
    assert.equal(n8w1.after.canOperate, false)

    const alt6 = byRef['ALT6:permit-effective']
    assert.equal(alt6.changes.find(c => c.work === 'W2').after.canOperate, true)

    const dis8 = byRef['DIS8:dispute-raised']
    const dis8w2 = dis8.changes.find(c => c.work === 'W2')
    assert.equal(dis8w2.before.canStartEntry, true)
    assert.equal(dis8w2.after.canStartEntry, false)

    // 出入口转移不改变任何工区的履行状态
    const n9 = byRef['N9:move_access']
    assert.equal(n9.changes.length, 0)
  })

  await t.test('继续释放被占用网格后工作恢复，旧签认在边界恢复后仍可用', async () => {
    const created = await post('/notices', {
      ref: 'N10',
      kind: 'release',
      of: 'N7',
      cells: ['A1'],
      at: '2026-12-19T08:00:00+08:00',
    })
    assert.equal(created.status, 201)
    const w1 = await work('W1', '2026-12-19T09:00:00+08:00')
    assert.equal(w1.canOperate, true)
    assert.equal(w1.entry.canStartEntry, true)
    assert.deepEqual(w1.entry.usablePermits, ['OLD1'])
  })

  await t.test('释放未被占用的网格被拒绝', async () => {
    const res = await post('/notices', {
      ref: 'N11',
      kind: 'release',
      of: 'N7',
      cells: ['A1'],
      at: '2026-12-20T08:00:00+08:00',
    })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'release-exceeds-hold')
  })

  await t.test('签认只允许相应承建方使用', async () => {
    const res = await post('/permits', {
      id: 'P1',
      work: 'W1',
      contractor: 'CO2',
      route: ['A1', 'A2'],
      effective: '2026-12-19T08:00:00+08:00',
      expires: '2026-12-21T18:00:00+08:00',
    })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'permit-contractor-mismatch')
  })

  await t.test('争议段不在签认路线内被拒绝', async () => {
    const res = await post('/disputes', {
      id: 'DIS9',
      permit: 'ALT6',
      reportedBy: 'CO1',
      segment: ['A1'],
      receivedAt: '2026-12-17T11:00:00+08:00',
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'segment-not-in-permit')
  })

  await t.test('改线申请经签认确认后按新范围生效，拆分工单后旧单不能进场', async () => {
    const proposal = await post('/proposals', {
      work: 'W1',
      cells: ['A2', 'A3'],
      route: ['A3', 'A2'],
      ref: 'ALT7',
    })
    assert.equal(proposal.status, 201)
    const permit = await post('/permits', {
      id: 'ALT7',
      work: 'W1',
      contractor: 'CO1',
      route: ['A3', 'A2'],
      effective: '2026-12-19T08:00:00+08:00',
      expires: '2026-12-21T18:00:00+08:00',
    })
    assert.equal(permit.status, 201)

    const scoped = await work('W1', '2026-12-19T09:30:00+08:00')
    assert.equal(scoped.currentScope.source, 'ALT7')
    assert.deepEqual(scoped.currentScope.workCells, ['A2', 'A3'])

    const split = await post('/works/W1/splits', {
      id: 'SP1',
      at: '2026-12-19T09:40:00+08:00',
      parts: [
        { id: 'W1A', workCells: ['A2'], route: ['A3', 'A2'] },
        { id: 'W1B', workCells: ['A3'], route: ['A3'] },
      ],
    })
    assert.equal(split.status, 201)
    const confirmed = await post('/splits/SP1/confirm', { at: '2026-12-19T10:00:00+08:00' })
    assert.equal(confirmed.status, 200)
    assert.deepEqual(
      confirmed.body.children.map(c => c.id),
      ['W1A', 'W1B'],
    )

    const oldOrder = await work('W1', '2026-12-19T11:00:00+08:00')
    assert.equal(oldOrder.status, 'superseded')
    assert.equal(oldOrder.canOperate, false)
    const old1 = oldOrder.entry.permits.find(p => p.permit === 'OLD1')
    assert.equal(old1.usable, false)
    assert.ok(old1.reasons.some(r => r.type === 'work-superseded'))

    const childA = await work('W1A', '2026-12-19T11:00:00+08:00')
    assert.equal(childA.canOperate, true)
    const childB = await work('W1B', '2026-12-19T11:00:00+08:00')
    assert.equal(childB.canOperate, true)
  })
})
