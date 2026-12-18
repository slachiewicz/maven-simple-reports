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

import { describe, expect, it } from 'vitest'
import { csv, defaults, matches, orderBy, readShared } from './triage'
import type { PullRequestInfo } from './types'

const pr: PullRequestInfo = {
  repo: 'maven', number: 42, title: 'Update dependencies', author: 'alice', authorClass: 'human',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-28T00:00:00Z', isDraft: false,
  baseRef: 'main', url: 'https://github.com/apache/maven/pull/42', checksUrl: '', headSha: 'b',
  buildState: 'SUCCESS', buildStateFetchedAt: null, reviewDecision: 'APPROVED',
}
const now = Date.parse('2026-02-01T00:00:00Z')

describe('PR triage', () => {
  it('combines shared filters and handles unknown values', () => {
    const f = readShared(new URLSearchParams('age=30&idle=7&q=@ALICE&base=main&build=SUCCESS&sort=bad'))
    expect(f.sort).toBe('grouped')
    expect(matches(pr, f, now)).toBe(false)
    expect(matches(pr, { ...f, idle: '' }, now)).toBe(true)
    expect(matches(pr, { ...defaults, build: 'UNKNOWN' }, now)).toBe(false)
  })
  it('orders failures first and protects spreadsheet cells', () => {
    const failed = { ...pr, buildState: 'FAILURE' as const, title: '=1,"unsafe"' }
    expect([pr, failed].sort(orderBy('build'))[0]).toBe(failed)
    expect(csv([failed])).toContain(`"'=1,""unsafe"""`)
  })
})

it('requires a clean, confirmed state and excludes cached approvals from readiness', () => {
  const clean = { ...pr, mergeable: 'MERGEABLE', mergeState: 'CLEAN', outstandingReviews: 0 }
  const ready = { ...defaults, queue: 'ready' as const }
  expect(matches(clean, ready, now)).toBe(false)
  const fresh = { ...clean, viewerReviewState: 'NONE' as const }
  expect(matches(fresh, ready, now)).toBe(true)
  expect(matches({ ...fresh, isDraft: true }, ready, now)).toBe(false)
  expect(matches({ ...fresh, mergeable: 'UNKNOWN' }, ready, now)).toBe(false)
  expect(matches({ ...fresh, outstandingReviews: 1 }, ready, now)).toBe(false)
})

it('compares reviewed commits rather than comment timestamps', () => {
  const f = { ...defaults, queue: 'updated' as const }
  const reviewed = { ...pr, viewerReviewedSha: 'a', viewerReviewState: 'COMMENTED' as const }
  expect(matches(reviewed, f, now)).toBe(true)
  expect(matches({ ...reviewed, headSha: 'a' }, f, now)).toBe(false)
})
