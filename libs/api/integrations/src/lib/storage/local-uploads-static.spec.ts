import express from 'express'
import * as fs from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
  localUploadsStaticOptions,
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
  let directory: string
  let server: Server
  let origin: string

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-static-'))
    await fs.mkdir(path.join(directory, 'user_avatars', 'u1'), { recursive: true })
    await fs.writeFile(path.join(directory, 'user_avatars', 'u1', 'a.png'), 'png-bytes')
    await fs.writeFile(path.join(directory, 'user_avatars', 'u1', 'old.html'), '<script>1</script>')
    await fs.writeFile(path.join(directory, 'user_avatars', 'u1', 'old.svg'), '<svg/>')
    await fs.writeFile(path.join(directory, 'user_avatars', 'u1', 'index.html'), '<p>index</p>')

    const app = express()
    // The API sets an application-wide policy first; the route must replace it.
    app.use((_req, res, next) => {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'")
      next()
    })
    app.use('/uploads', express.static(directory, localUploadsStaticOptions()))
    server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve))
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('serves an image inline so an <img> can show it', async () => {
    const response = await fetch(`${origin}/uploads/user_avatars/u1/a.png`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('content-disposition')).toBeNull()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
    expect(await response.text()).toBe('png-bytes')
  })

  it.each(['old.html', 'old.svg'])(
    'still serves the stored file %s, as a sandboxed download',
    async name => {
      const response = await fetch(`${origin}/uploads/user_avatars/u1/${name}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toBe('attachment')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toBe(
        LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
      )
    },
  )

  it('serves no directory index and does not redirect a directory', async () => {
    for (const url of ['/uploads/user_avatars/u1/', '/uploads/user_avatars/u1']) {
      const response = await fetch(`${origin}${url}`, { redirect: 'manual' })
      expect(response.status).toBe(404)
    }
  })
})
