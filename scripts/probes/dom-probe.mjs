const port = process.argv[2]
const t = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
console.log('=== targets ===')
for (const x of t) console.log(x.type, '|', x.title, '|', x.url)
const page = t.find(x => x.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise(r => ws.addEventListener('open', r, {once:true}))
let id = 0; const pend = new Map()
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } })
const send = (method, params={}) => { const i = ++id; ws.send(JSON.stringify({id:i, method, params})); return new Promise(r => pend.set(i, r)) }
const ev = async (expr) => (await send('Runtime.evaluate', {expression: expr, returnByValue: true})).result?.result?.value
console.log('\n=== DOM / 内存 ===')
console.log('readyState      ', await ev('document.readyState'))
console.log('#root 子节点数   ', await ev('document.getElementById("root")?.children.length'))
console.log('全部元素数       ', await ev('document.getElementsByTagName("*").length'))
console.log('body.innerHTML长度', await ev('document.body?.innerHTML.length'))
console.log('usedJSHeap MB   ', await ev('(performance.memory.usedJSHeapSize/1048576).toFixed(1)'))
console.log('Resource 条目数  ', await ev('performance.getEntriesByType("resource").length'))
const res = await ev('JSON.stringify(performance.getEntriesByType("resource").map(e=>({n:e.name.split("/").pop(),s:Math.round(e.transferSize/1024)})))')
try { const arr = JSON.parse(res); console.log('资源（前 25，KB）:'); arr.slice(0,25).forEach(x => console.log('  ', x.n, x.s)) } catch {}
ws.close()
