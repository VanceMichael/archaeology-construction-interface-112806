import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DomainError,
  addDispute,
  addNotice,
  addPermit,
  addProposal,
  boundaryAt,
  computeIdle,
  confirmSplit,
  createState,
  currentScope,
  evaluateWork,
  findWork,
  impactsForContract,
  requestSplit,
  resolveDispute,
  reviewIdleRecord,
} from './domain.mjs'
import { createPartnerClient } from './partner-client.mjs'
import { shanghaiDayStartMs, toMs, toShanghaiIso } from './time.mjs'

const defaultFixtures = fileURLToPath(new URL('../fixtures', import.meta.url))

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export async function loadFixtures(dir = defaultFixtures) {
  const [grid, notices, contract] = await Promise.all([
    readJson(join(dir, 'site-grid.json')),
    readJson(join(dir, 'dig_notices.json')),
    readJson(join(dir, 'contracts.json')),
  ])
  return { grid, notices, contract }
}

const IDLE_FROM = toMs('2000-01-01T00:00:00+08:00')
const IDLE_TO = toMs('2100-01-01T00:00:00+08:00')

export async function createService({
  fixturesDir = defaultFixtures,
  partnerBase = process.env.PARTNER_BASE || 'http://127.0.0.1:4100',
} = {}) {
  let state = createState(await loadFixtures(fixturesDir))
  const partner = createPartnerClient(partnerBase)

  // 现场事实（设备去向、班组进出）拉取一次后本地留存；POST /admin/refresh-facts 重新拉取
  async function equipmentFacts(id) {
    if (!state.facts.equipment.has(id)) state.facts.equipment.set(id, await partner.equipmentLog(id))
    return state.facts.equipment.get(id)
  }

  async function allEquipmentFacts() {
    for (const id of new Set(state.works.map(w => w.machine))) await equipmentFacts(id)
    return state.facts.equipment
  }

  async function allAccessFacts() {
    for (const p of state.permits) {
      if (!state.facts.access.has(p.id)) state.facts.access.set(p.id, await partner.accessLog(p.id))
    }
    return [...state.facts.access.values()].flat()
  }

  function parseAt(query) {
    const raw = query.get('at')
    if (!raw) return Date.now()
    try {
      return toMs(raw)
    } catch {
      throw new DomainError(400, 'bad-time', `无法解析 at: ${raw}`)
    }
  }

  function mustContract(id) {
    const known = state.contract.contract === id || state.works.some(w => w.contract === id)
    if (!known) throw new DomainError(404, 'contract-not-found', `未知合同: ${id}`)
  }

  async function idleView(fromMs, untilMs) {
    return computeIdle(state, await allEquipmentFacts(), fromMs, untilMs)
  }

  const routes = []
  const add = (method, pattern, handler) => {
    const keys = []
    const regex = new RegExp(
      '^' +
        pattern
          .split('/')
          .map(seg => {
            if (seg.startsWith(':')) {
              keys.push(seg.slice(1))
              return '([^/]+)'
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          })
          .join('/') +
        '$',
    )
    routes.push({ method, regex, keys, handler })
  }

  const ok = (data, status = 200) => ({ status, data })

  add('GET', '/', () =>
    ok({
      service: '发掘边界更正后的分段复工与合同停计',
      endpoints: [
        'GET /health',
        'GET /boundary?at=',
        'GET /works?at=',
        'GET /works/:id?at=',
        'GET /works/:id/contract-view?at=|date=',
        'GET /contracts/:id/impacts',
        'GET /contracts/:id/idle?from=&to=',
        'POST /notices',
        'POST /proposals',
        'POST /permits',
        'POST /disputes',
        'POST /disputes/:id/resolve',
        'POST /works/:id/splits',
        'POST /splits/:id/confirm',
        'POST /idle-records/:id/approve',
        'POST /idle-records/:id/reject',
        'POST /admin/reload',
        'POST /admin/refresh-facts',
      ],
    }),
  )

  add('GET', '/health', () => ok({ ok: true }))

  add('GET', '/boundary', ({ query }) => {
    const atMs = parseAt(query)
    const boundary = boundaryAt(state, atMs)
    return ok({
      at: toShanghaiIso(atMs),
      occupiedCells: [...boundary.occupiedCells],
      preservedAccess: [...boundary.preservedAccess],
      activeHolds: boundary.activeHolds,
    })
  })

  add('GET', '/works', async ({ query }) => {
    const atMs = parseAt(query)
    const accessFacts = await allAccessFacts()
    return ok(
      state.works.map(w => {
        const ev = evaluateWork(state, w, atMs, accessFacts)
        return {
          id: ev.id,
          contract: ev.contract,
          contractor: ev.contractor,
          status: ev.status,
          canOperate: ev.canOperate,
          blockers: ev.blockers,
          canStartEntry: ev.entry.canStartEntry,
          openSessions: ev.entry.openSessions,
        }
      }),
    )
  })

  add('GET', '/works/:id', async ({ params, query }) => {
    const atMs = parseAt(query)
    const work = findWork(state, params.id)
    const ev = evaluateWork(state, work, atMs, await allAccessFacts())
    return ok({
      ...ev,
      proposals: state.proposals.filter(p => p.work === work.id),
      splits: state.splits.filter(s => s.work === work.id),
    })
  })

  add('GET', '/works/:id/contract-view', async ({ params, query }) => {
    const work = findWork(state, params.id)
    let atMs
    if (query.get('at')) {
      atMs = parseAt(query)
    } else if (query.get('date')) {
      const date = query.get('date')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new DomainError(400, 'bad-date', `无法解析 date: ${date}`)
      }
      atMs = shanghaiDayStartMs(date) + 86_400_000 - 1
    } else {
      atMs = Date.now()
    }
    const boundary = boundaryAt(state, atMs)
    const idle = await idleView(IDLE_FROM, IDLE_TO)
    const records = idle.records.filter(r => r.standbyWindows.some(w => w.work === work.id))
    const sum = (list, status) => list.filter(r => r.status === status).reduce((s, r) => s + r.amountFen, 0)
    return ok({
      work: work.id,
      contract: work.contract,
      contractor: work.contractor,
      originalScope: { workCells: work.workCells, route: work.route, machine: work.machine, crew: work.crew },
      currentScope: currentScope(state, work, atMs),
      status: work.supersededAt && toMs(work.supersededAt) <= atMs ? 'superseded' : 'active',
      boundaryAt: toShanghaiIso(atMs),
      boundary: {
        occupiedCells: [...boundary.occupiedCells],
        preservedAccess: [...boundary.preservedAccess],
        activeHolds: boundary.activeHolds,
      },
      standbyRecords: records,
      compensation: { approvedFen: sum(records, 'approved'), pendingFen: sum(records, 'pending') },
    })
  })

  add('GET', '/contracts/:id/impacts', ({ params }) => {
    mustContract(params.id)
    return ok(impactsForContract(state, params.id))
  })

  add('GET', '/contracts/:id/idle', async ({ params, query }) => {
    mustContract(params.id)
    const fromMs = query.get('from') ? toMs(query.get('from')) : IDLE_FROM
    const toMsQ = query.get('to') ? toMs(query.get('to')) : IDLE_TO
    return ok(await idleView(fromMs, toMsQ))
  })

  add('POST', '/notices', ({ body }) => ok({ notice: addNotice(state, body) }, 201))

  add('POST', '/proposals', ({ body }) => ok({ proposal: addProposal(state, body) }, 201))

  add('POST', '/permits', ({ body }) => ok({ permit: addPermit(state, body) }, 201))

  add('POST', '/disputes', ({ body }) => ok({ dispute: addDispute(state, body) }, 201))

  add('POST', '/disputes/:id/resolve', ({ params, body }) =>
    ok({ dispute: resolveDispute(state, params.id, body) }),
  )

  add('POST', '/works/:id/splits', ({ params, body }) => ok({ split: requestSplit(state, params.id, body) }, 201))

  add('POST', '/splits/:id/confirm', ({ params, body }) => ok(confirmSplit(state, params.id, body)))

  const reviewIdle = status => async ({ params, body }) => {
    const idle = await idleView(IDLE_FROM, IDLE_TO)
    if (!idle.records.some(r => r.id === params.id)) {
      throw new DomainError(404, 'idle-record-not-found', `未知待工记录 ${params.id}`)
    }
    return ok({ review: reviewIdleRecord(state, params.id, { status, by: body.by, at: body.at }) })
  }
  add('POST', '/idle-records/:id/approve', reviewIdle('approved'))
  add('POST', '/idle-records/:id/reject', reviewIdle('rejected'))

  add('POST', '/admin/reload', async () => {
    state = createState(await loadFixtures(fixturesDir))
    return ok({ reloaded: true })
  })

  add('POST', '/admin/refresh-facts', () => {
    state.facts.equipment.clear()
    state.facts.access.clear()
    return ok({ refreshed: true })
  })

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      let matched = null
      let match = null
      for (const route of routes) {
        if (route.method !== req.method) continue
        const m = route.regex.exec(url.pathname)
        if (m) {
          matched = route
          match = m
          break
        }
      }
      if (!matched) return respond(res, 404, { error: { code: 'not-found', message: '未知路径' } })
      const params = {}
      matched.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(match[i + 1])
      })
      let body = {}
      if (req.method === 'POST') body = (await readBody(req)) ?? {}
      const result = await matched.handler({ params, query: url.searchParams, body })
      respond(res, result.status ?? 200, result.data)
    } catch (err) {
      if (err instanceof DomainError) {
        return respond(res, err.status, { error: { code: err.code, message: err.message } })
      }
      console.error(err)
      respond(res, 500, { error: { code: 'internal', message: String(err?.message || err) } })
    }
  })
}

function respond(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new DomainError(400, 'bad-json', '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new DomainError(400, 'bad-json', '请求体不是合法 JSON')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await createService()
  const port = Number(process.env.PORT ?? 4200)
  service.listen(port, '127.0.0.1', () => {
    console.log('停复工服务监听 http://127.0.0.1:' + service.address().port)
  })
}
