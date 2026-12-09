import express from 'express'
import helmet from 'helmet'
import * as fs from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
  localUploadsLinkGuard,
  mountLocalUploads,
  setLocalUploadHeaders,
} from './local-uploads-static'

describe('setLocalUploadHeaders', () => {
  const headersFor = (filePath: string) => {
    const headers: Record<string, string> = {}
    setLocalUploadHeaders({ setHeader: (name, value) => (headers[name] = value) }, filePath)
    return headers
  }

  it.each(['a.png', 'a.jpg', 'a.JPEG', 'a.gif', 'a.webp', '/x/y/a.avif'])(
    'serves %s inline, with nosniff and the sandbox policy',
    filePath => {
      expect(headersFor(filePath)).toEqual({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      })
    },
  )

  it.each([
    'a.html',
    'a.htm',
    'a.svg',
    'a.SVG',
    'a.xml',
    'a.pdf',
    'a.js',
    'a.txt',
    'noext',
    'a.png.html',
  ])('serves %s as a download', filePath => {
    expect(headersFor(filePath)).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': 'attachment',
    })
  })
})

describe('the local uploads route', () => {
  let sandbox: string
  let directory: string
  let server: Server
  let origin: string

  const get = (url: string, init?: RequestInit) =>
    fetch(`${origin}${url}`, { redirect: 'manual', ...init })

  beforeAll(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-static-'))
    directory = path.join(sandbox, 'uploads')
    const avatars = path.join(directory, 'user_avatars', 'u1')
    await fs.mkdir(avatars, { recursive: true })
    await fs.writeFile(path.join(avatars, 'a.png'), 'png-bytes')
    await fs.writeFile(path.join(avatars, 'old.html'), '<script>1</script>')
    await fs.writeFile(path.join(avatars, 'old.svg'), '<svg/>')
    await fs.writeFile(path.join(avatars, 'index.html'), '<p>index</p>')
    await fs.writeFile(path.join(avatars, '.secret.png'), 'dotfile')
    await fs.writeFile(path.join(avatars, 'my file.png'), 'spaced')

    // Links: two that leave the directory (a file and a folder) and one that stays inside.
    const outside = path.join(sandbox, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'private.png'), 'outside-bytes')
    await fs.symlink(path.join(outside, 'private.png'), path.join(avatars, 'link-out.png'))
    await fs.symlink(outside, path.join(directory, 'dir-out'))
    await fs.symlink(path.join(avatars, 'a.png'), path.join(avatars, 'link-in.png'))

    const app = express()
    // The API's own application-wide headers, as apps/api/src/main.ts sets them: the route must
    // replace the policy, which allows inline script.
    app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
          },
        },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
      }),
    )
    mountLocalUploads(app, express.static, directory)
    app.get('/other', (_req, res) => res.send('ok'))
    server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve))
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  it('leaves the application-wide policy on other routes', async () => {
    const response = await get('/other')
    expect(response.headers.get('content-security-policy')).toContain("'unsafe-inline'")
  })

  it('serves an image inline so an <img> on another origin can show it', async () => {
    const response = await get('/uploads/user_avatars/u1/a.png')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('content-disposition')).toBeNull()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(await response.text()).toBe('png-bytes')
  })

  it('serves a file whose stored name needs URL encoding', async () => {
    const response = await get('/uploads/user_avatars/u1/my%20file.png')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('spaced')
  })

  it.each(['old.html', 'old.svg'])(
    'still serves the stored file %s, as a sandboxed download',
    async name => {
      const response = await get(`/uploads/user_avatars/u1/${name}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toBe('attachment')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toBe(
        LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
      )
    },
  )

  it('answers HEAD with the same headers', async () => {
    const response = await get('/uploads/user_avatars/u1/old.html', { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
  })

  it('answers a Range request with the same headers', async () => {
    const response = await get('/uploads/user_avatars/u1/old.html', {
      headers: { Range: 'bytes=0-7' },
    })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('<script>')
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
  })

  it('serves no directory index and does not redirect a directory', async () => {
    for (const url of ['/uploads/user_avatars/u1/', '/uploads/user_avatars/u1']) {
      expect((await get(url)).status).toBe(404)
    }
  })

  it('does not serve a dotfile', async () => {
    expect((await get('/uploads/user_avatars/u1/.secret.png')).status).toBe(404)
  })

  it.each([
    '/uploads/user_avatars/u1/link-out.png',
    '/uploads/dir-out/private.png',
    '/uploads/dir-out/',
  ])('does not follow the link %s out of the directory', async url => {
    const response = await get(url)
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('outside-bytes')
  })

  it('follows a link that stays inside the directory', async () => {
    const response = await get('/uploads/user_avatars/u1/link-in.png')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('png-bytes')
  })

  it.each(['/uploads/%E0%A4%A', '/uploads/..%2f..%2foutside/private.png', '/uploads/missing.png'])(
    'answers %s without serving anything',
    async url => {
      const response = await get(url)
      expect([400, 403, 404]).toContain(response.status)
      expect(await response.text()).not.toContain('outside-bytes')
    },
  )
})

describe('localUploadsLinkGuard', () => {
  it('answers 404 for a path that cannot be decoded, without touching the disk', async () => {
    const end = jest.fn()
    const status = jest.fn().mockReturnValue({ end })
    const next = jest.fn()
    await localUploadsLinkGuard('/nowhere')({ path: '/%E0%A4%A' }, { status }, next)
    expect(status).toHaveBeenCalledWith(404)
    expect(next).not.toHaveBeenCalled()
  })
})

describe('apps/api/src/main.ts', () => {
  it('serves local uploads only through mountLocalUploads', async () => {
    const source = await fs.readFile(
      path.join(__dirname, '../../../../../../apps/api/src/main.ts'),
      'utf8',
    )
    expect(source).toContain('mountLocalUploads(app, express.static, uploadsPath)')
    // No second, unguarded static mount.
    expect(source.match(/express\.static/g)).toHaveLength(1)
  })
})
