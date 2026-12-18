/*
 * Copyright 2026 The Apache Software Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { useEffect, useMemo, useState } from 'react'
import { type CycleState, useSweep } from '../lib/useSweep'
import { fetchRepoPrsGraphql } from '../lib/pullsGraphql'
import {
  migrateLegacyCache,
  readAllResults,
  readAuthorFilter,
  readAssigneeFilter,
  readDraftFilter,
  readReviewFilter,
  writeAuthorFilter,
  writeAssigneeFilter,
  writeDraftFilter,
  writeReviewFilter,
} from '../lib/cache'
import type { AuthorFilter } from '../lib/authors'
import { builds, csv, days, defaults, inQueue, queues, type Queue, matches, orderBy, readShared, shareLink, sorts, type Filters } from '../lib/triage'
import { type DraftFilter } from '../lib/prFilters'
import type { PrResult } from '../lib/types'
import { PrTable } from '../components/PrTable'
import { AuthorFilterControl } from '../components/AuthorFilter'
import { SegmentedControl } from '../components/SegmentedControl'
import {
  ASSIGNEE_ALL,
  ASSIGNEE_ANY,
  ASSIGNEE_NONE,
  collectAssignees,
} from '../lib/assignees'
import { type ReviewFilter } from '../lib/reviews'

// One GraphQL call per repo costs ~1-2 points against the 5 000/h budget, so
// an hourly cycle over ~157 repos spends ~160-320 of it. The cadence is set by
// what a reader needs rather than by what the budget allows: a dashboard of
// open PRs does not change meaningfully inside an hour, and `refreshNow` is
// there for the times it has.
const CYCLE_INTERVAL_MS = 60 * 60_000

const DRAFT_OPTIONS: Array<{ key: DraftFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'ready', label: 'Ready' },
  { key: 'draft', label: 'Draft' },
]

// "By you" is a subset of "Approved", not a fourth disjoint bucket: it answers
// "which of these did I already sign off on" without a second control.
const REVIEW_OPTIONS: Array<{ key: ReviewFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'approved', label: 'Approved' },
  { key: 'mine', label: 'By you' },
  { key: 'unapproved', label: 'Not approved' },
]

interface Props {
  overview: boolean
  activeRepos: readonly string[]
  getToken: () => Promise<string | undefined>
  /** False while the branches tab is showing: the view stays mounted, keeping
   * its place in the cycle, but stops spending the shared budget. */
  active: boolean
}

export function PullRequestsView({ overview, activeRepos, getToken, active }: Props) {
  const [filters, setFilters] = useState<Filters>(() => {
    const params = new URLSearchParams(location.search)
    if (params.has('repos')) return readShared(params)
    return { ...defaults, author: readAuthorFilter(), draft: readDraftFilter(),
      assignee: readAssigneeFilter(), review: readReviewFilter() }
  })
  const { author: authorFilter, draft: draftFilter, review: reviewFilter, assignee: assigneeFilter } = filters
  const update = (patch: Partial<Filters>) => {
    setLink('')
    setFilters(current => ({ ...current, ...patch }))
    if (patch.author) writeAuthorFilter(patch.author)
    if (patch.draft) writeDraftFilter(patch.draft)
    if (patch.assignee) writeAssigneeFilter(patch.assignee)
    if (patch.review) writeReviewFilter(patch.review)
  }

  // Hydrate from any prior tab's persisted results so a freshly opened tab
  // shows data instantly (even before its own fetch completes). Also run the
  // migration that reclaims localStorage from superseded cache generations so
  // persisted results have the full 5 MB budget.
  const hydratedResults = useMemo(() => {
    const removed = migrateLegacyCache()
    const hydrated = readAllResults<PrResult>()
    console.log(
      `[cache] migration reclaimed ${removed} legacy localStorage entries; hydrated ${Object.keys(hydrated).length} repos from persisted results`,
    )
    return hydrated
  }, [])

  // The only fetch path: one GraphQL call per repo returns the PRs and their
  // build-status rollup together. App renders a sign-in prompt instead of this
  // view when there are no credentials, so a token is always available here.
  const sweep = useSweep<PrResult>({
    items: activeRepos,
    fetchOne: (repo, tok) => fetchRepoPrsGraphql(repo, tok),
    getToken,
    intervalMs: CYCLE_INTERVAL_MS,
    enabled: active,
    initialResults: hydratedResults,
  })

  const activeRepoSet = useMemo(() => new Set(activeRepos), [activeRepos])

  const activeResults = sweep.results

  const allPrs = useMemo(
    () =>
      Object.values(activeResults)
        .filter((r) => activeRepoSet.has(r.repo))
        .flatMap((r) => r.prs),
    [activeResults, activeRepoSet],
  )

  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const count = (patch: Partial<Filters>) => {
    const candidate = { ...filters, ...patch }
    return allPrs.filter(pr => matches(pr, candidate, now)).length
  }
  const authorCounts: Record<AuthorFilter, number> = {
    all: count({ author: 'all' }), humans: count({ author: 'humans' }), dependabot: count({ author: 'dependabot' }),
  }
  const results = Object.fromEntries(Object.entries(activeResults)
    .filter(([repo]) => activeRepoSet.has(repo))
    .map(([repo, result]) => [repo, { ...result, prs: result.prs.filter(pr => matches(pr, filters, now)) }]))
  const rows = Object.values(results).flatMap(r => r.prs).sort(orderBy(filters.sort))
  const bases = [...new Set([...allPrs.map(pr => pr.baseRef), filters.base].filter(Boolean))].sort()

  // The dropdown lists everyone seen so far, plus the stored value even when
  // the cycle has not yet reached a repo that mentions them — otherwise a
  // persisted login would silently reset to "All" on reload.
  const assigneeLogins = useMemo(() => {
    const logins = collectAssignees(activeResults)
    const isSentinel =
      assigneeFilter === ASSIGNEE_ALL ||
      assigneeFilter === ASSIGNEE_ANY ||
      assigneeFilter === ASSIGNEE_NONE
    if (!isSentinel && !logins.includes(assigneeFilter)) {
      return [assigneeFilter, ...logins].sort((a, b) => a.localeCompare(b))
    }
    return logins
  }, [activeResults, assigneeFilter])

  const [link, setLink] = useState('')
  const share = async () => {
    const url = shareLink(filters, activeRepos, overview)
    try {
      await navigator.clipboard.writeText(url)
      setLink('Copied')
    } catch {
      setLink(url)
    }
  }
  const download = () => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }))
    a.download = 'maven-pull-requests.csv'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const remaining = sweep.pending.length
  const fetched = Math.max(0, activeRepos.length - remaining)

  return (
    <>
      {overview && <section className="overview">
        <h2>Review queues</h2>
        <p>Counts cover the selected repositories. Choose a queue to reset PR filters and see its rows.</p>
        <div className="queues">
          {(Object.keys(queues) as Queue[]).map(key => (
            <button key={key} aria-pressed={filters.queue === key}
              onClick={() => update({ ...defaults, queue: key, sort: 'oldest' })}>
              <strong>{allPrs.filter(pr => inQueue(pr, key, now)).length}</strong>
              {queues[key]}
            </button>
          ))}
        </div>
        <p>Ready candidates need approval, successful checks, no outstanding reviews and a clean GitHub merge state.
          Confirm repository rules on GitHub. Personal requests cover direct invitations. Updates compare the reviewed commit with the current head.</p>
        <p>{remaining} repositories pending · {Object.values(results).filter(r => r.error || r.truncated).length} incomplete or failed.
          Counts may include cached results during refresh. Personal queues and ready candidates require fresh responses.</p>
      </section>}
      <div className="tools">
        <label>Queue<select value={filters.queue} onChange={e => update({ queue: e.target.value as Queue })}>
          {Object.entries(queues).map(([key, title]) => <option value={key} key={key}>{title}</option>)}
        </select></label>
        <label>Search<input type="search" placeholder="Title or @author" value={filters.q}
          onChange={e => update({ q: e.target.value })} /></label>
        <label>Build<select value={filters.build} onChange={e => update({ build: e.target.value })}>
          <option value="">All checks</option>
          {builds.map(b => <option key={b} value={b}>{b[0] + b.slice(1).toLowerCase()}</option>)}
        </select></label>
        <label>Target<select value={filters.base} onChange={e => update({ base: e.target.value })}>
          <option value="">All branches</option>
          {bases.map(b => <option key={b}>{b}</option>)}
        </select></label>
        {(['age', 'idle'] as const).map(key => (
          <label key={key}>{key === 'age' ? 'Open for' : 'Inactive for'}
            <select value={filters[key]} onChange={e => update({ [key]: e.target.value })}>
              <option value="">Any duration</option>
              {days.map(d => <option key={d} value={d}>{d}+ days</option>)}
            </select>
          </label>
        ))}
        <label>Sort<select value={filters.sort} onChange={e => update({ sort: e.target.value as Filters['sort'] })}>
          {Object.entries(sorts).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select></label>
        <button onClick={() => update(defaults)}>Reset PR filters</button>
        <button onClick={share}>{link === 'Copied' ? 'Link copied' : 'Copy link'}</button>
        <button disabled={!rows.length} onClick={download}>Export CSV</button>
        {link && link !== 'Copied' && <input readOnly aria-label="Share link" value={link} onFocus={e => e.target.select()} />}
      </div>
      <div className="facets">
        <AuthorFilterControl
          value={authorFilter}
          onChange={author => update({ author })}
          counts={authorCounts}
        />
        <SegmentedControl
          value={draftFilter}
          onChange={draft => update({ draft })}
          ariaLabel="Filter pull requests by draft status"
          options={DRAFT_OPTIONS.map((opt) => ({ ...opt, count: count({ draft: opt.key }) }))}
        />
        <SegmentedControl
          value={reviewFilter}
          onChange={review => update({ review })}
          ariaLabel="Filter pull requests by review state"
          options={REVIEW_OPTIONS.map((opt) => ({ ...opt, count: count({ review: opt.key }) }))}
        />
        <label className="assignee-filter">
          Assignee{' '}
          <select value={assigneeFilter} onChange={(e) => update({ assignee: e.target.value })}>
            <option value={ASSIGNEE_ALL}>All</option>
            <option value={ASSIGNEE_ANY}>Assigned</option>
            <option value={ASSIGNEE_NONE}>Unassigned</option>
            {assigneeLogins.map((login) => (
              <option key={login} value={login}>
                {login}
              </option>
            ))}
          </select>
        </label>
      </div>

      <section className="meta">
        <CycleStatus cycle={sweep.cycle} fetched={fetched} total={activeRepos.length} />
        <span className="meta-sep">·</span>
        <span className="muted">
          {authorCounts[authorFilter]} open PR{authorCounts[authorFilter] === 1 ? '' : 's'} across{' '}
          {Object.values(results).filter((r) => r.prs.length > 0).length} repos
        </span>
        <span className="meta-sep grow">·</span>
        <button
          className="restart"
          type="button"
          onClick={sweep.refreshNow}
          title="Re-queue all active repos for a fresh fetch (previous data stays visible until each repo is updated)"
        >
          Refresh now
        </button>
      </section>

      {!rows.length && !remaining && <p role="status">No matching pull requests in the available results.</p>}
      <PrTable
        allRepos={activeRepos}
        results={results}
        sortedRows={filters.sort === 'grouped' ? undefined : rows}
        inFlight={sweep.cycle.inFlight}
        authorFilter={authorFilter}
        draftFilter={draftFilter}
        assigneeFilter={assigneeFilter}
        reviewFilter={reviewFilter}
      />
    </>
  )
}

function CycleStatus({
  cycle,
  fetched,
  total,
}: {
  cycle: CycleState
  fetched: number
  total: number
}) {
  if (cycle.pausedUntil) {
    return (
      <span className="cycle warn">
        Paused (rate-limited) · resumes at {formatTime(cycle.pausedUntil)} ({formatRelative(cycle.pausedUntil)})
      </span>
    )
  }
  if (cycle.inFlight) {
    return (
      <span className="cycle">
        Fetching {cycle.inFlight}… ({fetched}/{total})
      </span>
    )
  }
  if (cycle.nextCycleAt) {
    return (
      <span className="cycle">
        Updated at {formatTime(cycle.completedAt ?? Date.now())} · next refresh at {formatTime(cycle.nextCycleAt)}
      </span>
    )
  }
  if (cycle.startedAt) {
    return (
      <span className="cycle">
        Loading… ({fetched}/{total})
      </span>
    )
  }
  return <span className="cycle muted">Idle</span>
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  })
}

function formatRelative(targetMs: number): string {
  const diffMs = targetMs - Date.now()
  if (diffMs <= 0) return 'now'
  const mins = Math.ceil(diffMs / 60_000)
  if (mins < 60) return `in ${mins} min`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins ? `in ${hours} h ${remMins} min` : `in ${hours} h`
}
