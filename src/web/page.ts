import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const leaflet = dirname(createRequire(import.meta.url).resolve('leaflet/package.json'))
const here = import.meta.dirname

/** Small enough to keep in memory. The map library is served from here, not from a CDN. */
export async function loadPage() {
  const file = async (path: string, type: string, cache = 'no-cache') => ({ body: await readFile(path, 'utf8'), type: `${type}; charset=utf-8`, cache })
  const image = async (name: string, type: string) => ({ body: await readFile(join(here, 'icons', name)), type, cache: 'public, max-age=3600' })
  return new Map<string, { body: string | Buffer; type: string; cache: string }>([
    ['/', await file(join(here, 'index.html'), 'text/html')],
    ['/live.css', await file(join(here, 'live.css'), 'text/css')],
    ['/live.js', await file(join(here, 'live.js'), 'text/javascript')],
    ['/icons/rider.png', await image('rider.png', 'image/png')],
    ['/icons/customer-table.png', await image('customer-table.png', 'image/png')],
    ['/icons/customer-waving.png', await image('customer-waving.png', 'image/png')],
    ['/icons/bag.png', await image('bag.png', 'image/png')],
    ['/icons/restaurant.svg', await image('restaurant.svg', 'image/svg+xml')],
    ['/leaflet.css', await file(join(leaflet, 'dist/leaflet.css'), 'text/css', 'public, max-age=86400')],
    ['/leaflet.js', await file(join(leaflet, 'dist/leaflet.js'), 'text/javascript', 'public, max-age=86400')],
  ])
}
