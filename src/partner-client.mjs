// 现场对接方按路径重放真实记录：同一路径重复读取会依次给出下一条，最后一条保留。
// 客户端持续读取直到内容不再变化，即拿到该路径当前的全部事实。
export function createPartnerClient(base) {
  async function fetchSeries(path) {
    const facts = []
    let prev = null
    for (let i = 0; i < 25; i++) {
      const res = await fetch(base + path)
      if (res.status === 404) return facts
      if (!res.ok) throw new Error(`对接方 ${path} 返回 ${res.status}`)
      const body = await res.json()
      const key = JSON.stringify(body)
      if (key === prev) break
      facts.push(body)
      prev = key
    }
    return facts
  }

  return {
    equipmentLog: id => fetchSeries(`/site-log/equipment/${id}`),
    accessLog: permit => fetchSeries(`/site-log/access/${permit}`),
  }
}
