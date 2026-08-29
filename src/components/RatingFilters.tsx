'use client'

import { FilterState } from '@/types'

interface Props {
  filters: FilterState
  onChange: (patch: Partial<FilterState>) => void
}

const RATING_PRESETS = [0, 3, 3.5, 4, 4.25, 4.5]

// Scaled for Hardcover, not Goodreads. Hardcover's most-shelved title in the
// top 25k carries ~10,650 ratings where the same books have 1M+ on Goodreads.
// The inherited [1000, 10000, 100000, 500000] scale left three of five presets
// matching nothing at all.
//
// Calibrated against a 5,000-book sample spread evenly across the top 25k
// (the import target), counting only books that survive the genre filter.
// Each step roughly halves the result set:
//   any 100% | >=50 60% | >=100 34% | >=250 21% | >=1000 9% | >=2500 2%
// Re-tune with the same sampling method if the import depth changes.
const MIN_RATINGS_PRESETS = [0, 50, 100, 250, 1000, 2500]

function PresetButton({
  active, onClick, children,
}: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-2.5 py-1.5 md:py-1 rounded text-xs font-medium transition-colors ${active ? 'bg-blue-600 text-white' : ''}`}
      style={active ? {} : { background: 'var(--bg-element)', color: 'var(--text-2)', border: '1px solid var(--border-sub)' }}
    >
      {children}
    </button>
  )
}

// Renders its groups as fragment siblings so the parent's flex row can lay
// them out alongside the year filter: stacked on phones, flowing into one
// wrapping row on wider screens. Each group keeps its label with its controls.
export default function RatingFilters({ filters, onChange }: Props) {
  return (
    <>
      <div>
        <label className="block text-xs mb-1.5 uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          Min avg rating
        </label>
        <div className="flex flex-wrap gap-1.5">
          {RATING_PRESETS.map((r) => (
            <PresetButton key={r} active={filters.minRating === r} onClick={() => onChange({ minRating: r })}>
              {r === 0 ? 'Any' : `≥ ${r}`}
            </PresetButton>
          ))}
        </div>
      </div>

      <div>
        <label className="block text-xs mb-1.5 uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          Min ratings count
        </label>
        <div className="flex flex-wrap gap-1.5">
          {MIN_RATINGS_PRESETS.map((n) => (
            <PresetButton key={n} active={filters.minRatings === n} onClick={() => onChange({ minRatings: n })}>
              {n === 0 ? 'Any' : `≥ ${n.toLocaleString('en-US')}`}
            </PresetButton>
          ))}
        </div>
      </div>

      <div className="w-full sm:w-auto sm:min-w-[220px]">
        <label className="block text-xs mb-1.5 uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          Sort by
        </label>
        <div className="flex gap-2">
          <select
            value={filters.sortBy}
            onChange={(e) => onChange({ sortBy: e.target.value as FilterState['sortBy'] })}
            className="flex-1 rounded px-2 py-2 md:py-1.5 text-sm focus:outline-none"
            style={{ background: 'var(--bg-element)', color: 'var(--text)', border: '1px solid var(--border-sub)' }}
          >
            <option value="avgRating">Avg rating</option>
            <option value="numRatings">Num ratings</option>
            <option value="title">Title</option>
            <option value="publishedYear">Year published</option>
            <option value="searchRank">Search rank</option>
          </select>
          <button
            onClick={() => onChange({ sortDir: filters.sortDir === 'desc' ? 'asc' : 'desc' })}
            className="px-3 md:px-2.5 py-2 md:py-1.5 rounded text-sm"
            style={{ background: 'var(--bg-element)', color: 'var(--text-2)', border: '1px solid var(--border-sub)' }}
            title="Toggle sort direction"
          >
            {filters.sortDir === 'desc' ? '↓' : '↑'}
          </button>
        </div>
      </div>
    </>
  )
}
