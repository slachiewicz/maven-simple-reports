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

import { Fragment, useState } from 'react'
import { assigneesOf, hasAssigneeData, hasReviewData } from '../lib/types'
import type { PullRequestInfo, PrResult } from '../lib/types'
import { groupByOwner, ownerOf } from '../lib/repos'
import { readHideEmpty, writeHideEmpty } from '../lib/cache'
import { type AuthorFilter, matchesAuthorFilter } from '../lib/authors'
import { type DraftFilter, matchesDraftFilter } from '../lib/prFilters'
import { matchesAssigneeFilter } from '../lib/assignees'
import { type ReviewFilter, isApprovedByViewer, matchesReviewFilter } from '../lib/reviews'
import { StatusBadge } from './StatusBadge'

const STALE_THRESHOLD_MS = 60 * 60_000

// Date and time in the viewer's locale and zone. GitHub returns UTC, so the
// bare ISO date alone could be a day out for anyone east or west of it.
function formatPrDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return `${d.toLocaleDateString('sv-SE')} ${d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })}`
}

function formatFetchedAt(ms: number): string {
  const d = new Date(ms)
  const ageMs = Date.now() - ms
  if (ageMs < STALE_THRESHOLD_MS) {
    return d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    })
  }
  return d.toLocaleString([], {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  })
}

interface BuildCounts {
  success: number
  failure: number
  pending: number
  unknown: number
}

function countBuildStates(prs: PullRequestInfo[]): BuildCounts {
  const c: BuildCounts = { success: 0, failure: 0, pending: 0, unknown: 0 }
  for (const pr of prs) {
    switch (pr.buildState) {
      case 'SUCCESS':
        c.success++
        break
      case 'FAILURE':
      case 'CONFLICT':
        c.failure++
        break
      case 'PENDING':
        c.pending++
        break
      default:
        c.unknown++
        break
    }
  }
  return c
}

// Single combined predicate shared by the hideEmpty test below and the row
// rendering in RepoRows. Both MUST use the exact same predicate — if they
// ever drift, repos whose PRs are all filtered out render as empty "no open
// PRs" headers while "hide repos without PRs" is ticked (a bug shipped and
// fixed once already).
function matchesFilters(
  pr: PullRequestInfo,
  authorFilter: AuthorFilter,
  draftFilter: DraftFilter,
  assigneeFilter: string,
  reviewFilter: ReviewFilter,
): boolean {
  return (
    matchesAuthorFilter(pr.authorClass, authorFilter) &&
    matchesDraftFilter(pr.isDraft, draftFilter) &&
    matchesAssigneeFilter(pr, assigneeFilter) &&
    matchesReviewFilter(pr, reviewFilter)
  )
}

interface Props {
  sortedRows?: PullRequestInfo[]
  allRepos: readonly string[]
  results: Record<string, PrResult>
  inFlight: string | null
  authorFilter: AuthorFilter
  draftFilter: DraftFilter
  assigneeFilter: string
  reviewFilter: ReviewFilter
}

export function PrTable({
  sortedRows,
  allRepos,
  results,
  inFlight,
  authorFilter,
  draftFilter,
  assigneeFilter,
  reviewFilter,
}: Props) {
  const sorted = [...allRepos].sort((a, b) => a.localeCompare(b))
  // Explicit per-repo overrides. Missing key → default: expanded iff the repo
  // has at least one PR.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [hideEmpty, setHideEmpty] = useState<boolean>(() => readHideEmpty())

  const isCollapsed = (repo: string): boolean => {
    if (repo in collapsed) return collapsed[repo]
    const result = results[repo]
    return !result || result.prs.length === 0
  }

  const toggle = (repo: string) => {
    setCollapsed((c) => ({ ...c, [repo]: !isCollapsed(repo) }))
  }

  const setAll = (value: boolean) => {
    const next: Record<string, boolean> = {}
    for (const r of sorted) next[r] = value
    setCollapsed(next)
  }

  const updateHideEmpty = (value: boolean) => {
    setHideEmpty(value)
    writeHideEmpty(value)
  }

  // Hide only fully-fetched repos that render no rows. This must apply the same
  // combined author+draft+assignee predicate the rows themselves do
  // (matchesFilters) — testing the raw prs array instead would leave every repo
  // visible whose PRs all belong to a filtered-out state, showing a wall of
  // "no open PRs" headers while the box is ticked.
  // Pending and errored entries stay visible so fetch state is still legible.
  const visible = hideEmpty
    ? sorted.filter((repo) => {
        const r = results[repo]
        if (!r) return true
        if (r.error) return true
        return r.prs.some((p) =>
          matchesFilters(p, authorFilter, draftFilter, assigneeFilter, reviewFilter),
        )
      })
    : sorted

  // Grouped from `visible`, never from the full list, so an organisation whose
  // repos have all been hidden or filtered away contributes no heading.
  const groups = groupByOwner(visible)

  const hiddenCount = sorted.length - visible.length
  const truncated = sorted.filter((repo) => results[repo]?.truncated)

  const prCountOf = (repo: string): number =>
    (results[repo]?.prs ?? []).filter((p) =>
      matchesFilters(p, authorFilter, draftFilter, assigneeFilter, reviewFilter),
    ).length

  return (
    <div className="pr-table-wrap">
      {truncated.length > 0 && (
        <p className="muted">
          Incomplete open PR results for {truncated.join(', ')}.
        </p>
      )}
      {!sortedRows && <div className="pr-table-controls">
        <label className="hide-empty">
          <input
            type="checkbox"
            checked={hideEmpty}
            onChange={(e) => updateHideEmpty(e.target.checked)}
          />
          Hide repos without PRs
          {hideEmpty && hiddenCount > 0 && (
            <span className="muted"> ({hiddenCount} hidden)</span>
          )}
        </label>
        <span className="pr-table-controls-spacer" />
        <button type="button" onClick={() => setAll(false)}>
          Expand all
        </button>
        <button type="button" onClick={() => setAll(true)}>
          Collapse all
        </button>
      </div>}
      <table className="pr-table">
        <thead>
          <tr>
            <th>Title</th>
            <th>Author</th>
            <th>Assignee</th>
            <th>Review</th>
            <th>Date</th>
            <th>Build status</th>
            <th>PR</th>
          </tr>
        </thead>
        <tbody>
          {sortedRows ? sortedRows.map(pr => (
            <PrRow key={pr.url} pr={pr} showRepo />
          )) : groups.map((group) => (
            <Fragment key={`org:${group.owner}`}>
              <OrgHeader
                owner={group.owner}
                repoCount={group.repos.length}
                prCount={group.repos.reduce((total, repo) => total + prCountOf(repo), 0)}
              />
              {group.repos.map((repo) => (
                <RepoRows
                  key={repo}
                  repo={repo}
                  result={results[repo]}
                  isInFlight={inFlight === repo}
                  collapsed={isCollapsed(repo)}
                  onToggle={() => toggle(repo)}
                  authorFilter={authorFilter}
                  draftFilter={draftFilter}
                  assigneeFilter={assigneeFilter}
                  reviewFilter={reviewFilter}
                />
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}

interface OrgHeaderProps {
  owner: string
  repoCount: number
  prCount: number
}

// The PR count sums the same matchesFilters() rows the repo headers count, so
// the organisation total and the repo totals under it can never disagree.
function OrgHeader({ owner, repoCount, prCount }: OrgHeaderProps) {
  return (
    <tr className="org-header">
      <td colSpan={7}>
        <a href={`https://github.com/${owner}`} target="_blank" rel="noreferrer">
          {owner}
        </a>
        <span className="muted">
          {' '}
          · {repoCount} repo{repoCount === 1 ? '' : 's'} · {prCount} PR{prCount === 1 ? '' : 's'}
        </span>
      </td>
    </tr>
  )
}

interface RepoRowsProps {
  repo: string
  result: PrResult | undefined
  isInFlight: boolean
  collapsed: boolean
  onToggle: () => void
  authorFilter: AuthorFilter
  draftFilter: DraftFilter
  assigneeFilter: string
  reviewFilter: ReviewFilter
}

function RepoRows({
  repo,
  result,
  isInFlight,
  collapsed,
  onToggle,
  authorFilter,
  draftFilter,
  assigneeFilter,
  reviewFilter,
}: RepoRowsProps) {
  const repoUrl = `https://github.com/${ownerOf(repo)}/${repo}/pulls`
  const prs = result
    ? result.prs
        .filter((p) => matchesFilters(p, authorFilter, draftFilter, assigneeFilter, reviewFilter))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : []
  const counts = countBuildStates(prs)
  const empty = prs.length === 0
  const className = `repo-header${empty ? ' repo-header-empty' : ''}${
    isInFlight ? ' repo-header-active' : ''
  }`
  const canToggle = !empty

  return (
    <>
      <tr className={className}>
        <td colSpan={7}>
          <button
            type="button"
            className="repo-toggle"
            onClick={onToggle}
            disabled={!canToggle}
            aria-expanded={!collapsed}
            aria-label={collapsed ? `Expand ${repo}` : `Collapse ${repo}`}
            title={canToggle ? (collapsed ? 'Expand' : 'Collapse') : 'Nothing to expand'}
          >
            {collapsed ? '▶' : '▼'}
          </button>
          <a href={repoUrl} target="_blank" rel="noreferrer">
            {repo}
          </a>
          <RepoMeta result={result} isInFlight={isInFlight} counts={counts} prCount={prs.length} />
        </td>
      </tr>
      {!collapsed && prs.map((pr) => <PrRow key={pr.number} pr={pr} />)}
    </>
  )
}

interface RepoMetaProps {
  result: PrResult | undefined
  isInFlight: boolean
  counts: BuildCounts
  prCount: number
}

function RepoMeta({ result, isInFlight, counts, prCount }: RepoMetaProps) {
  if (isInFlight) return <span className="muted"> · fetching…</span>
  if (!result) return <span className="muted"> · pending</span>
  if (result.error) return <span className="muted"> · error: {result.error}</span>

  const fetched = formatFetchedAt(result.fetchedAt)
  if (prCount === 0) {
    return <span className="muted"> · no open PRs · {fetched}</span>
  }
  return (
    <>
      <span className="muted">
        {' '}
        · {prCount} PR{prCount === 1 ? '' : 's'}
      </span>
      {counts.success > 0 && (
        <span className="count count-success">
          {' '}
          · ✓ {counts.success}
        </span>
      )}
      {counts.failure > 0 && (
        <span className="count count-failure">
          {' '}
          · ✗ {counts.failure}
        </span>
      )}
      {counts.pending > 0 && (
        <span className="count count-pending">
          {' '}
          · ⏳ {counts.pending}
        </span>
      )}
      <span className="muted"> · {fetched}</span>
    </>
  )
}

function PrRow({ pr, showRepo }: { pr: PullRequestInfo; showRepo?: boolean }) {
  return (
    <tr className="pr-row">
      <td className="pr-indent">
        {showRepo && <strong className="repo-name">{pr.repo}</strong>}
        {pr.mergeable === 'CONFLICTING' && <span className="pr-chip conflict">Conflict</span>}
        {pr.viewerRequested && <span className="pr-chip">Review requested</span>}
        {pr.isDraft && <span className="pr-chip pr-chip-draft">Draft</span>}
        {pr.baseRef && <span className="pr-chip pr-chip-base">→ {pr.baseRef}</span>}
        {pr.title}
      </td>
      <td className="nowrap">
        <a
          href={`https://github.com/${pr.author}`}
          target="_blank"
          rel="noreferrer"
          className={pr.authorClass === 'human' ? '' : 'author-bot'}
        >
          {pr.author}
        </a>
      </td>
      <td className="nowrap">
        <AssigneeCell pr={pr} />
      </td>
      <td className="nowrap">
        <ReviewCell pr={pr} />
      </td>
      <td className="nowrap" title={`Opened ${pr.createdAt}`}>
        {formatPrDate(pr.createdAt)}
        {showRepo && <small className="repo-name">Updated {formatPrDate(pr.updatedAt)}</small>}
      </td>
      <td>
        <a href={pr.checksUrl} target="_blank" rel="noreferrer">
          <StatusBadge state={pr.buildState} />
        </a>
      </td>
      <td>
        <a href={pr.url} target="_blank" rel="noreferrer">
          #{pr.number}
        </a>
      </td>
    </tr>
  )
}

/**
 * Approval state, with the viewer's own approval called out: on a dashboard
 * spanning ~98 repos, "someone approved this" and "I approved this" lead to
 * very different next actions.
 *
 * An absent `reviewDecision` means the entry was cached before this column
 * existed, which is not the same as nobody having reviewed — "?" rather than
 * "—", exactly as the assignee column does.
 */
function ReviewCell({ pr }: { pr: PullRequestInfo }) {
  if (!hasReviewData(pr)) {
    return (
      <span className="muted" title="Cached before reviews were recorded; refreshes on the next fetch">
        ?
      </span>
    )
  }
  const mine = isApprovedByViewer(pr) && (
    <span className="pr-chip pr-chip-mine" title="You approved this pull request">
      you
    </span>
  )
  switch (pr.reviewDecision) {
    case 'APPROVED':
      return (
        <>
          <span className="review review-approved">✓ Approved</span> {mine}
        </>
      )
    case 'CHANGES_REQUESTED':
      return <span className="review review-changes">✗ Changes requested</span>
    case 'REVIEW_REQUIRED':
      return <span className="review review-required">Review required</span>
    default:
      return <span className="muted">—</span>
  }
}

/**
 * An absent `assignees` field means the entry was cached before this column
 * existed, which is not the same as nobody being assigned. Rendering both as
 * "—" would quietly assert the stronger claim, so unknown shows "?" instead.
 */
function AssigneeCell({ pr }: { pr: PullRequestInfo }) {
  if (!hasAssigneeData(pr)) {
    return (
      <span className="muted" title="Cached before assignees were recorded; refreshes on the next fetch">
        ?
      </span>
    )
  }
  const assignees = assigneesOf(pr)
  if (assignees.length === 0) return <span className="muted">—</span>
  return (
    <>
      {assignees.map((a, i) => (
        <span key={a.login}>
          {i > 0 && ', '}
          <a href={a.htmlUrl} target="_blank" rel="noreferrer">
            {a.login}
          </a>
        </span>
      ))}
    </>
  )
}
