/**
 * How many location pings one instance can take.
 *   node scripts/bench-pings.ts --riders 5000 --seconds 10 --connections 64
 */
import http from 'node:http'
import { parseArgs } from 'node:util'

const { values: v } = parseArgs({ options: {
  url: { type: 'string', default: 'http://localhost:3000' }, riders: { type: 'string', default: '5000' },
  seconds: { type: 'string', default: '10' }, connections: { type: 'string', default: '64' },
} })
const agent = new http.Agent({ keepAlive: true, maxSockets: +v.connections })
const post = (path: string, body: object, token?: string) => new Promise<{ status: number; text: string }>((done, fail) => {
  const raw = JSON.stringify(body)
  const req = http.request(v.url + path, { method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), ...(token && { authorization: `Bearer ${token}` }) } }, (res) => {
    let text = ''
    res.on('data', (d) => { text += d }).on('end', () => done({ status: res.statusCode!, text }))
  })
  req.on('error', fail).end(raw)
})

const near = { lat: 18 + Math.random(), lng: 79 + Math.random() }
const riders: { id: string; token: string }[] = []
while (riders.length < +v.riders) riders.push(...JSON.parse((await post('/api/eval/actors', { riders: Math.min(1000, +v.riders - riders.length), near })).text).riders)

const times: number[] = []
let bad = 0, next = 0
const end = Date.now() + +v.seconds * 1000
await Promise.all(Array.from({ length: +v.connections }, async () => {
  while (Date.now() < end) {
    const r = riders[next++ % riders.length]
    const began = performance.now()
    const { status } = await post(`/api/riders/${r.id}/location`, { lat: near.lat + Math.random() * 0.05, lng: near.lng + Math.random() * 0.05 }, r.token)
    times.push(performance.now() - began)
    if (status !== 200) bad++
  }
}))
times.sort((a, b) => a - b)
const rate = Math.round(times.length / +v.seconds)
console.log(`${rate} pings/s from ${riders.length} riders, p50 ${times[times.length >> 1].toFixed(1)} ms, p99 ${times[Math.floor(times.length * 0.99)].toFixed(1)} ms, ${bad} failed`)
console.log(`Enough for ${(rate * 5).toLocaleString('en')} riders pinging every 5 seconds`)
agent.destroy()
