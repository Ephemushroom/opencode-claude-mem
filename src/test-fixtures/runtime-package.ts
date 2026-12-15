import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import manifest from '../../package.json'

// Serve the actual pack artifact under its bare npm name, never the published old release.
export async function serveRuntimePackage(root: string) {
  const archive = join(root, 'plugin.tgz')
  const pack = Bun.spawn(
    [process.execPath, 'pm', 'pack', '--filename', archive, '--ignore-scripts', '--quiet'],
    { cwd: resolve(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' }
  )
  const [code, stderr] = await Promise.all([pack.exited, new Response(pack.stderr).text()])
  assert.equal(code, 0, stderr)
  let downloads = 0
  const paths: string[] = []
  const registry = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    // Don't drop the PTY host's install request before the upstream 30s deadline.
    idleTimeout: 35,
    async fetch(request) {
      const url = new URL(request.url)
      const path = decodeURIComponent(url.pathname)
      paths.push(path)
      if (path === '/mem-tui-fixture' || path.startsWith('/mem-tui-fixture/')) {
        const version = {
          name: 'mem-tui-fixture',
          version: '1.0.0',
          type: 'module',
          exports: { './tui': './open-session.js' },
          dist: { tarball: `${url.origin}/helper.tgz` },
        }
        return Response.json(
          path === '/mem-tui-fixture'
            ? {
                name: version.name,
                'dist-tags': { latest: '1.0.0' },
                versions: { '1.0.0': version },
              }
            : version
        )
      }
      if (path === '/helper.tgz') {
        return new Response(Bun.file(join(root, 'helper.tgz')))
      }
      if (path === '/plugin.tgz') {
        downloads++
        return new Response(Bun.file(archive))
      }
      if (path === `/${manifest.name}` || path.startsWith(`/${manifest.name}/`)) {
        const version = { ...manifest, dist: { tarball: `${url.origin}/plugin.tgz` } }
        return Response.json(
          path === `/${manifest.name}`
            ? {
                name: manifest.name,
                'dist-tags': { latest: manifest.version },
                versions: { [manifest.version]: version },
              }
            : version
        )
      }
      const response = await fetch(`https://registry.npmjs.org${url.pathname}${url.search}`, {
        signal: AbortSignal.timeout(30000),
      })
      // Bun decompresses fetch bodies; forwarding Content-Encoding would decode twice.
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: { 'Content-Type': response.headers.get('Content-Type') ?? 'application/json' },
      })
    },
  })
  const { origin } = registry.url
  return {
    name: manifest.name,
    env: {
      npm_config_registry: origin,
      NPM_CONFIG_REGISTRY: origin,
      BUN_INSTALL_CACHE_DIR: join(root, 'bun-cache'),
    },
    get downloads() {
      return downloads
    },
    /** Every path requested so far, in order. */
    get paths(): readonly string[] {
      return paths
    },
    close: () => registry.stop(true),
  }
}
