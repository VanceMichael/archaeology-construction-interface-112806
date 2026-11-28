import { shanghaiChunks, toMs, toShanghaiIso } from './time.mjs'

export class DomainError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function must(cond, status, code, message) {
  if (!cond) throw new DomainError(status, code, message)
}

// ---- 状态 ----------------------------------------------------------------

export function createState({ grid, notices, contract }) {
  return {
    grid,
    contract,
    works: grid.work.map(w => ({ ...w })),
    proposals: (grid.proposals || []).map(p => ({ ...p, status: 'pending' })),
    notices: [...notices].sort((a, b) => toMs(a.at) - toMs(b.at)),
    permits: (grid.accessPermissions || []).map(p => ({ ...p })),
    disputes: (grid.questionsOnPermit || []).map(d => ({
      ...d,
      status: 'pending',
      resolvedAt: null,
      outcome: null,
    })),
    splits: [],
    idleReviews: new Map(),
    facts: { equipment: new Map(), access: new Map() },
  }
}

export function findWork(state, id) {
  const work = state.works.find(w => w.id === id)
  must(work, 404, 'work-not-found', `未知工作: ${id}`)
  return work
}

function mustCellsKnown(state, cells, what = '网格') {
  must(Array.isArray(cells), 400, 'bad-cells', `${what} 必须是数组`)
  const unknown = cells.filter(c => !state.grid.cells.includes(c))
  must(unknown.length === 0, 400, 'unknown-cell', `${what} 不在测绘网格 ${state.grid.grid} 内: ${unknown.join(', ')}`)
}

// ---- 保留边界 ------------------------------------------------------------

// 某一时刻的占用网格与保留出入口。move_access 只改当前路径，不释放任何网格。
export function boundaryAt(state, atMs) {
  const holds = new Map()
  for (const n of state.notices) {
    if (toMs(n.at) > atMs) break
    if (n.kind === 'hold') {
      holds.set(n.ref, { ref: n.ref, cells: new Set(n.cells || []), access: [...(n.access || [])], at: n.at })
    } else if (n.kind === 'release') {
      const hold = holds.get(n.of)
      if (hold) for (const c of n.cells || []) hold.cells.delete(c)
    } else if (n.kind === 'move_access') {
      const hold = holds.get(n.of)
      if (hold) hold.access = [...(n.access || [])]
    }
  }
  const occupiedCells = new Set()
  const preservedAccess = new Set()
  const activeHolds = []
  for (const hold of holds.values()) {
    if (hold.cells.size === 0) continue
    for (const c of hold.cells) occupiedCells.add(c)
    for (const a of hold.access) preservedAccess.add(a)
    activeHolds.push({ ref: hold.ref, cells: [...hold.cells], access: [...hold.access], since: hold.at })
  }
  return { occupiedCells, preservedAccess, activeHolds }
}

// 某份临时保护在某一时刻仍占用的网格（用于校验释放不得超出占用）
function holdCellsAt(state, ref, atMs) {
  const hold = state.notices.find(n => n.ref === ref && n.kind === 'hold')
  if (!hold || toMs(hold.at) > atMs) return null
  const cells = new Set(hold.cells || [])
  for (const n of state.notices) {
    if (toMs(n.at) > atMs) break
    if (n.kind === 'release' && n.of === ref) for (const c of n.cells || []) cells.delete(c)
  }
  return cells
}

// ---- 当前范围（改线经签认确认后按新范围生效） ------------------------------

export function currentScope(state, work, atMs) {
  let scope = { workCells: [...work.workCells], route: [...work.route], source: 'original' }
  for (const proposal of state.proposals.filter(p => p.work === work.id)) {
    const permit = state.permits.find(p => p.id === proposal.ref)
    if (permit && toMs(permit.effective) <= atMs && atMs <= toMs(permit.expires)) {
      scope = { workCells: [...proposal.cells], route: [...proposal.route], source: proposal.ref }
    }
  }
  return scope
}

// ---- 工区评估 ------------------------------------------------------------

function disputeBlocksAt(dispute, atMs) {
  if (toMs(dispute.receivedAt) > atMs) return false
  if (dispute.status === 'pending' || dispute.status === 'upheld') return true
  // 被驳回的争议在收到到办结之间仍然暂停过，办结后才恢复
  if (dispute.status === 'rejected') return dispute.resolvedAt ? toMs(dispute.resolvedAt) > atMs : true
  return false
}

function evaluatePermit(state, work, permit, atMs, boundary, superseded) {
  const reasons = []
  if (superseded) reasons.push({ type: 'work-superseded', at: work.supersededAt })
  if (permit.contractor !== work.contractor) {
    reasons.push({ type: 'contractor-mismatch', permitContractor: permit.contractor, workContractor: work.contractor })
  }
  if (!(toMs(permit.effective) <= atMs && atMs <= toMs(permit.expires))) {
    reasons.push({ type: 'outside-effective-window', effective: permit.effective, expires: permit.expires })
  }
  for (const cell of permit.route) {
    if (boundary.occupiedCells.has(cell)) reasons.push({ type: 'route-cell-held', cell })
    else if (boundary.preservedAccess.has(cell)) reasons.push({ type: 'route-crosses-preserved-access', cell })
  }
  for (const d of state.disputes) {
    if (d.permit !== permit.id || !disputeBlocksAt(d, atMs)) continue
    for (const cell of d.segment) {
      if (permit.route.includes(cell)) reasons.push({ type: 'segment-disputed', dispute: d.id, cell, status: d.status })
    }
  }
  return {
    permit: permit.id,
    work: permit.work,
    contractor: permit.contractor,
    route: permit.route,
    effective: permit.effective,
    expires: permit.expires,
    usable: reasons.length === 0,
    reasons,
  }
}

// 在场班组：只按对接方回报的实际进入/退出记录确定，不因边界重画被当作从未到场
function openSessionsFor(state, work, atMs, accessFacts, permits) {
  const relevant = accessFacts.filter(f => state.permits.some(p => p.id === f.permit && p.work === work.id))
  const sessions = new Map()
  for (const f of relevant.filter(f => toMs(f.at) <= atMs).sort((a, b) => toMs(a.at) - toMs(b.at))) {
    if (f.logged === 'entered') sessions.set(f.crew, { permit: f.permit, enteredAt: f.at })
    else if (f.logged === 'exited') sessions.delete(f.crew)
  }
  return [...sessions.entries()].map(([crew, s]) => {
    const permit = permits.find(p => p.permit === s.permit)
    return {
      crew,
      permit: s.permit,
      enteredAt: s.enteredAt,
      permitUsableNow: permit ? permit.usable : false,
      note: '在场班组按已发生的进入/退出记录确认接续；下一批人员必须按当前签认范围办理',
    }
  })
}

export function evaluateWork(state, work, atMs, accessFacts = []) {
  const superseded = Boolean(work.supersededAt && toMs(work.supersededAt) <= atMs)
  const boundary = boundaryAt(state, atMs)
  const scope = currentScope(state, work, atMs)
  const blockers = []
  if (superseded) {
    blockers.push({ type: 'work-superseded', at: work.supersededAt })
  } else {
    for (const cell of scope.workCells) {
      if (boundary.occupiedCells.has(cell)) blockers.push({ type: 'work-cell-held', cell })
    }
    for (const cell of scope.route) {
      if (boundary.occupiedCells.has(cell)) blockers.push({ type: 'route-cell-held', cell })
      else if (boundary.preservedAccess.has(cell)) blockers.push({ type: 'route-crosses-preserved-access', cell })
    }
  }
  const permits = state.permits
    .filter(p => p.work === work.id)
    .map(p => evaluatePermit(state, work, p, atMs, boundary, superseded))
  const usable = permits.filter(p => p.usable)
  return {
    id: work.id,
    contract: work.contract,
    contractor: work.contractor,
    crew: work.crew,
    machine: work.machine,
    status: superseded ? 'superseded' : 'active',
    currentScope: scope,
    canOperate: blockers.length === 0,
    blockers,
    entry: {
      canStartEntry: usable.length > 0,
      usablePermits: usable.map(p => p.permit),
      permits,
      openSessions: openSessionsFor(state, work, atMs, accessFacts, permits),
    },
  }
}

// ---- 签认影响台账 ----------------------------------------------------------

function summarize(ev) {
  return {
    canOperate: ev.canOperate,
    blockers: ev.blockers.map(b => `${b.type}:${b.cell ?? ''}`).sort(),
    canStartEntry: ev.entry.canStartEntry,
    usablePermits: [...ev.entry.usablePermits].sort(),
  }
}

// 每条签认（通告/通行签认/复核）前后逐工区对比，得到它改变了哪份合同的履行
export function impactsForContract(state, contractId) {
  const works = state.works.filter(w => w.contract === contractId)
  const snap = ms => works.map(w => ({ id: w.id, ...summarize(evaluateWork(state, w, ms)) }))
  const diff = (before, after) => {
    const changes = []
    for (let i = 0; i < before.length; i++) {
      const { id, ...b } = before[i]
      const { id: _ignore, ...a } = after[i]
      if (JSON.stringify(b) !== JSON.stringify(a)) changes.push({ work: id, before: b, after: a })
    }
    return changes
  }
  const impacts = []
  for (const n of state.notices) {
    const at = toMs(n.at)
    impacts.push({ ref: n.ref, kind: n.kind, at: n.at, changes: diff(snap(at - 1), snap(at)) })
  }
  for (const p of state.permits) {
    if (!works.some(w => w.id === p.work)) continue
    const at = toMs(p.effective)
    impacts.push({ ref: p.id, kind: 'permit-effective', at: p.effective, changes: diff(snap(at - 1), snap(at)) })
  }
  for (const d of state.disputes) {
    const permit = state.permits.find(p => p.id === d.permit)
    if (!permit || !works.some(w => w.id === permit.work)) continue
    const at = toMs(d.receivedAt)
    impacts.push({ ref: d.id, kind: 'dispute-raised', at: d.receivedAt, changes: diff(snap(at - 1), snap(at)) })
    if (d.resolvedAt) {
      const rt = toMs(d.resolvedAt)
      impacts.push({ ref: d.id, kind: `dispute-${d.outcome}`, at: d.resolvedAt, changes: diff(snap(rt - 1), snap(rt)) })
    }
  }
  return impacts.sort((a, b) => toMs(a.at) - toMs(b.at))
}

// ---- 停工待计 --------------------------------------------------------------

function holdBlockedAt(state, work, atMs) {
  if (work.supersededAt && toMs(work.supersededAt) <= atMs) return false
  const boundary = boundaryAt(state, atMs)
  const scope = currentScope(state, work, atMs)
  for (const cell of scope.workCells) if (boundary.occupiedCells.has(cell)) return true
  for (const cell of scope.route) {
    if (boundary.occupiedCells.has(cell)) return true
    if (boundary.preservedAccess.has(cell)) return true
  }
  return false
}

// 工作在某时段内确属主管部门停工（边界阻挡）的子时段
export function authorityHoldWindows(state, work, startMs, endMs) {
  const points = new Set([startMs, endMs])
  for (const n of state.notices) {
    const t = toMs(n.at)
    if (t > startMs && t < endMs) points.add(t)
  }
  if (work.supersededAt) {
    const t = toMs(work.supersededAt)
    if (t > startMs && t < endMs) points.add(t)
  }
  const sorted = [...points].sort((a, b) => a - b)
  const windows = []
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (b <= a) continue
    if (holdBlockedAt(state, work, (a + b) / 2)) {
      const last = windows[windows.length - 1]
      if (last && last[1] === a) last[1] = b
      else windows.push([a, b])
    }
  }
  return windows
}

// 待工补偿：确属主管部门停工且设备留场待命的时段才计入；
// 每台设备只有一条实际去向时间线，改派走后同一时间不可能出现在两张停工记录上；
// 休假日（blackoutDates）不计；按每台设备每个账期（上海日历日）汇总合格分钟后向下取整到分。
export function computeIdle(state, equipmentFacts, fromMs, untilMs) {
  const c = state.contract
  const blackout = new Set(c.blackoutDates || [])
  const records = new Map()
  for (const work of state.works) {
    if (work.contract !== c.contract) continue
    const facts = (equipmentFacts.get(work.machine) || []).slice().sort((a, b) => toMs(a.at) - toMs(b.at))
    for (let i = 0; i < facts.length; i++) {
      const fact = facts[i]
      if (fact.state !== 'stood_by' || fact.on !== work.id) continue
      const start = Math.max(toMs(fact.at), fromMs)
      const end = Math.min(i + 1 < facts.length ? toMs(facts[i + 1].at) : untilMs, untilMs)
      if (end <= start) continue
      for (const [ws, we] of authorityHoldWindows(state, work, start, end)) {
        const s = Math.max(start, ws)
        const e = Math.min(end, we)
        if (e <= s) continue
        for (const chunk of shanghaiChunks(s, e)) {
          const minutes = Math.round((chunk.endMs - chunk.startMs) / 60_000)
          if (minutes <= 0) continue
          const id = `IDLE-${work.machine}-${chunk.date}`
          if (!records.has(id)) {
            records.set(id, {
              id,
              contract: c.contract,
              equipment: work.machine,
              cause: c.eligibleCause,
              date: chunk.date,
              standbyWindows: [],
              eligibleMinutes: 0,
              excluded: [],
              amountFen: 0,
            })
          }
          const record = records.get(id)
          record.standbyWindows.push({ work: work.id, from: toShanghaiIso(chunk.startMs), to: toShanghaiIso(chunk.endMs) })
          if (blackout.has(chunk.date)) record.excluded.push({ reason: 'blackout-date', minutes })
          else record.eligibleMinutes += minutes
        }
      }
    }
  }
  const list = [...records.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const record of list) {
    record.amountFen = Math.floor((record.eligibleMinutes * c.idleFenPerHour) / 60)
    const review = state.idleReviews.get(record.id)
    record.status = record.eligibleMinutes === 0 ? 'excluded' : review?.status || 'pending'
    if (review) record.review = review
  }
  const totals = { approvedFen: 0, pendingFen: 0 }
  for (const r of list) {
    if (r.status === 'approved') totals.approvedFen += r.amountFen
    else if (r.status === 'pending') totals.pendingFen += r.amountFen
  }
  return {
    contract: c.contract,
    idleFenPerHour: c.idleFenPerHour,
    eligibleCause: c.eligibleCause,
    blackoutDates: c.blackoutDates || [],
    limit: c.limit,
    records: list,
    totals,
  }
}

export function reviewIdleRecord(state, recordId, { status, by, at }) {
  must(status === 'approved' || status === 'rejected', 400, 'bad-review', '复核结论须为 approved 或 rejected')
  const review = { status, by: by || null, at: at || null }
  state.idleReviews.set(recordId, review)
  return { id: recordId, ...review }
}

// ---- 收件：通告 / 改线 / 签认 / 复核 / 拆分 --------------------------------

export function addNotice(state, notice) {
  must(notice && typeof notice === 'object', 400, 'bad-body', '通告格式缺失')
  const { ref, kind, at } = notice
  must(ref && kind && at, 400, 'bad-notice', '通告需要 ref / kind / at')
  must(!state.notices.some(n => n.ref === ref), 409, 'duplicate-notice', `通告 ${ref} 已存在`)
  const atMs = toMs(at)
  if (kind === 'hold') {
    must(Array.isArray(notice.cells) && notice.cells.length > 0, 400, 'bad-notice', '临时保护需要占用网格 cells')
    mustCellsKnown(state, notice.cells, '占用网格')
    if (notice.access) mustCellsKnown(state, notice.access, '保留出入口')
  } else if (kind === 'release') {
    must(notice.of, 400, 'bad-notice', '释放需要 of 指向临时保护')
    const held = holdCellsAt(state, notice.of, atMs)
    must(held, 404, 'hold-not-found', `找不到临时保护 ${notice.of}`)
    mustCellsKnown(state, notice.cells, '释放网格')
    const extra = (notice.cells || []).filter(c => !held.has(c))
    must(extra.length === 0, 409, 'release-exceeds-hold', `不能释放未被 ${notice.of} 占用的网格: ${extra.join(', ')}`)
  } else if (kind === 'move_access') {
    must(notice.of, 400, 'bad-notice', '出入口转移需要 of 指向临时保护')
    must(holdCellsAt(state, notice.of, atMs), 404, 'hold-not-found', `找不到临时保护 ${notice.of}`)
    must(Array.isArray(notice.access) && notice.access.length > 0, 400, 'bad-notice', '出入口转移需要新的 access')
    mustCellsKnown(state, notice.access, '保留出入口')
  } else {
    must(false, 400, 'bad-notice', `未知通告类型: ${kind}`)
  }
  state.notices.push({ ...notice })
  state.notices.sort((a, b) => toMs(a.at) - toMs(b.at))
  return notice
}

export function addProposal(state, proposal) {
  must(proposal && typeof proposal === 'object', 400, 'bad-body', '改线申请格式缺失')
  const work = findWork(state, proposal.work)
  must(!work.supersededAt, 409, 'work-superseded', `工作 ${work.id} 已被拆分取代`)
  must(proposal.ref, 400, 'bad-proposal', '改线申请需要 ref')
  must(
    !state.proposals.some(p => p.ref === proposal.ref) && !state.permits.some(p => p.id === proposal.ref),
    409,
    'duplicate-ref',
    `编号 ${proposal.ref} 已存在`,
  )
  mustCellsKnown(state, proposal.cells, '改线范围')
  mustCellsKnown(state, proposal.route, '改线路线')
  const stored = { ...proposal, status: 'pending' }
  state.proposals.push(stored)
  return stored
}

export function addPermit(state, permit) {
  must(permit && typeof permit === 'object', 400, 'bad-body', '签认格式缺失')
  const { id, work: workId, contractor, route, effective, expires } = permit
  const work = findWork(state, workId)
  must(!state.permits.some(p => p.id === id), 409, 'duplicate-permit', `签认 ${id} 已存在`)
  must(
    contractor === work.contractor,
    409,
    'permit-contractor-mismatch',
    `签认 ${id} 的承建方 ${contractor} 与工作 ${workId} 的承建方 ${work.contractor} 不符；同一份签认只允许相应承建方在生效时段使用`,
  )
  mustCellsKnown(state, route, '签认路线')
  must(toMs(effective) < toMs(expires), 400, 'bad-window', '签认生效时段无效')
  state.permits.push({ ...permit })
  // 签认编号与改线申请一致即视为建设方确认，按新范围生效
  const proposal = state.proposals.find(p => p.ref === id && p.work === workId)
  if (proposal) proposal.status = 'confirmed'
  return permit
}

export function addDispute(state, dispute) {
  must(dispute && typeof dispute === 'object', 400, 'bad-body', '复核申请格式缺失')
  const { id, permit: permitId, segment } = dispute
  must(!state.disputes.some(d => d.id === id), 409, 'duplicate-dispute', `复核 ${id} 已存在`)
  const permit = state.permits.find(p => p.id === permitId)
  must(permit, 404, 'permit-not-found', `未知签认 ${permitId}`)
  mustCellsKnown(state, segment, '争议段')
  const outside = segment.filter(c => !permit.route.includes(c))
  must(outside.length === 0, 400, 'segment-not-in-permit', `争议段不在签认 ${permitId} 的路线内: ${outside.join(', ')}`)
  const stored = { ...dispute, status: 'pending', resolvedAt: null, outcome: null }
  state.disputes.push(stored)
  return stored
}

export function resolveDispute(state, id, { outcome, at }) {
  const dispute = state.disputes.find(d => d.id === id)
  must(dispute, 404, 'dispute-not-found', `未知复核 ${id}`)
  must(dispute.status === 'pending', 409, 'dispute-closed', `复核 ${id} 已办结`)
  must(outcome === 'upheld' || outcome === 'rejected', 400, 'bad-outcome', '复核结论须为 upheld 或 rejected')
  dispute.status = outcome
  dispute.outcome = outcome
  dispute.resolvedAt = at
  return dispute
}

export function requestSplit(state, workId, { id, parts, at }) {
  const work = findWork(state, workId)
  must(!work.supersededAt, 409, 'work-superseded', `工作 ${workId} 已被拆分取代`)
  must(!state.splits.some(s => s.id === id), 409, 'duplicate-split', `拆分申请 ${id} 已存在`)
  must(Array.isArray(parts) && parts.length >= 2, 400, 'bad-split', '拆分至少需要两部分')
  const scope = currentScope(state, work, toMs(at))
  const all = parts.flatMap(p => p.workCells || [])
  must(new Set(all).size === all.length, 400, 'bad-split', '拆分部分之间存在重叠网格')
  must(
    all.length === scope.workCells.length && scope.workCells.every(c => all.includes(c)),
    409,
    'split-scope-mismatch',
    '拆分部分的并集必须等于当前范围，不得增减',
  )
  for (const part of parts) {
    must(part.id && !state.works.some(w => w.id === part.id), 409, 'bad-split', `拆分部分编号缺失或重复: ${part.id}`)
    mustCellsKnown(state, part.route || [], '拆分路线')
  }
  const split = { id, work: workId, parts, status: 'pending', createdAt: at, confirmedAt: null }
  state.splits.push(split)
  return split
}

export function confirmSplit(state, id, { at }) {
  const split = state.splits.find(s => s.id === id)
  must(split, 404, 'split-not-found', `未知拆分申请 ${id}`)
  must(split.status === 'pending', 409, 'split-closed', `拆分申请 ${id} 已处理`)
  const work = findWork(state, split.work)
  split.status = 'confirmed'
  split.confirmedAt = at
  work.supersededAt = at
  const children = split.parts.map(part => ({
    id: part.id,
    workCells: [...part.workCells],
    route: [...(part.route || [])],
    machine: part.machine || work.machine,
    contract: work.contract,
    contractor: work.contractor,
    crew: part.crew || work.crew,
    parent: work.id,
  }))
  state.works.push(...children)
  return { split, children }
}
