import { ConfigService } from '@nestjs/config'
import type { PublicUrlService } from '@nestled-template/api/config'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { UnsafeStoragePathError } from '../storage-path'
import { LocalStorageService } from './local-storage.service'

describe('LocalStorageService', () => {
  let sandbox: string
  let root: string
  let service: LocalStorageService

  const filesUnder = async (directory: string): Promise<string[]> =>
    (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => entry.name)

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-storage-')))
    root = path.join(sandbox, 'api', 'uploads')
    service = new LocalStorageService(
      new ConfigService({ LOCAL_STORAGE_PATH: root, STORAGE_PROVIDER: 'local' }),
      { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
    )
    await service.onModuleInit()
  })

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  describe('upload', () => {
    it('writes inside the root and returns a relative id and URL', async () => {
      const result = await service.upload(Buffer.from('bytes'), {
        filename: 'photo.png',
        mimeType: 'image/png',
        folder: 'user_avatars/u1',
      })

      expect(result.providerFileId).toMatch(/^user_avatars\/u1\/photo-[0-9a-f]{8}\.png$/)
      expect(result.url).toBe(`https://api.example.test/uploads/${result.providerFileId}`)
      expect(result.folder).toBe('user_avatars/u1')
      expect(result.size).toBe(5)
      expect(await fs.readFile(path.join(root, result.providerFileId), 'utf8')).toBe('bytes')
    })

    it('writes to the root when there is no folder', async () => {
      const result = await service.upload(Buffer.from('x'), {
        filename: 'a.png',
        mimeType: 'image/png',
      })
      expect(result.providerFileId).toMatch(/^a-[0-9a-f]{8}\.png$/)
      expect(result.folder).toBeUndefined()
    })

    it.each(['../../web/build/client', '..', 'a/../../b', '/tmp/x', String.raw`..\x`, 'a\0b'])(
      'refuses the folder %j and writes nothing anywhere',
      async folder => {
        await expect(
          service.upload(Buffer.from('x'), { filename: 'x.html', mimeType: 'text/html', folder }),
        ).rejects.toThrow(UnsafeStoragePathError)
        expect(await filesUnder(sandbox)).toEqual([])
        expect(await fs.readdir(sandbox)).toEqual(['api'])
      },
    )

    it('never lets the file name carry a path or unsafe characters', async () => {
      const result = await service.upload(Buffer.from('x'), {
        filename: '../../../evil name.p/h.PNG',
        mimeType: 'image/png',
        folder: 'f',
      })
      expect(result.providerFileId).toMatch(/^f\/h-[0-9a-f]{8}\.png$/)
      expect(await filesUnder(sandbox)).toEqual([result.filename])
    })

    it('refuses a folder that is a symlink out of the root', async () => {
      const outside = path.join(sandbox, 'outside')
      await fs.mkdir(outside)
      await fs.symlink(outside, path.join(root, 'link'))

      await expect(
        service.upload(Buffer.from('x'), {
          filename: 'a.png',
          mimeType: 'image/png',
          folder: 'link',
        }),
      ).rejects.toThrow(UnsafeStoragePathError)
      expect(await fs.readdir(outside)).toEqual([])
    })
  })

  describe('stored files', () => {
    it('still reads, links and deletes a file stored under a folder uploads now refuse', async () => {
      const legacyId = 'old folder/sub.dir/my file (1).html'
      await fs.mkdir(path.join(root, 'old folder', 'sub.dir'), { recursive: true })
      await fs.writeFile(path.join(root, legacyId), 'legacy')

      expect(await service.exists(legacyId)).toBe(true)
      expect(await service.getUrl(legacyId)).toBe(`https://api.example.test/uploads/${legacyId}`)
      expect(await service.getSignedUrl(legacyId, 60)).toBe(
        `https://api.example.test/uploads/${legacyId}`,
      )

      await service.delete(legacyId)
      expect(await service.exists(legacyId)).toBe(false)
    })

    it('delete ignores a file that is already gone', async () => {
      await expect(service.delete('missing/file.png')).resolves.toBeUndefined()
    })

    it('delete reports a failure other than a missing file', async () => {
      await fs.mkdir(path.join(root, 'a-directory'))
      await expect(service.delete('a-directory')).rejects.toThrow()
    })

    it.each(['../../victim.txt', '../victim.txt', 'a/../../../victim.txt'])(
      'refuses to delete, link or probe %j outside the root',
      async id => {
        const victim = path.resolve(root, id)
        await fs.mkdir(path.dirname(victim), { recursive: true })
        await fs.writeFile(victim, 'keep me')

        await expect(service.delete(id)).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getUrl(id)).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getSignedUrl(id, 60)).rejects.toThrow(UnsafeStoragePathError)
        expect(await service.exists(id)).toBe(false)
        expect(await fs.readFile(victim, 'utf8')).toBe('keep me')
      },
    )

    it('refuses an absolute id', async () => {
      const victim = path.join(sandbox, 'victim.txt')
      await fs.writeFile(victim, 'keep me')
      await expect(service.delete(victim)).rejects.toThrow(UnsafeStoragePathError)
      expect(await fs.readFile(victim, 'utf8')).toBe('keep me')
    })
  })

  it('does not create the directory when another provider is active', async () => {
    const other = path.join(sandbox, 'unused')
    const inactive = new LocalStorageService(
      new ConfigService({ LOCAL_STORAGE_PATH: other, STORAGE_PROVIDER: 's3' }),
      { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
    )
    await inactive.onModuleInit()
    await expect(fs.access(other)).rejects.toThrow()
    expect(inactive.getProviderName()).toBe('local')
  })
})
