# Book Advanced Search

[![tests](https://github.com/kardeepakkumar/goodreads-advanced-search/actions/workflows/tests.yml/badge.svg)](https://github.com/kardeepakkumar/goodreads-advanced-search/actions/workflows/tests.yml)

A genre-first book discovery tool built on top of [Hardcover](https://hardcover.app) data. Find your next read by combining genres, filtering by rating and publication year, and searching by title or author — then jump straight to the Hardcover page for the full details.

> **Fork note:** this is a fork of [kardeepakkumar/goodreads-advanced-search](https://github.com/kardeepakkumar/goodreads-advanced-search). It swaps the original Goodreads shelf scraper for the Hardcover GraphQL API and adds publication-year filtering.

![Discovery page](docs/screenshots/discovery-page.png)

---

## What it does

Most book discovery tools make you search for something specific. This flips that — start with a genre (or a combination of genres), set a minimum rating, and browse what's there.

- **Filter by multiple genres** — include what you want, exclude what you don't
- **Stack genre filters** — e.g. "fantasy" + "magic" − "romance" to narrow things down
- **Search by title or author** — fuzzy matching, works on partial words
- **Filter by average rating and number of ratings** — find acclaimed books or hidden gems
- **Filter by publication year** — decade presets, or any open-ended range (`1980–1999`, `2000–any`, `any–2000`)
- **One click to Hardcover** — every result links directly to its Hardcover page for reviews, editions, and more
- **Works on any screen** — responsive layout with a genre drawer and card-based results on phones and tablets

Books are imported from Hardcover's API by tag and mirrored into MongoDB. Genre variants (e.g. `science-fiction` vs `sci-fi`) can be merged from the admin panel — merges apply at display time, never rewrite the underlying data, and are fully reversible.

---

## Why

This is a personal project — built for fun and to scratch a real itch. Goodreads has incredible data but its discovery experience is limited. This is an attempt to make genre-browsing actually useful.

---

## Tech

Next.js 15 · TypeScript · MongoDB Atlas · Tailwind CSS · Hardcover GraphQL API

Tested with Vitest + Testing Library (`npm test`); the suite runs in GitHub Actions on every push to `main`.

See [`docs/`](docs/) for architecture and setup details.

---

## Disclaimer

This project is not affiliated with or endorsed by Hardcover or Goodreads. It's a personal, non-commercial tool.

Book data comes from the [Hardcover API](https://docs.hardcover.app/api/getting-started/). Only aggregate book metadata is imported — never user-owned data such as reviews, individual ratings, or libraries. Note that Hardcover's API is in beta and its docs currently describe it as intended for local/offline use, so read their terms before deploying this publicly.
