# import-architecture.md

## Scope

Book data comes from the **Hardcover GraphQL API**, not from scraping. Imports are strictly limited to admin-triggered jobs.

Hardcover's API docs: <https://docs.hardcover.app/api/getting-started/>

---

## Endpoint and auth

```
POST https://api.hardcover.app/v1/graphql
Authorization: Bearer <HARDCOVER_API_TOKEN>
```

The token is a **Personal Access Token** created from your Hardcover account settings (Settings → Hardcover API → New API Key). It is stored in `appConfig.hardcoverToken` in MongoDB — not in an env var — and is editable from the admin panel.

The token acts as your user. Per Hardcover's docs it must never be exposed to a browser; every request in this app is made from a server route.

---

## Query

One top-level query per tick, paginated with `limit`/`offset`:

```graphql
query ImportBooks($where: books_bool_exp!, $limit: Int!, $offset: Int!) {
  books(
    where: $where
    order_by: [{ users_count: desc }, { id: asc }]
    limit: $limit
    offset: $offset
  ) {
    id slug title rating ratings_count release_year
    cached_tags cached_contributors
    contributions { author { name } }
  }
}
```

* `where` always includes `book_status_id: { _eq: 1 }` (status OK — excludes deleted, deduped and to-review records)
* A tag-scoped job adds `taggings: { tag: { slug: { _eq: <job.genre> } } }`
* The job genre `*` (`ALL_BOOKS`) omits the tag clause and imports everything by popularity
* `id: asc` is a tiebreaker — without it, deep `offset` paging over equal `users_count` can skip or duplicate rows

---

## Request constraints

Hardcover's published limits:

| Plan | Daily | Burst | Per minute |
|---|---|---|---|
| Free | 5,000 | 10 | 60 |
| Supporter | 50,000 | 15 | 60 |

* Default `appConfig.rateLimitMs` is **1100ms** — inside the 60/min limit without draining the burst bucket
* A single request may contain at most **5 top-level queries**; this app sends 1
* Query timeout is 30 seconds; the axios timeout matches
* `_like`, `_ilike`, `_regex`, `_similar` and their negations are **disabled** by Hardcover — text search stays in Atlas Search against our own mirror, not the API

Measured page sizes against the live API (books ordered by `users_count desc`):

| `limit` | Latency | Notes |
|---|---|---|
| 500 @ offset 0 | ~1.0s | |
| 1000 @ offset 0 | ~1.8s | accepted, no error |
| 500 @ offset 200,000 | ~1.2s | deep offsets do not degrade |

`PAGE_SIZE` is **500**. Hardcover accepts at least 1000, but 500 keeps a failed
page cheap to retry — a timeout re-fetches the entire page. At 500 books per
request the free daily limit is ~2.5M books/day, so request quota is no longer
the binding constraint; data quality in the long tail is (see below).

---

## Metadata coverage decays with popularity rank

Sampled from the live API, 500 books at a time, ordered by `users_count desc`:

| Popularity rank | Missing `release_year` | Missing a `Genre` tag |
|---|---|---|
| 0 – 1,000 | 0% | 0% |
| ~50,000 | 3.6% | 26% |
| ~200,000 | 11% | **54%** |

Books with no `Genre` tag are skipped outright, and books with no `release_year`
are invisible to any bounded year filter. So the effective yield of an import
falls off a cliff well before the request quota does:

* The first ~25,000 books cost 50 requests and are essentially fully annotated
* Past ~200,000 the importer discards more books than it keeps

This is why `maxPage` matters more than the daily limit. Import the popular head
first; the tail costs the same requests and returns progressively less usable
data.

---

## Import lifecycle (per tick)

Each tick processes **one page**:

1. Load oldest `queued` or `running` job from `scrapeJobs`
2. Check rate limit against `lastRequestAt` — return `rate_limited` if too soon
3. Mark job `running`, stamp `lastRequestAt`
4. POST the GraphQL query with `offset = (currentPage - 1) * PAGE_SIZE`
5. Map each book to an upsert (see below)
6. Bulk upsert into MongoDB (`ordered: false` — partial failures don't abort the page)
7. Stop condition:
   - Zero books → mark job `done`
   - Fewer than `PAGE_SIZE` books → process them, then mark job `done`
   - `currentPage` ≥ `maxPage` → mark job `done`
8. Advance `currentPage` and `pagesScraped`, mark job `running` for next tick

---

## Book upsert logic

Books are keyed by `sourceUrl` (`https://hardcover.app/books/{slug}`, unique index):

* **New book**: `$setOnInsert` creates the full document; `$addToSet` adds genres
* **Existing book**: `$addToSet` appends genres; `$set` refreshes `avgRating`, `numRatings`, `publishedYear`, `updatedAt`
* `publishedYear` comes from `release_year` and is refreshed on every pass, since it can be corrected upstream
* Books with no parseable genre are **skipped** — the `books` validator requires a non-empty `genres` array
* Genres only ever accumulate — they are never removed from a book record

`$setOnInsert` and `$addToSet` never target the same path (MongoDB rejects that), so `genres` and `genresAutocomplete` are `$addToSet`-only.

---

## Genre registration

The `genres` collection drives the sidebar; the `genres` array on each book
drives filtering. They are populated by different code, and both are required.

* The **jobs route** registers the genre a job names. `*` (`ALL_BOOKS`) is a
  sentinel, not a genre, and is deliberately not registered -- doing so puts a
  literal `*` in the sidebar
* The **importer** registers every genre it discovers in `cached_tags`

Without the second, an `ALL_BOOKS` import writes thousands of genres onto books
and registers none of them, so the sidebar comes up empty while filtering by a
known slug still works. Genres are `$setOnInsert`-only upserts, so re-importing
never rewrites `createdAt`.

Hardcover's tag vocabulary is uncurated -- expect UUIDs, bare numbers and date
ranges among the ~5,400 slugs a 25k import discovers. The sidebar sorts by facet
count, so real genres surface and the noise sinks.

---

## Parsing jsonb defensively

`cached_tags` and `cached_contributors` are `jsonb` blobs whose exact shape is not contractual — Hardcover's docs describe the API as in beta and "heavily in flux". Both parsers in `src/lib/hardcover.ts` accept several plausible shapes and degrade to an empty result rather than throwing:

* **`parseGenres`** — handles a category-keyed object (`{ "Genre": [...], "Mood": [...] }`) and a flat array. Only the `Genre` category is taken, so moods and content warnings don't pollute a genre-first UI; if no recognisable genre key exists it falls back to every category. Tag slugs are preferred, with a slugified tag name as backup.
* **`parseAuthor`** — prefers the `contributions → author → name` join, then `cached_contributors` in several shapes, then `'Unknown'`.

If Hardcover changes these shapes, `tests/unit/hardcover.test.ts` is where that breaks first.

---

## Resilience

| Scenario | Behaviour |
|---|---|
| HTTP 429 | `HardcoverRateLimitError` → job reverts to `queued`, same page retried |
| Request timeout | Job reverts to `queued`, same page retried next tick |
| GraphQL `errors` in a 200 body | Raised as a real error; job marked `failed` |
| Partial page validation failure | Valid docs written, errors logged, job continues |
| Other non-timeout error | Job marked `failed`, error stored |
| Book with no genre | Skipped, excluded from `booksProcessed` |
| Missing rating | Logged in `missingRatings`; defaults to 0 on insert |

---

## Background ticker

Unchanged from the scraper era. Started once via Next.js `instrumentation.ts` when the server process boots, then loops indefinitely:

* Jobs active → tick immediately after each successful page (500ms pause)
* Rate limited → wait out the remaining window before retrying
* No jobs → check again in 30 seconds (silent — no log spam)

On Vercel (serverless), the ticker only runs during active requests. For continuous unattended importing, ping `POST /api/admin/tick` from an external cron service.

---

## Usage terms worth knowing

From Hardcover's API docs and policies page:

* The API is **beta**; tokens may be reset without notice
* Queries are for backend use only — **never** from a browser
* At the time of writing the docs state the API is "only for offline use… you can only access this API from localhost or APIs", with site allowlisting still a future plan. A public deployment is ahead of what Hardcover currently sanctions
* Hardcover claims no copyright over book data, but **user-owned data** (reviews, individual ratings, lists, libraries, goals) may not be used by commercial or publicly accessible products. This app imports only aggregate book metadata — `rating`, `ratings_count`, tags, `release_year` — never per-user data
* Aggregate data is permitted if attributed as Hardcover data
* The API may not be used to train publicly available or commercial LLMs
* If you display Hardcover-hosted images publicly, you need a DMCA takedown policy
