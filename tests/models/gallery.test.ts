import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'
import {
  createGalleryItem,
  deleteGalleryItem,
  getGalleryTags
} from '@/models/gallery'

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  create: vi.fn(),
  findUnique: vi.fn(),
  delete: vi.fn(),
  findMany: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  delMany: vi.fn(),
  deleteFromOSS: vi.fn()
}))

vi.mock('@/lib/prisma', () => ({
  default: {
    $queryRaw: mocks.queryRaw,
    gallery: {
      create: mocks.create,
      findUnique: mocks.findUnique,
      delete: mocks.delete,
      findMany: mocks.findMany
    }
  }
}))

vi.mock('@/lib/oss', () => ({
  deleteFromOSS: mocks.deleteFromOSS
}))

vi.mock('@/lib/cache', () => ({
  cacheService: {
    get: mocks.cacheGet,
    set: mocks.cacheSet,
    delMany: mocks.delMany
  },
  cacheKeys: {
    galleryTags: 'gallery:tags',
    galleryCategories: 'gallery:categories',
    galleryStats: 'gallery:stats'
  }
}))

describe('createGalleryItem', () => {
  beforeEach(() => {
    mocks.queryRaw.mockReset().mockResolvedValue([{ gid: 2n }])
    mocks.create.mockReset().mockResolvedValue({ gid: 2 })
  })

  it('serializes tags array to a JSON string', async () => {
    await createGalleryItem({ imagePath: 'a.jpg', tags: ['x', 'y'] })
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ gid: 2, tags: JSON.stringify(['x', 'y']) })
    })
  })

  it('stores null tags when none provided', async () => {
    await createGalleryItem({ imagePath: 'a.jpg' })
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tags: null })
    })
  })

  it('queries a fresh ID after another upload claims the same gid', async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ gid: 2n }]).mockResolvedValueOnce([{ gid: 4n }])
    mocks.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Duplicate entry', {
      code: 'P2002',
      clientVersion: '6.19.3',
      meta: { target: 'PRIMARY' }
    })).mockResolvedValueOnce({ gid: 4 })

    await expect(createGalleryItem({ imagePath: 'a.jpg' })).resolves.toMatchObject({ gid: 4 })
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2)
    expect(mocks.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({ gid: 4 })
    })
    expect(mocks.delMany).toHaveBeenCalledTimes(1)
  })

  it('does not retry database errors unrelated to gid conflicts', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('Connection pool timeout', {
      code: 'P2024',
      clientVersion: '6.19.3'
    })
    mocks.create.mockRejectedValueOnce(error)

    await expect(createGalleryItem({ imagePath: 'a.jpg' })).rejects.toBe(error)
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
    expect(mocks.delMany).not.toHaveBeenCalled()
  })
})

describe('getGalleryTags', () => {
  beforeEach(() => {
    mocks.cacheGet.mockReturnValue(undefined)
  })

  it('parses and de-duplicates tags across rows, skipping malformed JSON', async () => {
    mocks.findMany.mockResolvedValue([
      { tags: JSON.stringify(['travel', 'city']) },
      { tags: JSON.stringify(['city', 'night']) },
      { tags: 'not-json' }
    ])

    const tags = await getGalleryTags()

    expect(tags.sort()).toEqual(['city', 'night', 'travel'])
    expect(mocks.cacheSet).toHaveBeenCalledWith('gallery:tags', tags)
  })

  it('returns the cached value without querying', async () => {
    mocks.cacheGet.mockReturnValue(['cached'])
    const tags = await getGalleryTags()
    expect(tags).toEqual(['cached'])
    expect(mocks.findMany).not.toHaveBeenCalled()
  })
})

describe('deleteGalleryItem', () => {
  it('throws when the gallery item does not exist', async () => {
    mocks.findUnique.mockResolvedValue(null)
    await expect(deleteGalleryItem(404)).rejects.toThrow('相册项不存在')
    expect(mocks.delete).not.toHaveBeenCalled()
  })

  it('deletes the DB record and invalidates aggregate caches', async () => {
    mocks.findUnique.mockResolvedValue({ gid: 1, imagePath: 'a.jpg', thumbnailPath: null })
    mocks.delete.mockResolvedValue({ gid: 1 })

    await deleteGalleryItem(1)

    expect(mocks.delete).toHaveBeenCalledWith({ where: { gid: 1 } })
    expect(mocks.delMany).toHaveBeenCalledWith([
      'gallery:tags',
      'gallery:categories',
      'gallery:stats'
    ])
  })
})
