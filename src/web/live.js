const $ = (id) => document.getElementById(id)
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()
const calm = matchMedia('(prefers-reduced-motion: reduce)')
const POLL_MS = 1000

// ---- map ----
const map = L.map('map', { zoomControl: false }).setView([12.3052, 76.6552], 13)
map.attributionControl.setPrefix(false)
L.control.zoom({ position: 'topright' }).addTo(map)
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map)
const canvas = L.canvas({ padding: 0.3 })
const icon = (kind, size, bottom = size / 2) => L.divIcon({ className: 'mark', html: `<i class="pin ${kind}"></i>`, iconSize: [size, size], iconAnchor: [size / 2, bottom] })
// A restaurant stands above its spot, so riders who stop there do not hide it.
const icons = { shop: icon('shop', 40, 48), drop: icon('drop', 32), waving: icon('drop waving', 44), rider: icon('rider', 38) }
/** Two pictures of customers. The order id decides, so an order keeps its picture. */
const customer = (id) => (id.charCodeAt(id.length - 1) % 2 ? icons.waving : icons.drop)

const riders = new Map(), drops = new Map(), shops = new Map()
let followed = true // until the viewer moves the map
let areaKey = ''
map.on('dragstart', () => { followed = false })
let zooming = false // Leaflet moves the markers itself during a zoom
map.on('zoomstart', () => { zooming = true })
map.on('zoomend', () => { zooming = false })
$('map').addEventListener('wheel', () => { followed = false }, { passive: true })

/** Keep `store` equal to `items`: add, update and remove by id. */
function sync(store, items, add, update, remove) {
  const alive = new Set()
  for (const item of items) {
    alive.add(item.id)
    if (store.has(item.id)) update(store.get(item.id), item)
    else store.set(item.id, add(item))
  }
  for (const [id, entry] of store) if (!alive.has(id)) { remove(entry); store.delete(id) }
}

function drawMap(data) {
  const blue = css('--rider')
  const ordersOf = Map.groupBy(data.orders.filter((o) => o.rider), (o) => o.rider)

  sync(riders, data.riders,
    (r) => {
      const dot = L.marker([r.lat, r.lng], { icon: icons.rider, keyboard: false, zIndexOffset: 2000 }).addTo(map)
      const pin = dot.getElement().firstElementChild
      pin.classList.toggle('busy', r.busy)
      const line = L.polyline([], { renderer: canvas, color: blue, weight: 2, opacity: .6, interactive: false }).addTo(map)
      const entry = { dot, pin, line, from: r, to: r, at: 0, target: null, data: r }
      dot.bindTooltip(() => `Rider ${entry.data.id}: ${entry.data.busy ? 'on a delivery' : 'free'}, ${entry.data.load} of ${entry.data.capacity} slots used`)
      return entry
    },
    (entry, r) => {
      const now = entry.dot.getLatLng()
      Object.assign(entry, { from: { lat: now.lat, lng: now.lng }, to: r, at: performance.now(), data: r })
      entry.pin.classList.toggle('busy', r.busy)
      if (Math.abs(r.lng - now.lng) > 1e-5) entry.pin.classList.toggle('west', r.lng < now.lng) // face the way they ride
    },
    (entry) => { entry.dot.remove(); entry.line.remove() })
  for (const [id, entry] of riders) {
    const mine = ordersOf.get(id) ?? []
    const next = mine.find((o) => o.status !== 'PICKED_UP') ?? mine[0]
    entry.target = next ? (next.status === 'PICKED_UP' ? next.drop : next.pickup) : null
  }

  sync(drops, data.orders,
    (o) => {
      const entry = { data: o, mark: L.marker([o.drop.lat, o.drop.lng], { icon: customer(o.id), keyboard: false }).addTo(map) }
      entry.mark.bindTooltip(() => `Order ${entry.data.id}: ${statusWords(entry.data)}`)
      return entry
    },
    (entry, o) => { entry.data = o }, (entry) => entry.mark.remove())
  sync(shops, [...new Map(data.orders.map((o) => [o.restaurant, { id: o.restaurant, ...o.pickup }])).values()],
    (s) => ({ mark: L.marker([s.lat, s.lng], { icon: icons.shop, keyboard: false, zIndexOffset: 1000 }).addTo(map).bindTooltip(`Restaurant ${s.id}`) }),
    () => {}, (entry) => entry.mark.remove())

  const key = data.area ? `${data.area.lat.toFixed(1)},${data.area.lng.toFixed(1)}` : ''
  if (key && key !== areaKey) { areaKey = key; followed = true }
  const points = [...data.riders, ...data.orders.flatMap((o) => [o.pickup, o.drop])].map((p) => [p.lat, p.lng])
  if (followed && points.length) {
    const bounds = L.latLngBounds(points)
    // Move only when something left the view or the view is far too wide, so the map stays still.
    if (!map.getBounds().contains(bounds) || Math.min(15, map.getBoundsZoom(bounds.pad(0.08))) > map.getZoom())
      map.fitBounds(bounds.pad(0.08), { animate: !calm.matches, maxZoom: 15 })
  }
}

/** Glide between the last two positions instead of jumping once a second. */
function frame(now) {
  if (!zooming) for (const entry of riders.values()) {
    const share = calm.matches ? 1 : Math.min(1, (now - entry.at) / (POLL_MS * 1.1))
    const p = [entry.from.lat + (entry.to.lat - entry.from.lat) * share, entry.from.lng + (entry.to.lng - entry.from.lng) * share]
    entry.dot.setLatLng(p)
    entry.line.setLatLngs(entry.target ? [p, [entry.target.lat, entry.target.lng]] : [])
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)

// ---- panel ----
const statusWords = (o) => ({
  PLACED: 'placed', ACCEPTED: 'being prepared', READY: o.rider ? 'rider going to the restaurant' : 'waiting for a rider', PICKED_UP: 'on the way to the customer',
})[o.status] ?? o.status.toLowerCase()

const metres = (m) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`)
function sentence(e) {
  const nearer = e.nearer_full ? `. ${e.nearer_full} nearer rider${e.nearer_full > 1 ? 's were' : ' was'} full` : ''
  return {
    OFFERED: `Order ${e.order} offered to rider ${e.rider}, ${metres(e.distance_m ?? 0)} away${nearer}`,
    ASSIGNED: `Rider ${e.rider} accepted order ${e.order}`,
    OFFER_EXPIRED: `Rider ${e.rider} did not answer in time, so order ${e.order} moves on`,
    OFFER_DECLINED: `Rider ${e.rider} declined, so order ${e.order} moves on`,
    PICKED_UP: `Order ${e.order} picked up`,
    DELIVERED: `Order ${e.order} delivered`,
    CANCELLED: `Order ${e.order} cancelled`,
  }[e.type]
}
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text })
const row = (tag, ...cells) => { const el = document.createElement(tag); el.append(...cells); return el }
const count = new Intl.NumberFormat()
let newest = null

function drawPanel({ totals, orders, feed, demo }) {
  const check = totals.invariants
  const made = Object.values(totals.orders).reduce((a, b) => a + b, 0)
  $('two-riders').textContent = count.format(check.orders_with_two_riders)
  $('two-riders').classList.toggle('bad', check.orders_with_two_riders > 0)
  $('over').textContent = count.format(check.riders_over_capacity)
  const holds = check.orders_with_two_riders === 0 && check.riders_over_capacity === 0
  $('verdict').classList.toggle('bad', !holds)
  $('verdict').replaceChildren(element('b', holds ? '✓ Holds' : '✕ Broken'), ` across all ${count.format(made)} orders. Recounted from the database every 3 seconds.`)

  $('online').textContent = count.format(totals.riders_online)
  $('progress').textContent = count.format(orders.length)
  $('delivered').textContent = count.format(totals.orders.DELIVERED ?? 0)
  const p50 = totals.seconds_to_first_offer.p50
  $('speed').textContent = p50 === null ? '–' : p50 < 1 ? `${Math.max(1, Math.round(p50 * 1000))} ms` : `${p50.toFixed(1)} s`

  $('demo').disabled = demo.running
  $('demo').textContent = demo.running ? 'Demo running' : 'Run a demo'

  if (feed.length && feed[0].id !== newest) {
    newest = feed[0].id
    $('feed').replaceChildren(...feed.map((e) => row('li', element('span', sentence(e)), element('time', clock.format(new Date(e.at))))))
  }
  $('table').replaceChildren(...orders.map((o) => row('tr', element('td', o.id), element('td', statusWords(o)), element('td', o.rider ?? '–'))))
}

$('demo').addEventListener('click', async () => {
  $('demo').disabled = true
  followed = true
  try {
    const res = await fetch('/api/demo', { method: 'POST' })
    if (!res.ok) throw new Error()
    $('demo').textContent = 'Demo running'
  } catch {
    $('demo').disabled = false
    $('note').textContent = 'The demo could not start. Try again in a minute.'
  }
})

let failed = 0
async function poll() {
  if (!document.hidden) {
    try {
      const res = await fetch('/api/live')
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      drawMap(data)
      drawPanel(data)
      failed = 0
    } catch (err) {
      if (++failed === 3) {
        $('verdict').textContent = 'Connection lost. Trying again; the numbers above may be old.'
        console.error(err)
      }
    }
  }
  setTimeout(poll, failed ? Math.min(10_000, POLL_MS * 2 ** failed) : POLL_MS)
}
poll()
