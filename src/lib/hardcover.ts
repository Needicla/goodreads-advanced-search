// Imports one page of books from the Hardcover GraphQL API and upserts them
// into MongoDB. Replaces the previous Goodreads shelf scraper — same
// { booksProcessed, reachedEnd, missingRatings } contract, so the tick loop in
// ticker.ts is unchanged apart from which credential it passes in.
//
// Docs: https://docs.hardcover.app/api/getting-started/

import axios from 'axios'
import { Int32 } from 'mongodb'
import { getDb } from './mongodb'

export const HARDCOVER_ENDPOINT = 'https://api.hardcover.app/v1/graphql'

// Hardcover's Hasura layer paginates with limit/offset. Measured against the
// live API: limit=1000 returns in ~1.8s and limit=500 in ~1.0s even at
// offset=200000, both far inside the 30s query timeout. 500 is the chosen
// balance -- it cuts request spend 10x versus 50 while keeping a failed page
// cheap to retry, since a timeout re-fetches the whole page.
export const PAGE_SIZE = 500

// Sentinel job genre meaning "import all books by popularity" rather than
// restricting to one tag.
export const ALL_BOOKS = '*'

export interface ImportResult {
  booksProcessed: number
  reachedEnd: boolean
  missingRatings: number
}

// Thrown on HTTP 429 so the tick loop can requeue instead of failing the job.
export class HardcoverRateLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HardcoverRateLimitError'
  }
}

const IMPORT_QUERY = `
  query ImportBooks($where: books_bool_exp!, $limit: Int!, $offset: Int!) {
    books(
      where: $where
      order_by: [{ users_count: desc }, { id: asc }]
      limit: $limit
      offset: $offset
    ) {
      id
      slug
      title
      rating
      ratings_count
      release_year
      cached_tags
      cached_contributors
      contributions { author { name } }
    }
  }
`

interface HardcoverBook {
  id: number
  slug: string | null
  title: string | null
  rating: number | string | null
  ratings_count: number | null
  release_year: number | null
  cached_tags: unknown
  cached_contributors: unknown
  contributions?: Array<{ author?: { name?: string | null } | null }> | null
}

// ─── Defensive parsers ────────────────────────────────────────────────────────
// cached_tags and cached_contributors are jsonb blobs whose exact shape is not
// contractual (the API is in beta and "heavily in flux" per the docs), so both
// parsers accept several plausible shapes and degrade rather than throw.

function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// Categories worth treating as genres. Hardcover also tags moods, content
// warnings and the like; those would pollute a genre-first UI.
const GENRE_CATEGORIES = new Set(['genre', 'genres'])

function tagToSlug(entry: unknown): string | null {
  if (typeof entry === 'string') return slugify(entry) || null
  if (entry && typeof entry === 'object') {
    const o = entry as Record<string, unknown>
    const raw = o.tagSlug ?? o.slug ?? o.tag ?? o.name
    if (typeof raw === 'string') return slugify(raw) || null
  }
  return null
}

export function parseGenres(cachedTags: unknown): string[] {
  const out: string[] = []
  const push = (v: unknown) => {
    const s = tagToSlug(v)
    if (s && !out.includes(s)) out.push(s)
  }

  if (Array.isArray(cachedTags)) {
    // Flat array — no category information available, so take everything.
    for (const t of cachedTags) push(t)
  } else if (cachedTags && typeof cachedTags === 'object') {
    // Keyed by category name: { "Genre": [...], "Mood": [...] }
    const obj = cachedTags as Record<string, unknown>
    const keys = Object.keys(obj)
    const genreKeys = keys.filter((k) => GENRE_CATEGORIES.has(k.toLowerCase()))
    // Fall back to every category only when no recognisable genre key exists,
    // so an unexpected shape still yields something usable.
    for (const k of genreKeys.length > 0 ? genreKeys : keys) {
      const v = obj[k]
      if (Array.isArray(v)) for (const t of v) push(t)
    }
  }

  return out
}

export function parseAuthor(book: HardcoverBook): string | null {
  const fromJoin = book.contributions?.find((c) => c?.author?.name)?.author?.name
  if (typeof fromJoin === 'string' && fromJoin.trim()) return fromJoin.trim()

  const cached = book.cached_contributors
  const candidates = Array.isArray(cached) ? cached : cached ? [cached] : []
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
    if (c && typeof c === 'object') {
      const o = c as Record<string, any>
      const name = o.name ?? o.author?.name ?? o.author_name
      if (typeof name === 'string' && name.trim()) return name.trim()
    }
  }
  return null
}

export function bookUrl(slug: string | null, id: number): string {
  return slug ? `https://hardcover.app/books/${slug}` : `https://hardcover.app/books/${id}`
}

// ─── Import ───────────────────────────────────────────────────────────────────

export async function importBooksPage(
  tagSlug: string,
  page: number,
  apiToken: string
): Promise<ImportResult> {
  const offset = (page - 1) * PAGE_SIZE

  // book_status_id 1 = OK; excludes deleted, deduped and to-review records.
  const where: Record<string, unknown> = { book_status_id: { _eq: 1 } }
  if (tagSlug !== ALL_BOOKS) {
    where.taggings = { tag: { slug: { _eq: tagSlug } } }
  }

  let response
  try {
    response = await axios.post(
      HARDCOVER_ENDPOINT,
      { query: IMPORT_QUERY, variables: { where, limit: PAGE_SIZE, offset } },
      {
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
          // The docs recommend identifying scripts that use the API.
          'User-Agent': 'goodreads-advanced-search/importer',
        },
        timeout: 30000,
      }
    )
  } catch (err: any) {
    if (err?.response?.status === 429) {
      throw new HardcoverRateLimitError('Hardcover rate limit hit (429)')
    }
    throw err
  }

  // GraphQL reports failures in a 200 body — surface them as real errors.
  const errors = response.data?.errors
  if (Array.isArray(errors) && errors.length > 0) {
    throw new Error(`Hardcover GraphQL error: ${errors.map((e: any) => e?.message).join('; ')}`)
  }

  const raw: HardcoverBook[] = response.data?.data?.books ?? []
  if (raw.length === 0) {
    return { booksProcessed: 0, reachedEnd: true, missingRatings: 0 }
  }

  const now = new Date()
  const ops: object[] = []
  let missingRatings = 0
  let skipped = 0

  // Every genre discovered on this page, registered below so the sidebar can
  // list it. A `*` import discovers thousands of genres that no job ever names.
  const seenGenres = new Set<string>()

  for (const b of raw) {
    const title = b.title?.trim()
    if (!title) {
      skipped++
      continue
    }

    const genres = parseGenres(b.cached_tags)
    // A tag-scoped import always knows one genre for the book, even when
    // cached_tags is empty or unparseable.
    if (tagSlug !== ALL_BOOKS && !genres.includes(tagSlug)) genres.unshift(tagSlug)
    // The books validator requires a non-empty genres array.
    if (genres.length === 0) {
      skipped++
      continue
    }
    for (const g of genres) seenGenres.add(g)

    const author = parseAuthor(b) ?? 'Unknown'
    const sourceUrl = bookUrl(b.slug, b.id)

    const ratingNum = b.rating === null || b.rating === undefined ? null : Number(b.rating)
    const avgRating = ratingNum !== null && Number.isFinite(ratingNum) ? ratingNum : null
    const numRatings = typeof b.ratings_count === 'number' ? b.ratings_count : null
    if (avgRating === null || numRatings === null) missingRatings++

    const $set: Record<string, unknown> = { updatedAt: now }
    if (avgRating !== null) $set.avgRating = avgRating
    if (numRatings !== null) $set.numRatings = new Int32(numRatings)
    // Publication year can be corrected upstream, so refresh it on every pass.
    if (typeof b.release_year === 'number') $set.publishedYear = new Int32(b.release_year)

    // $setOnInsert supplies schema-valid defaults so a document is never
    // written incomplete when a field could not be read.
    const $setOnInsert: Record<string, unknown> = {
      sourceUrl,
      hardcoverId: new Int32(b.id),
      title,
      author,
      firstSeenGenre: tagSlug === ALL_BOOKS ? genres[0] : tagSlug,
      schemaVersion: new Int32(1),
      createdAt: now,
    }
    if (avgRating === null) $setOnInsert.avgRating = 0
    if (numRatings === null) $setOnInsert.numRatings = new Int32(0)

    ops.push({
      updateOne: {
        filter: { sourceUrl },
        update: {
          $setOnInsert,
          $addToSet: { genres: { $each: genres }, genresAutocomplete: { $each: genres } },
          $set,
        },
        upsert: true,
      },
    })
  }

  if (ops.length > 0) {
    const db = await getDb()
    try {
      await db.collection('books').bulkWrite(ops as any, { ordered: false })
    } catch (err: any) {
      // ordered:false — valid documents were written; log the rest, don't crash.
      if (err.name === 'MongoBulkWriteError') {
        // These are upserts, so successful writes land in nUpserted/nModified.
        // nInserted is always 0 here and reporting it reads as a total failure.
        const r = err.result ?? {}
        const written = (r.nUpserted ?? 0) + (r.nModified ?? 0) + (r.nInserted ?? 0)
        const writeErrors = err.writeErrors ?? []
        console.error(
          `[hardcover] ${tagSlug} p${page}: ${written} written, ${writeErrors.length} failed`
        )
        // Without the reason, a recurring validator mismatch is invisible.
        for (const we of writeErrors.slice(0, 3)) {
          const e = we.err ?? we
          console.error(
            `[hardcover]   code=${e.code} ${String(e.errmsg).slice(0, 300)}`
          )
        }
        if (writeErrors.length > 3) {
          console.error(`[hardcover]   ...and ${writeErrors.length - 3} more`)
        }
      } else {
        throw err
      }
    }
  }

  // Register discovered genres so /api/genres can list them. Without this the
  // sidebar only ever shows genres that were explicitly named by a job, which
  // for an ALL_BOOKS import means nothing usable.
  if (seenGenres.size > 0) {
    const db = await getDb()
    const genreOps = [...seenGenres].map((g) => ({
      updateOne: {
        filter: { _id: g as never },
        update: {
          $setOnInsert: {
            schemaVersion: new Int32(1),
            createdAt: now,
            updatedAt: now,
          },
        },
        upsert: true,
      },
    }))
    try {
      await db.collection('genres').bulkWrite(genreOps as never, { ordered: false })
    } catch (err: unknown) {
      // A genre that fails to register costs the sidebar an entry, not the
      // import -- the books themselves are already written.
      const e = err as { name?: string; writeErrors?: unknown[] }
      if (e.name === 'MongoBulkWriteError') {
        console.error(
          `[hardcover] ${tagSlug} p${page}: ${e.writeErrors?.length ?? '?'} genres failed to register`
        )
      } else {
        throw err
      }
    }
  }

  // A short page means the tag is exhausted. Skipped books still consumed an
  // offset slot, so completeness is judged on the raw page length.
  return {
    booksProcessed: raw.length - skipped,
    reachedEnd: raw.length < PAGE_SIZE,
    missingRatings,
  }
}
