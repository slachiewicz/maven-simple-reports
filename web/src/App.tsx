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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { subscribeRateLimit } from './lib/githubFetch'
import {
  readFilter,
  readOauth,
  readToken,
  readTokenPersist,
  writeFilter,
  writeOauth,
  writeToken,
  writeTokenPersist,
} from './lib/cache'
import {
  completeOAuthFlow,
  needsRefresh,
  refreshOAuthToken,
  refreshTokenStillValid,
  startOAuthFlow,
  type StoredOauthTokens,
} from './lib/oauth'
import { ALL_REPOS } from './lib/repos'
import type { RateLimitInfo as RL } from './lib/types'
import { RateLimitInfo } from './components/RateLimitInfo'
import { FilterInput } from './components/FilterInput'
import { TokenInput } from './components/TokenInput'
import { SignInPrompt } from './components/SignInPrompt'
import { PullRequestsView } from './views/PullRequestsView'
import { BranchesView } from './views/BranchesView'

import { Estate, reports, type Report } from './views/Estate'

export type ViewKey = Report | 'overview' | 'prs' | 'branches'

function readViewFromUrl(): ViewKey {
  const raw = new URLSearchParams(window.location.search).get('view')
  if (raw && Object.hasOwn(reports, raw)) return raw as Report
  return raw === 'branches' || raw === 'overview' ? raw : 'prs'
}

function initialFilter() {
  const shared = new URLSearchParams(location.search).get('repos')
  if (shared === null) return readFilter()
  if (shared === '*') return ''
  const names = new Set(shared.split(','))
  const repos = ALL_REPOS.filter(repo => names.has(repo))
  if (repos.length === ALL_REPOS.length) return ''
  return '^(?:' + repos.map(name => name.replaceAll('.', '\\.')).join('|') + ')$'
}

function applyFilter(pattern: string): { repos: string[]; invalid: boolean } {
  const trimmed = pattern.trim()
  if (!trimmed) return { repos: [...ALL_REPOS], invalid: false }
  try {
    const re = new RegExp(trimmed)
    return { repos: ALL_REPOS.filter((r) => re.test(r)), invalid: false }
  } catch {
    return { repos: [...ALL_REPOS], invalid: true }
  }
}

export function App() {
  const [filter, setFilter] = useState<string>(initialFilter)
  const [token, setToken] = useState<string>(() => readToken())
  const [tokenPersist, setTokenPersist] = useState<boolean>(() => readTokenPersist())
  const [oauth, setOauth] = useState<StoredOauthTokens | null>(() =>
    readOauth<StoredOauthTokens>(),
  )
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [rl, setRl] = useState<RL | null>(null)
  const [view, setViewState] = useState<ViewKey>(() => readViewFromUrl())
  const report = Object.hasOwn(reports, view) ? view as Report : null
  // Remount both sweeps on account changes, never on tab switches or token renewal.
  const [tokenEpoch, setTokenEpoch] = useState(0)

  const tokenRef = useRef<string>(token)
  const oauthRef = useRef<StoredOauthTokens | null>(oauth)
  const tokenPersistRef = useRef<boolean>(tokenPersist)

  useEffect(() => {
    tokenRef.current = token
  }, [token])

  useEffect(() => {
    oauthRef.current = oauth
  }, [oauth])

  useEffect(() => {
    tokenPersistRef.current = tokenPersist
  }, [tokenPersist])

  const filterResult = useMemo(() => applyFilter(filter), [filter])
  const activeRepos = filterResult.repos
  const filterInvalid = filterResult.invalid

  useEffect(() => subscribeRateLimit(setRl), [])

  const setView = (next: ViewKey) => {
    setViewState(next)
    const url = new URL(window.location.href)
    if (next === 'prs') url.searchParams.delete('view')
    else url.searchParams.set('view', next)
    window.history.replaceState(null, '', url)
  }

  // Tab switches use replaceState so they do not spam the back stack — the
  // ?view= param exists to make a view linkable. This listener keeps the
  // rendered tab in sync if the URL changes underneath us (e.g. the user
  // navigates back into the app from another page with ?view= set).
  useEffect(() => {
    const onPop = () => setViewState(readViewFromUrl())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const acquireToken = useCallback(async (): Promise<string | undefined> => {
    const current = oauthRef.current
    if (current) {
      if (!refreshTokenStillValid(current)) {
        console.warn('OAuth refresh token expired; falling back to PAT/anonymous')
        updateOauth(null)
      } else if (needsRefresh(current)) {
        try {
          const refreshed = await refreshOAuthToken(current.refresh_token)
          if (oauthRef.current !== current) return oauthRef.current?.access_token ?? tokenRef.current
          updateOauth(refreshed, true)
          return refreshed.access_token
        } catch (err) {
          if (oauthRef.current !== current) return oauthRef.current?.access_token ?? tokenRef.current
          console.error('OAuth token refresh failed; falling back to a PAT if one is set', err)
          setOauthError(err instanceof Error ? err.message : String(err))
          updateOauth(null)
        }
      } else {
        return current.access_token
      }
    }
    return tokenRef.current || undefined
  }, [])

  const authenticated = !!oauth || !!token

  const updateToken = (next: string, persist: boolean) => {
    setToken(next)
    setTokenPersist(persist)
    writeToken(next, persist)
    writeTokenPersist(persist)
    tokenRef.current = next
    tokenPersistRef.current = persist
    setTokenEpoch((n) => n + 1)
  }

  const clearTokenAction = () => updateToken('', tokenPersist)

  const updateOauth = (next: StoredOauthTokens | null, renewal = false) => {
    setOauth(next)
    writeOauth(next, tokenPersistRef.current)
    oauthRef.current = next
    if (!renewal) setTokenEpoch((n) => n + 1)
  }

  const connectOauth = () => {
    setOauthError(null)
    startOAuthFlow().catch((err) => {
      setOauthError(err instanceof Error ? err.message : String(err))
    })
  }

  const disconnectOauth = () => updateOauth(null)

  // Detect an OAuth callback in the URL on the very first render (after the
  // redirect from github.com → auth-callback function → back here). The helper
  // also cleans `code`/`state` out of the URL so a refresh doesn't replay.
  useEffect(() => {
    completeOAuthFlow()
      .then((tokens) => {
        if (tokens) updateOauth(tokens)
      })
      .catch((err) => {
        setOauthError(err instanceof Error ? err.message : String(err))
      })
  }, [])

  const updateFilter = (next: string) => {
    setFilter(next)
    writeFilter(next)
  }

  return (
    <div className="app">
      <header>
        <h1>Maven project dashboard</h1>
        <p className="subtitle">
          Live pull requests, branches and daily reports across {ALL_REPOS.length}{' '}
          <code>apache</code>, <code>codehaus-plexus</code> and <code>mojohaus</code>{' '}
          repositories.
        </p>
      </header>

      <TokenInput
        token={token}
        persist={tokenPersist}
        oauth={oauth}
        oauthError={oauthError}
        onSave={updateToken}
        onClear={clearTokenAction}
        onConnectOauth={connectOauth}
        onDisconnectOauth={disconnectOauth}
      />

      {report !== 'adoption' && <FilterInput
        pattern={filter}
        onChange={updateFilter}
        matchCount={activeRepos.length}
        totalCount={ALL_REPOS.length}
        invalid={filterInvalid}
      />}

      {!report && <section className="meta">
        <RateLimitInfo rl={rl} />
      </section>}

      <nav className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={view === 'overview'}
          className={view === 'overview' ? 'tab-btn tab-btn-active' : 'tab-btn'}
          onClick={() => setView('overview')}>Overview</button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'prs'}
          className={`tab-btn${view === 'prs' ? ' tab-btn-active' : ''}`}
          onClick={() => setView('prs')}
        >
          Pull requests
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'branches'}
          className={`tab-btn${view === 'branches' ? ' tab-btn-active' : ''}`}
          onClick={() => setView('branches')}
        >
          Branches
        </button>
        {(Object.keys(reports) as Report[]).map(key => (
          <button key={key} type="button" role="tab" aria-selected={view === key}
            className={view === key ? 'tab-btn tab-btn-active' : 'tab-btn'}
            onClick={() => setView(key)}>{reports[key]}</button>
        ))}
      </nav>

      <main>
        {report && <Estate key={report} report={report} repos={activeRepos} />}
        {!authenticated ? (
          !report && <SignInPrompt />
        ) : (
          // Both views stay mounted and the inactive one is hidden, rather than
          // switching tabs unmounting a view. A sweep lives in its view's state,
          // so unmounting threw away how far the cycle had got and the next
          // visit re-fetched every repo from the top. Parked via `enabled`, the
          // loop keeps its queue and resumes where it stopped. Only the visible
          // tab sweeps: the two share one 5 000 points/h budget.
          <>
            <div hidden={!!report || view === 'branches'}>
              <PullRequestsView
                activeRepos={activeRepos}
                getToken={acquireToken}
                key={tokenEpoch}
                overview={view === 'overview'}
                active={!report && view !== 'branches'}
              />
            </div>
            <div hidden={view !== 'branches'}>
              <BranchesView
                activeRepos={activeRepos}
                getToken={acquireToken}
                hasToken={authenticated}
                key={tokenEpoch}
                active={view === 'branches'}
              />
            </div>
          </>
        )}
      </main>

      <footer className="muted">
        <p>
          Static SPA · GitHub GraphQL API · serial polling against the 5 000 points/h budget of whichever credentials you supply.
        </p>
        <p>
          Contribute on GitHub:{' '}
          <a
            href="https://github.com/slachiewicz/maven-simple-reports"
            target="_blank"
            rel="noopener noreferrer"
          >
            slachiewicz/maven-simple-reports
          </a>
        </p>
      </footer>
    </div>
  )
}
