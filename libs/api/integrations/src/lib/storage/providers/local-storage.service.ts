import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PublicUrlService } from '@nestled-template/api/config'
import { IStorageService, UploadOptions, UploadResult } from '../interfaces'
import {
  assertSafeStorageFolder,
  resolveInsideStorageRoot,
  safeStorageFileExtension,
  safeStorageFilenameStem,
} from '../storage-path'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { v4 as uuidv4 } from 'uuid'

/**
 * ⚠️ WARNING: FOR DEVELOPMENT ONLY
 * Files will be lost on deployment restart (Heroku, Railway, Docker, etc.)
 * For production, use: S3, Cloudinary, ImageKit, or GCS
 */
@Injectable()
export class LocalStorageService implements IStorageService, OnModuleInit {
  private readonly logger = new Logger(LocalStorageService.name)
  private readonly storagePath: string
  private readonly baseUrl: string
  private readonly isActiveProvider: boolean

  constructor(
    private readonly configService: ConfigService,
    private readonly publicUrl: PublicUrlService,
  ) {
    this.storagePath = this.configService.get<string>('LOCAL_STORAGE_PATH', './uploads')
    // Reading the raw API_URL env key is not enough: it is only public when explicitly set to a
    // public origin — an explicit bind address stays a bind address, and an unset value is
    // defaulted from HOST/PORT down to loopback. There is no request at construction
    // time, so this is the config-or-localhost path of the precedence chain.
    this.baseUrl = this.publicUrl.origin()
    this.isActiveProvider = this.configService.get<string>('STORAGE_PROVIDER', 'local') === 'local'
  }

  async onModuleInit() {
    // Only initialize and warn if local storage is the active provider
    if (!this.isActiveProvider) {
      return
    }
    await this.ensureDirectory(this.storagePath)
    this.logger.warn('⚠️  WARNING: Using local storage - files will be lost on restart!')
    this.logger.warn(
      '⚠️  For production, set STORAGE_PROVIDER to: s3, cloudinary, imagekit, or gcs',
    )
  }

  private async ensureDirectory(dirPath: string): Promise<void> {
    try {
      await fs.access(dirPath)
    } catch {
      await fs.mkdir(dirPath, { recursive: true })
    }
  }

  /**
   * The absolute path of a stored file, refused unless it is inside the storage root. Containment
   * only: a file stored under a folder that today's upload rules would not accept is still
   * readable and deletable, as long as it never leaves the root.
   */
  private resolveStoredPath(providerFileId: string): string {
    return resolveInsideStorageRoot(this.storagePath, providerFileId)
  }

  async upload(buffer: Buffer, options: UploadOptions): Promise<UploadResult> {
    // The folder and file name become a filesystem path, so neither is taken as given, whoever
    // the caller is: the folder must pass the allowlist and the name is rebuilt from safe parts.
    const folder = assertSafeStorageFolder(options.folder)
    const uniqueFilename = `${safeStorageFilenameStem(options.filename)}-${uuidv4().split('-')[0]}${safeStorageFileExtension(options.filename)}`
    const relativeFilePath = folder ? `${folder}/${uniqueFilename}` : uniqueFilename
    const filePath = this.resolveStoredPath(relativeFilePath)

    const directory = path.dirname(filePath)
    await fs.mkdir(directory, { recursive: true })
    await this.assertRealPathInsideRoot(directory)

    // `wx` never follows or replaces an existing entry at the destination.
    await fs.writeFile(filePath, buffer, { flag: 'wx' })
    const stats = await fs.stat(filePath)

    return {
      id: uuidv4(),
      provider: 'local',
      providerFileId: relativeFilePath,
      url: `${this.baseUrl}/uploads/${relativeFilePath}`,
      publicUrl: `${this.baseUrl}/uploads/${relativeFilePath}`,
      filename: uniqueFilename,
      mimeType: options.mimeType,
      size: stats.size,
      folder,
      width: options.width,
      height: options.height,
      metadata: options.metadata,
    }
  }

  /** A symlinked folder inside the root must not carry a write out of it. */
  private async assertRealPathInsideRoot(directory: string): Promise<void> {
    const realRoot = await fs.realpath(this.storagePath)
    const realDirectory = await fs.realpath(directory)
    if (realDirectory !== realRoot) {
      resolveInsideStorageRoot(realRoot, path.relative(realRoot, realDirectory))
    }
  }

  async delete(providerFileId: string): Promise<void> {
    const filePath = this.resolveStoredPath(providerFileId)
    try {
      await fs.unlink(filePath)
    } catch (error) {
      // Ignore ENOENT (file not found) errors, throw others
      if (error && typeof error === 'object' && 'code' in error && error.code !== 'ENOENT') {
        throw error
      }
    }
  }

  async getUrl(providerFileId: string): Promise<string> {
    this.resolveStoredPath(providerFileId)
    return `${this.baseUrl}/uploads/${providerFileId}`
  }

  async getSignedUrl(providerFileId: string, _expiresIn: number): Promise<string> {
    return this.getUrl(providerFileId) // Local storage doesn't support true signed URLs
  }

  async exists(providerFileId: string): Promise<boolean> {
    try {
      await fs.access(this.resolveStoredPath(providerFileId))
      return true
    } catch {
      return false
    }
  }

  getProviderName(): string {
    return 'local'
  }
}
