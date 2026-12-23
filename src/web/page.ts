import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const leaflet = dirname(createRequire(import.meta.url).resolve('leaflet/package.json'))
const here = import.meta.dirname

/** Small enough to keep in memory. The map library is served from here, not from a CDN. */
export async function loadPage() {
  const file = async (path: string, type: string, cache = 'no-cache') => ({ body: await readFile(path, 'utf8'), type: `${type}; charset=utf-8`, cache })
  return new Map([
    ['/', await file(join(here, 'index.html'), 'text/html')],
    ['/live.css', await file(join(here, 'live.css'), 'text/css')],
    ['/live.js', await file(join(here, 'live.js'), 'text/javascript')],
    ['/leaflet.css', await file(join(leaflet, 'dist/leaflet.css'), 'text/css', 'public, max-age=86400')],
    ['/leaflet.js', await file(join(leaflet, 'dist/leaflet.js'), 'text/javascript', 'public, max-age=86400')],
  ])
}
