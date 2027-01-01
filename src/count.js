// The anonymous count, shared by the sekadev website, sekanote and sekadrop: keep the copies the same.
// Once a day it says "opened", and it adds to totals when something is done ("3 files sent").
// Never a name, an ID, a title, a size or any content. What is sent is the "body" below, and nothing else.
export function counter({url, app, on, version, from, allowed = true}) {
  const KEY = 'seka.count', pending = new Map()
  let timer = 0
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? {} } catch { return {} } }
  const save = v => { try { localStorage.setItem(KEY, JSON.stringify(v)); return true } catch { return false } }
  // Browsers can ask sites not to count them. We listen.
  const quiet = () => !allowed || navigator.webdriver || navigator.globalPrivacyControl || navigator.doNotTrack === '1' || !!load().off
  const week = day => { const t = new Date(day + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (t.getUTCDay() + 6) % 7); return t.toISOString().slice(0, 10) }

  async function flush() {
    clearTimeout(timer); timer = 0
    if (quiet()) return pending.clear()
    const day = new Date().toISOString().slice(0, 10), before = load(), seen = before.day ?? '', body = {app, on}
    if (seen !== day) {
      body.first = ['day', ...(seen ? [] : ['new']), ...(!seen || week(seen) !== week(day) ? ['week'] : []), ...(seen.slice(0, 7) !== day.slice(0, 7) ? ['month'] : [])]
      if (version) body.v = version
      if (from) body.from = from
    }
    const sent = [...pending]; pending.clear()
    if (sent.length) body.did = Object.fromEntries(sent.map(([name, n]) => [name, [Math.min(n, 500), before.did?.[name] === day ? 0 : 1]]))
    if (!body.first && !body.did) return
    if (!save({...before, day, did: {...before.did, ...Object.fromEntries(sent.map(([name]) => [name, day]))}})) return
    try {
      const r = await fetch(url, {method: 'POST', body: JSON.stringify(body), keepalive: true, credentials: 'omit'})
      if (r.status === 429 || r.status >= 500) throw Error()
    } catch { // not online: try again with the next thing that happens
      const now = load()
      if (!now.off) save({...now, day: seen || undefined, did: before.did})
      for (const [name, n] of sent) pending.set(name, (pending.get(name) ?? 0) + n)
    }
  }
  return {
    start() { flush(); document.addEventListener('visibilitychange', flush) },
    did(name, n = 1) { if (quiet()) return; pending.set(name, (pending.get(name) ?? 0) + n); timer ||= setTimeout(flush, 15000) },
    get off() { return !!load().off },
    set off(off) { pending.clear(); save(off ? {off: true} : {}) ; if (!off) flush() }
  }
}
