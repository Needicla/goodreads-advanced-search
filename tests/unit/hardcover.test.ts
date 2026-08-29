import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import axios from 'axios'
import { importBooksPage, parseGenres, HardcoverRateLimitError, ALL_BOOKS } from '@/lib/hardcover'
import { getDb } from '@/lib/mongodb'
import { makeDb, makeCollection, type MockCollection } from '../helpers/mockDb'
import { REAL_CACHED_TAGS } from '../helpers/hardcoverPayload'

vi.mock('axios', () => ({ default: { post: vi.fn() } }))
vi.mock('@/lib/mongodb', () => ({ getDb: vi.fn() }))

const post = (axios as unknown as { post: Mock }).post

let books: MockCollection
let genres: MockCollection

function apiBook(overrides: Record<string, unknown> = {}) {
  return {
    id: 101,
    slug: 'dune',
    title: 'Dune',
    rating: 4.25,
    ratings_count: 1200,
    release_year: 1965,
    cached_tags: { Genre: [{ tag: 'Science Fiction', tagSlug: 'science-fiction' }] },
    cached_contributors: null,
    contributions: [{ author: { name: 'Frank Herbert' } }],
    ...overrides,
  }
}

function respond(list: unknown[]) {
  post.mockResolvedValue({ data: { data: { books: list } } })
}

beforeEach(() => {
  vi.clearAllMocks()
  books = makeCollection()
  genres = makeCollection()
  ;(getDb as Mock).mockResolvedValue(makeDb({ books, genres }))
})

describe('parseGenres', () => {
  it('reads the Genre category and ignores moods and content warnings', () => {
    expect(
      parseGenres({
        Genre: [{ tagSlug: 'fantasy' }, { tagSlug: 'epic-fantasy' }],
        Mood: [{ tagSlug: 'adventurous' }],
        'Content Warning': [{ tagSlug: 'violence' }],
      })
    ).toEqual(['fantasy', 'epic-fantasy'])
  })

  it('falls back to every category when none is recognisably a genre', () => {
    expect(parseGenres({ Unknown: [{ tagSlug: 'weird' }] })).toEqual(['weird'])
  })

  it('slugifies tag names when no slug is supplied', () => {
    expect(parseGenres({ Genre: [{ tag: "Children's Literature" }] })).toEqual(['childrens-literature'])
  })

  it('accepts a flat array and dedupes', () => {
    expect(parseGenres(['Fantasy', 'fantasy', { tagSlug: 'scifi' }])).toEqual(['fantasy', 'scifi'])
  })

  it('returns nothing for null or unexpected shapes rather than throwing', () => {
    expect(parseGenres(null)).toEqual([])
    expect(parseGenres(42)).toEqual([])
  })
})

// Guards the assumption the whole importer rests on: that Hardcover keys
// cached_tags by category name and exposes a "Genre" category distinct from
// Tag / Mood / Content Warning.
describe('parseGenres against real Hardcover payloads', () => {
  it('extracts only Genre-category slugs from every captured book', () => {
    for (const { title, cached_tags: tags } of REAL_CACHED_TAGS) {
      const genres = parseGenres(tags)
      const expected = (tags as Record<string, { tagSlug: string }[]>).Genre.map((g) => g.tagSlug)
      expect(genres, title).toEqual(expected)
      expect(genres.length, title).toBeGreaterThan(0)
    }
  })

  it('excludes mood and content-warning tags that share the same blob', () => {
    for (const { title, cached_tags: tags } of REAL_CACHED_TAGS) {
      const genres = parseGenres(tags)
      const t = tags as Record<string, { tagSlug: string }[]>
      for (const category of ['Tag', 'Mood', 'Content Warning']) {
        for (const entry of t[category] ?? []) {
          expect(genres, `${title} leaked ${category}:${entry.tagSlug}`).not.toContain(entry.tagSlug)
        }
      }
    }
  })
})

describe('importBooksPage', () => {
  it('sends a tag-scoped query with limit/offset paging and a bearer token', async () => {
    respond([apiBook()])
    await importBooksPage('science-fiction', 3, 'tok')

    const [url, body, config] = post.mock.calls[0]
    expect(url).toBe('https://api.hardcover.app/v1/graphql')
    expect(config.headers.Authorization).toBe('Bearer tok')
    expect(body.variables.limit).toBe(500)
    expect(body.variables.offset).toBe(1000) // page 3 → (3-1) * 500
    expect(body.variables.where).toEqual({
      book_status_id: { _eq: 1 },
      taggings: { tag: { slug: { _eq: 'science-fiction' } } },
    })
  })

  it('omits the tag clause for an all-books import', async () => {
    respond([apiBook()])
    await importBooksPage(ALL_BOOKS, 1, 'tok')
    expect(post.mock.calls[0][1].variables.where).toEqual({ book_status_id: { _eq: 1 } })
  })

  it('upserts on sourceUrl and writes publishedYear as a BSON int', async () => {
    respond([apiBook()])
    await importBooksPage('science-fiction', 1, 'tok')

    const [ops] = books.bulkWrite.mock.calls[0]
    const { filter, update } = ops[0].updateOne
    expect(filter).toEqual({ sourceUrl: 'https://hardcover.app/books/dune' })
    expect(update.$set.publishedYear.valueOf()).toBe(1965)
    expect(update.$set.publishedYear._bsontype).toBe('Int32')
    expect(update.$setOnInsert.title).toBe('Dune')
    expect(update.$setOnInsert.author).toBe('Frank Herbert')
    expect(update.$setOnInsert.sourceUrl).toBe('https://hardcover.app/books/dune')
  })

  it('never sets genres via $setOnInsert — $addToSet owns those paths', async () => {
    respond([apiBook()])
    await importBooksPage('science-fiction', 1, 'tok')

    const { update } = books.bulkWrite.mock.calls[0][0][0].updateOne
    expect(update.$setOnInsert.genres).toBeUndefined()
    expect(update.$setOnInsert.genresAutocomplete).toBeUndefined()
    expect(update.$addToSet.genres.$each).toContain('science-fiction')
  })

  it('adds the requested tag when cached_tags omits it', async () => {
    respond([apiBook({ cached_tags: null })])
    await importBooksPage('space-opera', 1, 'tok')

    const { update } = books.bulkWrite.mock.calls[0][0][0].updateOne
    expect(update.$addToSet.genres.$each).toEqual(['space-opera'])
  })

  it('omits publishedYear when Hardcover has no release_year', async () => {
    respond([apiBook({ release_year: null })])
    await importBooksPage('science-fiction', 1, 'tok')

    const { update } = books.bulkWrite.mock.calls[0][0][0].updateOne
    expect(update.$set.publishedYear).toBeUndefined()
    expect(update.$setOnInsert.publishedYear).toBeUndefined()
  })

  it('defaults a missing rating to 0 on insert and counts it as missing', async () => {
    respond([apiBook({ rating: null })])
    const result = await importBooksPage('science-fiction', 1, 'tok')

    const { update } = books.bulkWrite.mock.calls[0][0][0].updateOne
    expect(update.$setOnInsert.avgRating).toBe(0)
    expect(update.$set.avgRating).toBeUndefined()
    expect(result.missingRatings).toBe(1)
  })

  it('skips books with no usable genre rather than writing an invalid document', async () => {
    respond([apiBook({ cached_tags: null }), apiBook({ id: 2, slug: 'b', cached_tags: { Genre: [{ tagSlug: 'x' }] } })])
    const result = await importBooksPage(ALL_BOOKS, 1, 'tok')

    expect(books.bulkWrite.mock.calls[0][0]).toHaveLength(1)
    expect(result.booksProcessed).toBe(1)
  })

  it('falls back to cached_contributors, then to Unknown, for the author', async () => {
    respond([
      apiBook({ contributions: [], cached_contributors: [{ author: { name: 'Cached Name' } }] }),
      apiBook({ id: 2, slug: 'b', contributions: null, cached_contributors: null }),
    ])
    await importBooksPage('science-fiction', 1, 'tok')

    const ops = books.bulkWrite.mock.calls[0][0]
    expect(ops[0].updateOne.update.$setOnInsert.author).toBe('Cached Name')
    expect(ops[1].updateOne.update.$setOnInsert.author).toBe('Unknown')
  })

  it('reports reachedEnd only on a short page', async () => {
    respond(Array.from({ length: 500 }, (_, i) => apiBook({ id: i, slug: `b${i}` })))
    expect((await importBooksPage('science-fiction', 1, 'tok')).reachedEnd).toBe(false)

    respond([apiBook()])
    expect((await importBooksPage('science-fiction', 2, 'tok')).reachedEnd).toBe(true)
  })

  it('reports reachedEnd and writes nothing for an empty page', async () => {
    respond([])
    const result = await importBooksPage('science-fiction', 9, 'tok')
    expect(result).toEqual({ booksProcessed: 0, reachedEnd: true, missingRatings: 0 })
    expect(books.bulkWrite).not.toHaveBeenCalled()
  })

  it('throws HardcoverRateLimitError on a 429 so the job can be requeued', async () => {
    post.mockRejectedValue({ response: { status: 429 } })
    await expect(importBooksPage('science-fiction', 1, 'tok')).rejects.toBeInstanceOf(
      HardcoverRateLimitError
    )
  })

  it('surfaces GraphQL errors returned inside a 200 response', async () => {
    post.mockResolvedValue({ data: { errors: [{ message: 'field not found' }] } })
    await expect(importBooksPage('science-fiction', 1, 'tok')).rejects.toThrow('field not found')
  })
})

// The genres collection drives the sidebar. It used to be written only by the
// jobs route, which registers the job's own genre -- so an ALL_BOOKS import
// discovered thousands of genres and registered none of them, leaving the
// sidebar empty except for a literal "*".
describe('genre registration', () => {
  it('registers every genre discovered on the page', async () => {
    respond([
      apiBook({ cached_tags: { Genre: [{ tagSlug: 'scifi' }, { tagSlug: 'classics' }] } }),
      apiBook({ id: 2, slug: 'b', cached_tags: { Genre: [{ tagSlug: 'horror' }] } }),
    ])
    await importBooksPage(ALL_BOOKS, 1, 'tok')

    const registered = genres.bulkWrite.mock.calls[0][0].map(
      (op: any) => op.updateOne.filter._id
    )
    expect(registered.sort()).toEqual(['classics', 'horror', 'scifi'])
  })

  it('deduplicates a genre shared by several books on one page', async () => {
    respond([
      apiBook({ cached_tags: { Genre: [{ tagSlug: 'scifi' }] } }),
      apiBook({ id: 2, slug: 'b', cached_tags: { Genre: [{ tagSlug: 'scifi' }] } }),
    ])
    await importBooksPage(ALL_BOOKS, 1, 'tok')

    expect(genres.bulkWrite.mock.calls[0][0]).toHaveLength(1)
  })

  it('upserts genres without rewriting createdAt on ones already known', async () => {
    respond([apiBook()])
    await importBooksPage(ALL_BOOKS, 1, 'tok')

    const { update, upsert } = genres.bulkWrite.mock.calls[0][0][0].updateOne
    expect(upsert).toBe(true)
    expect(update.$setOnInsert.schemaVersion.valueOf()).toBe(1)
    expect(update.$set).toBeUndefined()
  })

  it('does not register a genre for a book that was skipped', async () => {
    respond([apiBook({ cached_tags: null })])
    await importBooksPage(ALL_BOOKS, 1, 'tok')

    expect(genres.bulkWrite).not.toHaveBeenCalled()
  })
})
