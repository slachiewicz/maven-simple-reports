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

import { ghGraphQL, GhGraphQLError } from './githubGraphql'
import { GhRateLimitError } from './githubFetch'
import { ownerOf } from './repos'
import { readDefaultBranch, writeDefaultBranch, writeBranchResult } from './cache'
import type { BranchInfo, RepoBranchResult } from './types'

const REF_PAGE_SIZE = 100

export interface RefNode {
  name: string
  target: {
    oid: string
    committedDate: string
    author: { user: { login: string } | null; name: string | null } | null
  } | null
  associatedPullRequests: { totalCount: number }
  compare: { aheadBy: number; behindBy: number } | null
  refUpdateRule: unknown | null
}

const DEFAULT_BRANCH_QUERY = `
query($owner:String!, $repo:String!) {
  repository(owner:$owner, name:$repo) {
    isArchived
    defaultBranchRef { name }
  }
}`

function branchesQuery(withCompare: boolean): string {
  return `
query($owner:String!, $repo:String!, $after:String${withCompare ? ', $defaultBranch:String!' : ''}) {
  repository(owner:$owner, name:$repo) {
    isArchived
    refs(refPrefix:"refs/heads/", first:${REF_PAGE_SIZE}, after:$after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        target { ... on Commit { oid committedDate author { user { login } name } } }
        associatedPullRequests(states:OPEN, first:1) { totalCount }
        ${withCompare ? 'compare(headRef:$defaultBranch) { aheadBy behindBy }' : ''}
        refUpdateRule { __typename }
      }
    }
  }
  rateLimit { cost remaining resetAt }
}`
}

/**
 * Ref.compare() treats THIS ref as the base and the argument as the head, so
 * compare(headRef: <default>) returns:
 *   aheadBy  = commits the default branch has that this branch lacks -> BEHIND
 *   behindBy = commits this branch has that the default branch lacks -> AHEAD
 * The names read inverted. Invert exactly once, here.
 */
export function mapRefNode(repo: string, defaultBranch: string, node: RefNode): BranchInfo {
  // Only an explicit null means GitHub confirmed there is no update rule.
  if (node.refUpdateRule === undefined) throw new Error('Branch protection status unavailable')
  return {
    repo,
    name: node.name,
    lastCommitDate: node.target?.committedDate ?? null,
    lastCommitAuthor: node.target?.author?.user?.login ?? node.target?.author?.name ?? null,
    headSha: node.target?.oid ?? '',
    // branchProtectionRule needs repo admin and would be null for everything on
    // apache/*; refUpdateRule is the non-admin-visible equivalent.
    isProtected: node.refUpdateRule != null,
    openPrCount: node.associatedPullRequests.totalCount,
    aheadBy: node.compare ? node.compare.behindBy : null,
    behindBy: node.compare ? node.compare.aheadBy : null,
    isDefault: node.name === defaultBranch,
  }
}

export function isStaleBranch(b: BranchInfo, thresholdDays: number, now = Date.now()): boolean {
  if (b.isDefault) return false
  if (b.isProtected) return false
  if (b.openPrCount > 0) return false
  if (!b.lastCommitDate) return false
  const age = now - Date.parse(b.lastCommitDate)
  return age >= thresholdDays * 24 * 60 * 60 * 1000
}

interface BranchesResponse {
  repository: {
    isArchived: boolean
    refs: {
      totalCount: number
      nodes: RefNode[]
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
    }
  } | null
}

interface DefaultBranchResponse {
  repository: { isArchived: boolean; defaultBranchRef: { name: string } | null } | null
}

// BranchesView remounts on credential changes. Keep scope information local
// to that view without storing a token or sharing state across accounts.
export function createBranchFetcher() {
  const capabilities = { compare: true }
  return (repo: string, token: string | undefined) => fetchBranches(repo, token, capabilities)
}

export async function fetchRepoBranches(
  repo: string,
  token: string | undefined,
): Promise<RepoBranchResult> {
  return fetchBranches(repo, token, { compare: true })
}

async function fetchBranches(
  repo: string,
  token: string | undefined,
  capabilities: { compare: boolean },
): Promise<RepoBranchResult> {
  const empty = (extra: Partial<RepoBranchResult>): RepoBranchResult => ({
    repo,
    branches: [],
    defaultBranch: '',
    fetchedAt: Date.now(),
    totalCount: 0,
    truncated: false,
    degraded: false,
    ...extra,
  })

  if (!token) return empty({ error: 'A GitHub token is required for the branches view' })

  try {
    // The default branch name is a query variable, so it must be resolved
    // first. Cached for 7 days, making this a one-off per repo.
    let defaultBranch = readDefaultBranch(repo)
    if (!defaultBranch) {
      const meta = await ghGraphQL<DefaultBranchResponse>(
        DEFAULT_BRANCH_QUERY,
        { owner: ownerOf(repo), repo },
        token,
      )
      if (!meta.repository) return empty({ error: 'Repository not found' })
      if (meta.repository.isArchived) {
        const result = empty({ archived: true })
        writeBranchResult(repo, result)
        return result
      }
      defaultBranch = meta.repository.defaultBranchRef?.name ?? 'master'
      writeDefaultBranch(repo, defaultBranch)
    }

    let degraded = !capabilities.compare
    const byName = new Map<string, RefNode>()
    const cursors = new Set<string>()
    let after: string | null = null
    let page: NonNullable<BranchesResponse['repository']>['refs']
    for (;;) {
      const variables = { owner: ownerOf(repo), repo, after }
      let data: BranchesResponse
      try {
        data = await ghGraphQL<BranchesResponse>(
          branchesQuery(!degraded),
          degraded ? variables : { ...variables, defaultBranch },
          token,
        )
      } catch (err) {
        if (degraded || err instanceof GhRateLimitError || !(err instanceof Error)) throw err
        const denied = err instanceof GhGraphQLError && err.errors.every(({ message }) =>
          /required scopes/i.test(message) && /'(aheadBy|behindBy|compare)' field/.test(message),
        )
        if (denied) capabilities.compare = false
        else if (!/timeout|timed out|too long|resource limit|GraphQL 50[24]/i.test(err.message)) throw err
        degraded = true
        data = await ghGraphQL<BranchesResponse>(branchesQuery(false), variables, token)
      }
      if (!data.repository) return empty({ defaultBranch, error: 'Repository not found' })
      if (data.repository.isArchived) {
        const result = empty({ defaultBranch, archived: true })
        writeBranchResult(repo, result)
        return result
      }
      page = data.repository.refs
      for (const node of page.nodes) byName.set(node.name, node)
      after = page.pageInfo.endCursor
      if (!page.pageInfo.hasNextPage || !after || cursors.has(after)) break
      cursors.add(after)
    }
    const nodes = [...byName.values()]
    const result: RepoBranchResult = {
      repo,
      branches: nodes.map((n) => mapRefNode(repo, defaultBranch, n)),
      defaultBranch,
      fetchedAt: Date.now(),
      totalCount: page.totalCount,
      truncated: page.totalCount > nodes.length || page.pageInfo.hasNextPage,
      degraded,
    }
    writeBranchResult(repo, result)
    return result
  } catch (err) {
    if (err instanceof GhRateLimitError) throw err
    return empty({ error: err instanceof Error ? err.message : String(err) })
  }
}
