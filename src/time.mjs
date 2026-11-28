// 本地时间为 Asia/Shanghai（固定 +08:00，无夏令时），与 fixtures/contracts.json 的约定一致。
const SHANGHAI = '+08:00'
const DAY_MS = 86_400_000

const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function toMs(iso) {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) throw new Error(`无法解析的时间值: ${iso}`)
  return ms
}

// 某一时刻所在的上海日历日，格式 YYYY-MM-DD
export function shanghaiDate(ms) {
  return dateFmt.format(new Date(ms))
}

// 某个上海日历日的起始时刻（毫秒）
export function shanghaiDayStartMs(date) {
  return Date.parse(`${date}T00:00:00${SHANGHAI}`)
}

// 把 [startMs, endMs) 按上海日历日切段
export function shanghaiChunks(startMs, endMs) {
  const chunks = []
  let cur = startMs
  while (cur < endMs) {
    const date = shanghaiDate(cur)
    const end = Math.min(shanghaiDayStartMs(date) + DAY_MS, endMs)
    chunks.push({ date, startMs: cur, endMs: end })
    cur = end
  }
  return chunks
}

// 毫秒转回带 +08:00 偏移的 ISO 串，便于和现场记录对照
export function toShanghaiIso(ms) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19) + SHANGHAI
}
