import { ConfigService } from '@nestjs/config'
import { CloudinaryStorageService } from './cloudinary-storage.service'

describe('CloudinaryStorageService.getSignedUrl', () => {
  const service = new CloudinaryStorageService(
    new ConfigService({
      STORAGE_PROVIDER: 'cloudinary',
      CLOUDINARY_CLOUD_NAME: 'cloud',
      CLOUDINARY_API_KEY: 'key',
      CLOUDINARY_API_SECRET: 'secret',
    }),
  )

  // upload() stores a public file with delivery type `upload` and any other with `authenticated`;
  // a link signed for the other type names an asset that does not exist.
  it('signs a public file as the `upload` type it was stored with', async () => {
    const url = new URL(await service.getSignedUrl('avatars/me', 300, { isPublic: true }))
    expect(url.pathname).toMatch(/\/upload\/s--[^/]+--\//)
    expect(url.pathname).not.toContain('/authenticated/')
  })

  it('signs any other file as `authenticated`', async () => {
    const url = new URL(await service.getSignedUrl('files/report', 300))
    expect(url.pathname).toMatch(/\/authenticated\/s--[^/]+--\//)
  })
})
