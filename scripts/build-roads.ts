/**
 * Makes src/roads.json, the street network the demo riders drive on, from OpenStreetMap.
 * Run it only to change the area: the result is committed, so the server needs no routing service.
 *
 *   node scripts/build-roads.ts [saved-overpass-answer.json]
 *
 * Map data (c) OpenStreetMap contributors, ODbL: https://www.openstreetmap.org/copyright
 */
import { readFile, writeFile } from 'node:fs/promises'
import { distanceM, type Point } from '../src/geo.ts'
import { DEMO_CENTRE as c } from '../src/roads.ts'

const HALF = { lat: 0.033, lng: 0.036 } // reaches the furthest customer of the demo
const KEEP_M = 4 // a bend smaller than this cannot be seen on the map
const box = [c.lat - HALF.lat, c.lng - HALF.lng, c.lat + HALF.lat, c.lng + HALF.lng].map((n) => n.toFixed(4)).join(',')
const query = `[out:json][timeout:60];way[highway~"^(trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$"][access!~"^(private|no)$"](${box});out body;>;out skel qt;`

async function download() {
  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST', body: new URLSearchParams({ data: query }), headers: { 'user-agent': 'road-network-build-script/1.0' },
  })
  if (!res.ok) throw new Error(`Overpass answered ${res.status}`)
  return res.text()
}
type Element = { type: string; id: number; lat: number; lon: number; nodes: number[] }
const { elements } = JSON.parse(process.argv[2] ? await readFile(process.argv[2], 'utf8') : await download()) as { elements: Element[] }
const at = new Map<number, Point>(elements.filter((e) => e.type === 'node').map((e) => [e.id, { lat: e.lat, lng: e.lon }]))
const inBox = (id: number) => Math.abs(at.get(id)!.lat - c.lat) <= HALF.lat && Math.abs(at.get(id)!.lng - c.lng) <= HALF.lng

// Cut each way where it leaves the box.
const lines: number[][] = []
for (const way of elements.filter((e) => e.type === 'way')) {
  let line: number[] = []
  for (const id of way.nodes) {
    if (inBox(id)) line.push(id)
    else { if (line.length > 1) lines.push(line); line = [] }
  }
  if (line.length > 1) lines.push(line)
}

const uses = new Map<number, number>()
for (const line of lines) for (const id of line) uses.set(id, (uses.get(id) ?? 0) + 1)

/** Douglas-Peucker on one stretch between junctions. */
function simplify(ids: number[]): number[] {
  const [a, b] = [at.get(ids[0])!, at.get(ids.at(-1)!)!]
  let worst = 0, index = 0
  const kx = 111320 * Math.cos((a.lat * Math.PI) / 180), ky = 111320
  const [bx, by] = [(b.lng - a.lng) * kx, (b.lat - a.lat) * ky], len2 = bx * bx + by * by
  for (let i = 1; i < ids.length - 1; i++) {
    const p = at.get(ids[i])!, x = (p.lng - a.lng) * kx, y = (p.lat - a.lat) * ky
    const t = len2 ? Math.max(0, Math.min(1, (x * bx + y * by) / len2)) : 0
    const off = Math.hypot(x - t * bx, y - t * by)
    if (off > worst) { worst = off; index = i }
  }
  return worst <= KEEP_M ? [ids[0], ids.at(-1)!] : [...simplify(ids.slice(0, index + 1)), ...simplify(ids.slice(index)).slice(1)]
}
const links = new Map<number, Set<number>>()
const join = (a: number, b: number) => { if (a !== b) (links.get(a) ?? links.set(a, new Set()).get(a)!).add(b) }
for (const line of lines) {
  let from = 0
  for (let i = 1; i < line.length; i++) {
    if (i < line.length - 1 && uses.get(line[i])! < 2) continue
    const kept = simplify(line.slice(from, i + 1))
    for (let k = 1; k < kept.length; k++) { join(kept[k - 1], kept[k]); join(kept[k], kept[k - 1]) }
    from = i
  }
}

// Only the biggest connected part, so every place can be reached from every other.
let best: number[] = []
const seen = new Set<number>()
for (const start of links.keys()) {
  if (seen.has(start)) continue
  const part = [start]
  seen.add(start)
  for (const id of part) for (const next of links.get(id)!) if (!seen.has(next)) { seen.add(next); part.push(next) }
  if (part.length > best.length) best = part
}
best.sort((a, b) => at.get(a)!.lat - at.get(b)!.lat || at.get(a)!.lng - at.get(b)!.lng)
const number = new Map(best.map((id, i) => [id, i]))
const edges = best.flatMap((id, i) => [...links.get(id)!].map((n) => number.get(n)!).filter((n) => n > i).flatMap((n) => [i, n]))
const places = best.flatMap((id) => [Math.round(at.get(id)!.lat * 1e5), Math.round(at.get(id)!.lng * 1e5)])
await writeFile(new URL('../src/roads.json', import.meta.url), JSON.stringify({
  source: 'OpenStreetMap contributors, ODbL, https://www.openstreetmap.org/copyright', places, edges,
}) + '\n')
let metres = 0
for (let i = 0; i < edges.length; i += 2) metres += distanceM(at.get(best[edges[i]])!, at.get(best[edges[i + 1]])!)
console.log(`${best.length} places, ${edges.length / 2} stretches, ${Math.round(metres / 1000)} km of road; ${links.size - best.length} places not connected`)
