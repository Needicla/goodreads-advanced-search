'use client'

import { useEffect, useState } from 'react'
import { FilterState } from '@/types'

interface Props {
  filters: FilterState
  onChange: (patch: Partial<FilterState>) => void
}

// null on either side means "any", so a preset can be open-ended in one
// direction: [2010, null] is "2010 onwards", [null, 1979] is "before 1980".
const DECADE_PRESETS: { label: string; min: number | null; max: number | null }[] = [
  { label: 'Any', min: null, max: null },
  { label: 'Pre-1950', min: null, max: 1949 },
  { label: '1950s', min: 1950, max: 1959 },
  { label: '1960s', min: 1960, max: 1969 },
  { label: '1970s', min: 1970, max: 1979 },
  { label: '1980s', min: 1980, max: 1989 },
  { label: '1990s', min: 1990, max: 1999 },
  { label: '2000s', min: 2000, max: 2009 },
  { label: '2010s', min: 2010, max: 2019 },
  { label: '2020s', min: 2020, max: 2029 },
]

function PresetButton({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      className={`px-2.5 py-1.5 md:py-1 rounded text-xs font-medium transition-colors ${active ? 'bg-blue-600 text-white' : ''}`}
      style={
        active
          ? {}
          : { background: 'var(--bg-element)', color: 'var(--text-2)', border: '1px solid var(--border-sub)' }
      }
    >
      {children}
    </button>
  )
}

// Free-text year box. Kept as a draft string so the field can be empty or
// half-typed without each keystroke committing a nonsense bound; commits on
// blur or Enter, and an empty value clears the bound back to "any".
function YearInput({
  label,
  value,
  onCommit,
}: {
  label: string
  value: number | null
  onCommit: (year: number | null) => void
}) {
  const [draft, setDraft] = useState(value === null ? '' : String(value))

  // Presets change the bound from outside — mirror that into the box.
  useEffect(() => {
    setDraft(value === null ? '' : String(value))
  }, [value])

  const commit = () => {
    const trimmed = draft.trim()
    if (trimmed === '') return onCommit(null)
    const n = parseInt(trimmed, 10)
    if (!Number.isFinite(n)) return setDraft(value === null ? '' : String(value))
    onCommit(n)
  }

  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label={label}
      placeholder="Any"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className="w-[72px] rounded px-2 py-2 md:py-1.5 text-sm text-center focus:outline-none"
      style={{ background: 'var(--bg-element)', color: 'var(--text)', border: '1px solid var(--border-sub)' }}
    />
  )
}

// Publication-year filter. Decade presets cover the common cases; the two
// inputs below express any other range, including open-ended ones.
export default function YearFilter({ filters, onChange }: Props) {
  // Guard against an inverted range by pushing the other bound along, which is
  // less surprising than silently returning nothing.
  const setMin = (minYear: number | null) => {
    const patch: Partial<FilterState> = { minYear }
    if (minYear !== null && filters.maxYear !== null && minYear > filters.maxYear) patch.maxYear = minYear
    onChange(patch)
  }

  const setMax = (maxYear: number | null) => {
    const patch: Partial<FilterState> = { maxYear }
    if (maxYear !== null && filters.minYear !== null && maxYear < filters.minYear) patch.minYear = maxYear
    onChange(patch)
  }

  return (
    <div>
      <label className="block text-xs mb-1.5 uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
        Published
      </label>

      <div className="flex flex-wrap gap-1.5 mb-2">
        {DECADE_PRESETS.map((p) => (
          <PresetButton
            key={p.label}
            active={filters.minYear === p.min && filters.maxYear === p.max}
            onClick={() => onChange({ minYear: p.min, maxYear: p.max })}
          >
            {p.label}
          </PresetButton>
        ))}
      </div>

      <div className="flex items-center gap-2">
        <YearInput label="From year" value={filters.minYear} onCommit={setMin} />
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
          to
        </span>
        <YearInput label="To year" value={filters.maxYear} onCommit={setMax} />
      </div>
    </div>
  )
}
