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

import { matchesAuthorFilter, type AuthorFilter } from './authors'
import { matchesDraftFilter, type DraftFilter } from './prFilters'
import { matchesReviewFilter, type ReviewFilter } from './reviews'
import { matchesAssigneeFilter } from './assignees'
import type { PullRequestInfo as PR } from './types'
import { ALL_REPOS, ownerOf } from './repos'

export const sorts = {
  grouped: 'By repository', oldest: 'Oldest first', newest: 'Newest first',
  recent: 'Recently updated', quiet: 'Least recently updated', author: 'Author', build: 'Failures first',
}

export interface Filters {
  author: AuthorFilter
  draft: DraftFilter
  review: ReviewFilter
  assignee: string
  q: string
  base: string
  build: string
  age: string
  idle: string
  sort: keyof typeof sorts
}

export const defaults: Filters = {
  author: 'all', draft: 'all', review: 'all', assignee: 'all',
  q: '', base: '', build: '', age: '', idle: '', sort: 'grouped',
}

export const builds = ['FAILURE', 'PENDING', 'UNKNOWN', 'SUCCESS']
export const days = ['7', '14', '30', '60', '90', '180', '365']

export function readShared(params: URLSearchParams): Filters {
  const result = { ...defaults }
  const allowed: Partial<Record<keyof Filters, string[]>> = {
    author: ['dependabot', 'humans'], draft: ['draft', 'ready'],
    review: ['mine', 'approved', 'unapproved'], sort: Object.keys(sorts),
    build: builds, age: days, idle: days,
  }
  for (const key of Object.keys(result) as (keyof Filters)[]) {
    const value = params.get(key)
    if (value && (!allowed[key] || allowed[key].includes(value))) Object.assign(result, { [key]: value })
  }
  return result
}

export function shareLink(filters: Filters, repos: readonly string[], overview: boolean) {
  const url = new URL(location.pathname, location.origin)
  url.searchParams.set('view', overview ? 'overview' : 'prs')
  url.searchParams.set('repos', repos.length === ALL_REPOS.length ? '*' : repos.join(','))
  for (const [key, value] of Object.entries(filters)) {
    if (value !== defaults[key as keyof Filters]) url.searchParams.set(key, value)
  }
  return url.href
}

const day = 86_400_000

export function matches(pr: PR, f: Filters, now: number) {
  const term = f.q.trim().toLowerCase()
  return matchesAuthorFilter(pr.authorClass, f.author) &&
    matchesDraftFilter(pr.isDraft, f.draft) &&
    matchesReviewFilter(pr, f.review) &&
    matchesAssigneeFilter(pr, f.assignee) &&
    (!term || pr.title.toLowerCase().includes(term) || pr.author.toLowerCase().includes(term.replace(/^@/, ''))) &&
    (!f.base || f.base === pr.baseRef) &&
    (!f.build || f.build === pr.buildState) &&
    (!f.age || now - Date.parse(pr.createdAt) >= Number(f.age) * day) &&
    (!f.idle || now - Date.parse(pr.updatedAt) >= Number(f.idle) * day)
}

export function orderBy(sort: Filters['sort']) {
  return (a: PR, b: PR) => {
    switch (sort) {
      case 'oldest': return a.createdAt.localeCompare(b.createdAt)
      case 'recent': return b.updatedAt.localeCompare(a.updatedAt)
      case 'quiet': return a.updatedAt.localeCompare(b.updatedAt)
      case 'author': return a.author.localeCompare(b.author)
      case 'build': return builds.indexOf(a.buildState) - builds.indexOf(b.buildState)
      case 'grouped': return a.repo.localeCompare(b.repo) || b.createdAt.localeCompare(a.createdAt)
      default: return b.createdAt.localeCompare(a.createdAt)
    }
  }
}

function quote(value: string) {
  const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}

export function csv(rows: PR[]) {
  return [['Repository', 'PR', 'Title', 'Author', 'Target', 'Draft', 'Build', 'Review', 'Opened', 'Updated', 'URL'],
    ...rows.map(p => [ownerOf(p.repo) + '/' + p.repo, String(p.number), p.title, p.author,
      p.baseRef, String(p.isDraft), p.buildState, p.reviewDecision ?? '', p.createdAt, p.updatedAt, p.url]),
  ].map(row => row.map(quote).join(',')).join('\r\n')
}
