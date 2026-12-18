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

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchRepoPrsGraphql,
  mapReviewDecision,
  mapRollupState,
  mapViewerReviewState,
} from './pullsGraphql'
import { GhRateLimitError, clearQueueBackoff } from './githubFetch'

function mockResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function prNode(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: 'Bump foo from 1.0 to 2.0',
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-02T00:00:00Z',
    isDraft: false,
    url: 'https://github.com/apache/maven/pull/42',
    baseRefName: 'master',
    headRefOid: 'abc123',
    author: { login: 'dependabot[bot]', __typename: 'Bot' },
    reviewDecision: null,
    viewerLatestReview: null,
    assignees: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...overrides,
  }
}

function repoResponse(nodes: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    data: {
      repository: {
        isArchived: false,
        pullRequests: { totalCount: nodes.length, nodes },
        ...overrides,
      },
      rateLimit: { cost: 1, remaining: 4999, resetAt: '2026-08-04T01:00:00Z' },
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  // apiQueue is a module singleton shared with githubFetch.ts. Tests that
  // trigger a rate-limit response set a real backoff on it; without clearing
  // it here, later tests in this file would block on that backoff and hit
  // the default test timeout.
  clearQueueBackoff()
})

describe('mapRollupState', () => {
  it('maps SUCCESS to SUCCESS', () => {
    expect(mapRollupState('SUCCESS')).toBe('SUCCESS')
  })

  it('maps FAILURE and ERROR to FAILURE', () => {
    expect(mapRollupState('FAILURE')).toBe('FAILURE')
    expect(mapRollupState('ERROR')).toBe('FAILURE')
  })

  it('maps PENDING and EXPECTED to PENDING', () => {
    expect(mapRollupState('PENDING')).toBe('PENDING')
    expect(mapRollupState('EXPECTED')).toBe('PENDING')
  })

  it('maps null, undefined, and an unrecognised value to UNKNOWN', () => {
    expect(mapRollupState(null)).toBe('UNKNOWN')
    expect(mapRollupState(undefined)).toBe('UNKNOWN')
    expect(mapRollupState('SOMETHING_NEW')).toBe('UNKNOWN')
  })
})

describe('mapReviewDecision', () => {
  it('passes GitHub\'s three decision values through unchanged', () => {
    expect(mapReviewDecision('APPROVED')).toBe('APPROVED')
    expect(mapReviewDecision('CHANGES_REQUESTED')).toBe('CHANGES_REQUESTED')
    expect(mapReviewDecision('REVIEW_REQUIRED')).toBe('REVIEW_REQUIRED')
  })

  // null is the common case: no review submitted and none required by the base
  // branch. It is "nobody has reviewed", not "unknown" — the PR was fetched.
  it('maps null, undefined, and an unrecognised value to NONE', () => {
    expect(mapReviewDecision(null)).toBe('NONE')
    expect(mapReviewDecision(undefined)).toBe('NONE')
    expect(mapReviewDecision('SOMETHING_NEW')).toBe('NONE')
  })
})

describe('mapViewerReviewState', () => {
  it('passes every review state through unchanged', () => {
    expect(mapViewerReviewState('APPROVED')).toBe('APPROVED')
    expect(mapViewerReviewState('CHANGES_REQUESTED')).toBe('CHANGES_REQUESTED')
    expect(mapViewerReviewState('COMMENTED')).toBe('COMMENTED')
    expect(mapViewerReviewState('DISMISSED')).toBe('DISMISSED')
    expect(mapViewerReviewState('PENDING')).toBe('PENDING')
  })

  it('maps an absent review to NONE', () => {
    expect(mapViewerReviewState(null)).toBe('NONE')
    expect(mapViewerReviewState(undefined)).toBe('NONE')
  })
})

describe('fetchRepoPrsGraphql', () => {
  it('carries the review decision and the viewer\'s own review onto the PR', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(
          repoResponse([
            prNode({ reviewDecision: 'APPROVED', viewerLatestReview: { state: 'APPROVED' } }),
          ]),
        ),
      ),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].reviewDecision).toBe('APPROVED')
    expect(result.prs[0].viewerReviewState).toBe('APPROVED')
  })

  // Both fields must be set rather than left undefined: undefined is reserved
  // for entries cached before the column existed, which the UI renders as "?".
  it('records an unreviewed PR as NONE rather than leaving the fields undefined', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode()]))))
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].reviewDecision).toBe('NONE')
    expect(result.prs[0].viewerReviewState).toBe('NONE')
  })

  it('asks for both review fields in the query', async () => {
    const spy = vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode()])))
    vi.stubGlobal('fetch', spy)
    await fetchRepoPrsGraphql('maven', 'tok')
    const body = JSON.parse(spy.mock.calls[0][1].body as string) as { query: string }
    expect(body.query).toContain('reviewDecision')
    expect(body.query).toContain('viewerLatestReview')
  })

  it('returns an error-carrying result and does not call fetch when there is no token', async () => {
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    const result = await fetchRepoPrsGraphql('maven', undefined)
    expect(result.error).toBeTruthy()
    expect(result.prs).toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })

  it('classifies a null author (deleted account) the same as the REST path: bot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode({ author: null })]))),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].author).toBe('unknown')
    expect(result.prs[0].authorClass).toBe('bot')
  })

  it('classifies a Bot author as dependabot when the login matches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode()]))),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].authorClass).toBe('dependabot')
  })

  it('classifies a User author as human', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(
          repoResponse([prNode({ author: { login: 'someone', __typename: 'User' } })]),
        ),
      ),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].authorClass).toBe('human')
  })

  it('sets truncated true when totalCount exceeds the returned node count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(repoResponse([prNode()], { pullRequests: { totalCount: 150, nodes: [prNode()] } })),
      ),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.truncated).toBe(true)
  })

  it('sets truncated false when totalCount matches the returned node count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode()]))),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.truncated).toBe(false)
  })

  it('returns an empty archived result without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockResponse(repoResponse([], { isArchived: true }))),
    )
    const result = await fetchRepoPrsGraphql('maven-studies', 'tok')
    expect(result.archived).toBe(true)
    expect(result.prs).toEqual([])
  })

  it('maps the status rollup onto buildState and sets buildStateFetchedAt', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(
          repoResponse([
            prNode({
              commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
            }),
          ]),
        ),
      ),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].buildState).toBe('FAILURE')
    expect(result.prs[0].buildStateFetchedAt).not.toBeNull()
  })

  it('leaves buildState UNKNOWN and buildStateFetchedAt null when no rollup is present', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(
          repoResponse([prNode({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } })]),
        ),
      ),
    )
    const result = await fetchRepoPrsGraphql('maven', 'tok')
    expect(result.prs[0].buildState).toBe('UNKNOWN')
    expect(result.prs[0].buildStateFetchedAt).toBeNull()
  })

  // A RATE_LIMITED entry in the GraphQL errors array must propagate as
  // GhRateLimitError so the sweep pauses instead of the error being swallowed
  // into a per-repo error result, which would just make the sweep hammer again.
  it('propagates a RATE_LIMITED GraphQL error as GhRateLimitError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }),
      ),
    )
    await expect(fetchRepoPrsGraphql('maven', 'tok')).rejects.toBeInstanceOf(GhRateLimitError)
  })

  it('propagates a 403 as GhRateLimitError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('rate limited', { status: 403 })),
    )
    await expect(fetchRepoPrsGraphql('maven', 'tok')).rejects.toBeInstanceOf(GhRateLimitError)
  })
})

describe('fetchRepoPrsGraphql assignees', () => {
  it('maps the assignee nodes onto the PR', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        mockResponse(
          repoResponse([
            prNode({
              assignees: {
                nodes: [
                  {
                    login: 'slachiewicz',
                    avatarUrl: 'https://avatars.githubusercontent.com/u/1',
                    url: 'https://github.com/slachiewicz',
                  },
                ],
              },
            }),
          ]),
        ),
      ),
    )

    const result = await fetchRepoPrsGraphql('maven-compiler-plugin', 'tok')
    expect(result.prs[0].assignees).toEqual([
      {
        login: 'slachiewicz',
        avatarUrl: 'https://avatars.githubusercontent.com/u/1',
        htmlUrl: 'https://github.com/slachiewicz',
      },
    ])
  })

  // Always an array, never undefined: undefined is reserved for cache entries
  // written before the field existed, and conflating the two would make a
  // freshly fetched unassigned PR render as "?".
  it('records an empty array rather than undefined when nobody is assigned', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(mockResponse(repoResponse([prNode({ assignees: { nodes: [] } })]))),
    )

    const result = await fetchRepoPrsGraphql('maven-compiler-plugin', 'tok')
    expect(result.prs[0].assignees).toEqual([])
  })
})

it('follows PR cursors and removes duplicates across pages', async () => {
  const page = (numbers: number[], endCursor: string | null) => mockResponse(repoResponse([], {
    pullRequests: {
      nodes: numbers.map((number) => prNode({ number })),
      totalCount: 2,
      pageInfo: { hasNextPage: !!endCursor, endCursor },
    },
  }))
  const fetch = vi.fn().mockResolvedValueOnce(page([1], 'next')).mockResolvedValueOnce(page([1, 2], null))
  vi.stubGlobal('fetch', fetch)
  const result = await fetchRepoPrsGraphql('maven', 'token')
  expect(result.prs.map((pr) => pr.number)).toEqual([1, 2])
  expect(result.truncated).toBe(false)
  expect(JSON.parse(fetch.mock.calls[1][1].body).variables.after).toBe('next')
})
