import { storageConfigErrors, storageProviderName } from './storage-config'
import { validationSchema } from './validation'

const own = 'a-secret-of-this-installation-'.repeat(3)

describe('storageConfigErrors', () => {
  it.each([
    {},
    { STORAGE_PROVIDER: '' },
    { STORAGE_PROVIDER: 'local' },
    { STORAGE_PROVIDER: ' Local ' },
  ])('refuses local storage in a deployment: %j', env => {
    expect(storageConfigErrors({ NODE_ENV: 'production', ...env }, 'production')).toEqual([
      expect.stringContaining('STORAGE_ALLOW_LOCAL=true'),
    ])
  })

  it('refuses it in a production build whatever NODE_ENV says, and when NODE_ENV is unknown', () => {
    expect(storageConfigErrors({ NODE_ENV: 'development' }, 'production')).toHaveLength(1)
    expect(storageConfigErrors({ NODE_ENV: 'staging' }, null)).toHaveLength(1)
  })

  it.each(['development', 'test'])('allows it under NODE_ENV=%s', NODE_ENV => {
    expect(storageConfigErrors({ NODE_ENV }, null)).toEqual([])
  })

  it('allows it in a deployment that accepts the loss, spelled exactly true', () => {
    const env = { NODE_ENV: 'production', STORAGE_PROVIDER: 'local' }
    expect(storageConfigErrors({ ...env, STORAGE_ALLOW_LOCAL: 'true' }, 'production')).toEqual([])
    expect(storageConfigErrors({ ...env, STORAGE_ALLOW_LOCAL: '1' }, 'production')).toHaveLength(1)
  })

  it.each(['s3', 'gcs', 'cloudinary', 'imagekit', 'S3'])('allows %s in a deployment', name => {
    expect(storageConfigErrors({ STORAGE_PROVIDER: name }, 'production')).toEqual([])
  })

  it('refuses an unknown provider everywhere instead of falling back to local', () => {
    expect(storageConfigErrors({ NODE_ENV: 'development', STORAGE_PROVIDER: 's4' }, null)).toEqual([
      expect.stringContaining('STORAGE_PROVIDER must be one of'),
    ])
  })

  it('reads an unset or blank provider as local', () => {
    expect(storageProviderName({})).toBe('local')
    expect(storageProviderName({ STORAGE_PROVIDER: ' ' })).toBe('local')
  })
})

describe('the startup check', () => {
  const validate = (env: Record<string, string>) =>
    validationSchema.validate(
      { NODE_ENV: 'production', JWT_SECRET: own, ...env },
      { allowUnknown: true, abortEarly: false },
    )

  it('stops the API on local storage in production', () => {
    expect(validate({}).error?.message).toContain('STORAGE_PROVIDER is not set or is "local"')
    expect(validate({ STORAGE_PROVIDER: 's3' }).error).toBeUndefined()
  })

  it('gives every reader the same spelling of the provider', () => {
    expect(validate({ STORAGE_PROVIDER: ' S3 ' }).value.STORAGE_PROVIDER).toBe('s3')
  })

  it('refuses an AWS_S3_PRIVATE that is not true or false', () => {
    expect(validate({ STORAGE_PROVIDER: 's3', AWS_S3_PRIVATE: 'yes' }).error?.message).toContain(
      'AWS_S3_PRIVATE',
    )
  })
})
