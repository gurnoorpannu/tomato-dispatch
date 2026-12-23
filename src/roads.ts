import { readFile } from 'node:fs/promises'
import { distanceM, type Point } from './geo.ts'

/*
 * Streets for the demo riders. Real riders have a phone that finds the way; the demo has this.
 * Dispatch and ETA do not use it. The network is made by scripts/build-roads.ts from
 * OpenStreetMap (ODbL) and treats every street as open in both directions.
 */

/** Mysuru: far enough from the big cities that a test run elsewhere is not affected. */
export const DEMO_CENTRE: Point = { lat: 12.3052, lng: 76.6552 }

export type Roads = { nearest(p: Point): Point; route(from: Point, to: Point): Point[] }

let loaded: Promise<Roads> | null = null
export const roads = () => (loaded ??= load())

async function load(): Promise<Roads> {
  const { places, edges } = JSON.parse(await readFile(new URL('./roads.json', import.meta.url), 'utf8')) as { places: number[]; edges: number[] }
  const at: Point[] = []
  for (let i = 0; i < places.length; i += 2) at.push({ lat: places[i] / 1e5, lng: places[i + 1] / 1e5 })
  const next: { to: number; m: number }[][] = at.map(() => [])
  for (let i = 0; i < edges.length; i += 2) {
    const [a, b] = [edges[i], edges[i + 1]], m = distanceM(at[a], at[b])
    next[a].push({ to: b, m })
    next[b].push({ to: a, m })
  }

  const closest = (p: Point) => {
    let best = 0, bestM = Infinity
    at.forEach((q, i) => { const m = distanceM(p, q); if (m < bestM) { best = i; bestM = m } })
    return best
  }

  /** A*: the shortest way by road, from the place nearest `from` to the place nearest `to`. */
  function route(from: Point, to: Point) {
    const [start, goal] = [closest(from), closest(to)]
    const cost = new Map([[start, 0]]), before = new Map<number, number>(), done = new Set<number>()
    const heap: [number, number][] = [[0, start]] // smallest estimate first
    while (heap.length) {
      const [, here] = pop(heap)
      if (here === goal) break
      if (done.has(here)) continue
      done.add(here)
      for (const { to: n, m } of next[here]) {
        const c = cost.get(here)! + m
        if (c >= (cost.get(n) ?? Infinity)) continue
        cost.set(n, c)
        before.set(n, here)
        push(heap, [c + distanceM(at[n], at[goal]), n])
      }
    }
    const path = [goal]
    while (path[0] !== start) path.unshift(before.get(path[0])!)
    return path.map((i) => at[i])
  }
  return { nearest: (p) => at[closest(p)], route }
}

function push(heap: [number, number][], item: [number, number]) {
  let i = heap.push(item) - 1
  while (i > 0) {
    const up = (i - 1) >> 1
    if (heap[up][0] <= heap[i][0]) return
    ;[heap[up], heap[i]] = [heap[i], heap[up]]
    i = up
  }
}
function pop(heap: [number, number][]) {
  const top = heap[0], last = heap.pop()!
  if (!heap.length) return top
  heap[0] = last
  for (let i = 0; ;) {
    let small = i
    for (const child of [2 * i + 1, 2 * i + 2]) if (child < heap.length && heap[child][0] < heap[small][0]) small = child
    if (small === i) return top
    ;[heap[small], heap[i]] = [heap[i], heap[small]]
    i = small
  }
}

export const lengthM = (way: Point[]) => way.slice(1).reduce((sum, p, i) => sum + distanceM(way[i], p), 0)

/** Drive `metres` along `way`, removing the corners that were passed. Returns the new position. */
export function drive(from: Point, way: Point[], metres: number): Point {
  let here = from
  while (way.length) {
    const m = distanceM(here, way[0])
    if (m > metres) return { lat: here.lat + ((way[0].lat - here.lat) * metres) / m, lng: here.lng + ((way[0].lng - here.lng) * metres) / m }
    metres -= m
    here = way.shift()!
  }
  return here
}
