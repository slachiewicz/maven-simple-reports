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

import { useEffect, useState } from 'react'

export const reports = {
  components: 'Components', dependencies: 'Dependencies', releases: 'Releases', adoption: 'Maven 4',
}
export type Report = keyof typeof reports

interface Dependency { id: string; version: string; kind: string; newer?: string }
interface Row {
  name: string; sha?: string; version?: string; javaSource?: string; java?: string; api?: string; maven?: string
  problem?: string; deps?: Dependency[]; signals?: string[]; junit?: boolean; archived?: boolean
  build?: string; tag?: string; released?: string; ahead?: number; diverged?: boolean
}
interface Snapshot {
  updated: string
  rows: Row[]
  trend: [string, number][]
  coordinates: number
  checked: number
}

function Trend({ trend }: Pick<Snapshot, 'trend'>) {
  const [range, setRange] = useState(90)
  const series = range ? trend.slice(-range) : trend
  if (series.length < 2) return <p>Insufficient history for a trend.</p>
  const start = series[0]
  const end = series[series.length - 1]
  const peak = Math.max(...series.map(([, n]) => n), 1)
  const delta = end[1] - start[1]
  const points = series.map(([, n], i) => (i * 1000 / (series.length - 1)) + ',' + (180 - 170 * n / peak)).join(' ')
  return <section className="trend">
    <div className="tools">
      <label>History<select value={range} onChange={e => setRange(Number(e.target.value))}>
        <option value="30">Last 30 observations</option><option value="90">Last 90 observations</option>
        <option value="0">All observations</option>
      </select></label>
      <a href="../maven4-adoption.html">Open adoption registry ↗</a>
    </div>
    <h2>{end[1]} GitHub projects with Maven 4 signals</h2>
    <p>{delta > 0 ? '+' : ''}{delta} since {start[0]} · Peak {peak} · Last observation {end[0]}</p>
    <svg viewBox="0 0 1000 185" preserveAspectRatio="none" role="img" aria-label="GitHub adoption history, starting at zero on the vertical axis">
      <polygon points={'0,180 ' + points + ' 1000,180'} fill="currentColor" opacity=".12" />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="3" vectorEffect="non-scaling-stroke" />
    </svg>
    <div className="axis"><span>{start[0]} · {start[1]}</span><span>{end[0]} · {end[1]}</span></div>
    <p>Each point is a registry observation. Changes include discovery and reclassification. This history covers external projects, independent of the repository filter.</p>
    <details><summary>View observations</summary>
      <table><thead><tr><th>Date</th><th>Projects</th></tr></thead>
        <tbody>{series.slice().reverse().map(([date, n]) => <tr key={date}><td>{date}</td><td>{n}</td></tr>)}</tbody>
      </table>
    </details>
  </section>
}

const options = {
  components: ['JUnit 4 declared', 'Maven 4 signals', 'Missing Java baseline', 'Missing POM or metadata'],
  dependencies: ['Newer version found', 'Parent', 'Direct', 'Managed', 'Unresolved'],
  releases: ['Review for release', 'Unreleased commits', 'Failing checks', 'No release published'],
}
const headers = {
  components: ['Repository', 'Parent POM', 'Java', 'Maven minimum', 'Maven API', 'JUnit 4', 'Maven 4 signals'],
  dependencies: ['Repository', 'Dependency', 'Declaration', 'Version', 'Newer on Central'],
  releases: ['Repository', 'Development', 'Release or tag', 'Published', 'Commits ahead', 'Checks', 'Assessment'],
}
const guidance = {
  components: 'Java uses compiler release or a Java version property. Linked parent defaults come from published POMs on Central. Maven API includes version properties. A dash means unknown. Maven 4 signals do not establish compatibility.',
  dependencies: 'Root POMs include parents, direct and managed dependencies. Only numeric versions are compared. Major upgrades require review. Inherited versions and module POMs are outside this scan.',
  releases: 'Review candidates have a green default branch with commits ahead of a published GitHub release on the same line. A tag alone is provisional. Check release blockers and policy before releasing.',
}

function candidate(row: Row) {
  return !row.archived && !!row.released && !!row.ahead && !row.diverged && row.build === 'SUCCESS'
}

function include(row: Row, choice: string, dep?: Dependency) {
  switch (choice) {
    case 'JUnit 4 declared': return row.junit
    case 'Maven 4 signals': return row.signals?.length
    case 'Missing Java baseline': return !row.java
    case 'Missing POM or metadata': return row.problem
    case 'Newer version found': return dep?.newer
    case 'Unresolved': return !dep?.version || dep.version.includes('$')
    case 'Review for release': return candidate(row)
    case 'Unreleased commits': return !!row.ahead
    case 'Failing checks': return row.build === 'FAILURE' || row.build === 'ERROR'
    case 'No release published': return row.sha && !row.released
    default: return !choice || choice === dep?.kind
  }
}

function Cells({ row, dep, report }: { row: Row; dep?: Dependency; report: Report }) {
  const repo = 'https://github.com/' + row.name
  const parent = row.deps?.find(d => d.kind === 'Parent')
  const tag = encodeURIComponent(row.tag ?? '')
  const label = row.archived ? 'Archived' : row.diverged ? 'Diverged' : candidate(row) ? 'Review for release'
    : !row.released ? 'No confirmed release' : row.ahead === 0 ? 'At release' : 'Review needed'
  return <>
    <td><a href={row.sha && !row.problem ? repo + '/blob/' + row.sha + '/pom.xml' : repo}>{row.name}</a>
      {row.problem && <small className="repo-name">{row.problem}</small>}</td>
    {dep ? <>
      <td>{dep.id}</td><td>{dep.kind}</td><td>{dep.version || '—'}</td>
      <td>{dep.newer ? <a href={'https://central.sonatype.com/artifact/' + dep.id.split(':').map(encodeURIComponent).join('/')}>{dep.newer} ↗</a> : '—'}</td>
    </> : report === 'components' ? <>
      <td>{parent ? parent.id.split(':')[1] + ' ' + parent.version : '—'}</td>
      <td>{row.javaSource ? <a href={row.javaSource}>{row.java} (parent)</a> : row.java || '—'}</td><td>{row.maven || '—'}</td><td>{row.api || '—'}</td>
      <td>{row.junit ? 'Declared' : '—'}</td><td>{row.signals?.join(', ') || '—'}</td>
    </> : <>
      <td>{row.version || '—'}</td>
      <td>{row.tag ? <a href={repo + (row.released ? '/releases/tag/' : '/tree/') + tag}>{row.tag}{!row.released && ' (tag)'}</a> : '—'}</td>
      <td>{row.released ? new Date(row.released).toLocaleDateString() : '—'}</td>
      <td>{row.ahead != null ? <a href={repo + '/compare/' + tag + '...' + row.sha}>{row.ahead}</a> : '—'}</td>
      <td><a href={repo + '/actions'}>{row.build || '—'}</a></td><td>{row.sha ? label : 'Unknown'}</td>
    </>}
  </>
}

export function Estate({ report, repos }: { report: Report; repos: readonly string[] }) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [error, setError] = useState(false)
  const [search, setSearch] = useState('')
  const [choice, setChoice] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    fetch('./estate.json', { signal: controller.signal }).then(response => {
      if (!response.ok) throw new Error()
      return response.json()
    }).then(data => {
      if (!Array.isArray(data.rows) || !Array.isArray(data.trend)) throw new Error()
      setSnapshot(data)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [])
  if (error) return <p role="alert">Snapshot unavailable. Reload to try again.</p>
  if (!snapshot) return <p role="status">Loading snapshot…</p>
  if (report === 'adoption') return <Trend trend={snapshot.trend} />
  const scope = new Set(repos)
  const items = snapshot.rows.filter(r => scope.has(r.name.split('/')[1]))
    .flatMap(row => {
      const deps: (Dependency | undefined)[] = report === 'dependencies' ? row.deps ?? [] : [undefined]
      return deps.map(dep => ({ row, dep }))
    }).filter(({ row, dep }) => include(row, choice, dep) &&
      [row.name, ...(dep ? [dep.id, dep.version, dep.newer] : [row.java, row.maven, row.api, row.tag, row.deps?.find(d => d.kind === 'Parent')?.id])]
        .join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  if (report === 'releases') items.sort((a, b) => (b.row.ahead ?? -1) - (a.row.ahead ?? -1))
  return <section className="estate">
    <div className="tools">
      <label>Search<input type="search" value={search} placeholder="Repository or version" onChange={e => setSearch(e.target.value)} /></label>
      <label>Show<select value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="">All</option>{options[report].map(o => <option key={o}>{o}</option>)}
      </select></label>
      <strong>{items.length} results</strong>
      <span className="muted">Snapshot {new Date(snapshot.updated).toLocaleString()}</span>
    </div>
    <p>{guidance[report]} {report === 'dependencies' && <span>Central metadata available for {snapshot.checked} of {snapshot.coordinates} numeric coordinates. A dash means no newer version was established.</span>}</p>
    <div className="report-scroll">
      <table><thead><tr>{headers[report].map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{items.map(({ row, dep }, i) => <tr key={i}><Cells row={row} dep={dep} report={report} /></tr>)}</tbody>
      </table>
    </div>
  </section>
}
