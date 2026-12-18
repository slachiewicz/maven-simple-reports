#!/usr/bin/env python3
#
# Copyright 2026 The Apache Software Foundation
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
"""Publish public root POM declarations and default-branch release signals."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import cache
import json
from pathlib import Path
import re
import subprocess
import sys
import urllib.request
from xml.etree import ElementTree as ET

FIELDS = """
  isArchived
  defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
  latestRelease { tagName publishedAt }
  refs(refPrefix:"refs/tags/",first:1,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}) { nodes { name } }
  pom:object(expression:"HEAD:pom.xml") { ... on Blob { text } }
  wrapper:object(expression:"HEAD:.mvn/wrapper/maven-wrapper.properties") { ... on Blob { text } }
  flows:object(expression:"HEAD:.github/workflows") { ... on Tree { entries { name object { ... on Blob { text } } } } }
"""


def collect(queries):
    """Batch independent repositories. Preserve successful aliases on partial errors."""
    result = {}
    items = list(queries.items())
    for i in range(0, len(items), 8):
        batch = items[i:i+8]
        parts = []
        for j, (name, fields) in enumerate(batch):
            owner, repo = name.split('/')
            parts.append(f'r{j}:repository(owner:{json.dumps(owner)},name:{json.dumps(repo)}){{{fields}}}')
        query = 'query {' + ' '.join(parts) + '}'
        for attempt in range(2):
            try:
                response = subprocess.run(['gh', 'api', 'graphql', '--input', '-'],
                                          input=json.dumps({'query': query}), text=True,
                                          capture_output=True, timeout=45)
                data = json.loads(response.stdout).get('data')
                if data:
                    result.update({name: data.get(f'r{j}') for j, (name, _) in enumerate(batch)})
                    break
            except (ValueError, subprocess.TimeoutExpired):
                pass
        else:
            print(f'Unavailable batch starting at {batch[0][0]}', file=sys.stderr)
    return result


def declarations(text):
    if not text:
        return {'problem': 'No root POM'}
    if '<!DOCTYPE' in text:
        return {'problem': 'Unsupported XML declaration'}
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return {'problem': 'Invalid root POM'}
    for node in root.iter():
        node.tag = node.tag.split('}')[-1]
    props = {e.tag: (e.text or '').strip() for e in root.findall('properties/*')}
    props['project.version'] = root.findtext('version') or root.findtext('parent/version') or ''
    props['project.groupId'] = root.findtext('groupId') or root.findtext('parent/groupId') or ''

    def resolve(value):
        value = (value or '').strip()
        for _ in range(8):
            match = re.fullmatch(r'\$\{([^}]+)\}', value)
            if not match or match[1] not in props:
                break
            value = props[match[1]]
        return value

    def prop(*keys):
        return next((resolve(props[k]) for k in keys if props.get(k)), '')

    deps = []
    for path, kind in [('parent', 'Parent'), ('dependencies/dependency', 'Direct'),
                       ('dependencyManagement/dependencies/dependency', 'Managed')]:
        for dep in root.findall(path):
            group, artifact, version = [resolve(dep.findtext(k)) for k in ('groupId', 'artifactId', 'version')]
            if group and artifact:
                deps.append(dict(id=group + ':' + artifact, version=version, kind=kind))
    managed = {d['id']: d['version'] for d in deps if d['kind'] == 'Managed'}
    for dep in deps:
        if not dep['version'] and managed.get(dep['id']):
            dep['version'] = managed[dep['id']]
    api = next((d['version'] for d in deps if d['id'] in
                ('org.apache.maven:maven-plugin-api', 'org.apache.maven:maven-core',
                 'org.apache.maven:maven-api-core') and d['version']), '')
    return dict(deps=deps, version=resolve(props['project.version']),
                java=prop('maven.compiler.release', 'javaVersion', 'java.version', 'jdk.version',
                          'maven.compiler.target', 'maven.compiler.source'),
                maven=resolve(root.findtext('prerequisites/maven')) or prop('maven.min.version'),
                api=api or prop('mavenVersion', 'maven.version', 'mavenApiVersion'),
                model=root.findtext('modelVersion'), junit=any(d['id'] == 'junit:junit' for d in deps))


def numeric(version):
    if re.fullmatch(r'\d+(?:\.\d+){0,4}', version):
        return tuple(map(int, version.split('.'))) + (0,) * (4 - version.count('.'))
    return ()


@cache
def parent_java(coord, version, depth=0):
    if depth >= 5 or coord.count(':') != 1 or not numeric(version):
        return None
    group, artifact = coord.split(':')
    if not all(re.fullmatch(r'[\w-]+(?:\.[\w-]+)*', part) for part in (group, artifact)):
        return None
    url = (f"https://repo.maven.apache.org/maven2/{group.replace('.', '/')}/{artifact}/"
           f"{version}/{artifact}-{version}.pom")
    try:
        with urllib.request.urlopen(url, timeout=6) as stream:
            pom = declarations(stream.read(2_000_000).decode('utf-8'))
    except (OSError, ValueError):
        return None
    if pom.get('java'):
        return pom['java'], url
    parent = next((d for d in pom.get('deps', []) if d['kind'] == 'Parent'), None)
    if parent:
        return parent_java(parent['id'], parent['version'], depth + 1)
    return None


def latest(coord):
    group, artifact = coord.split(':')
    if not all(re.fullmatch(r'[\w-]+(?:\.[\w-]+)*', part) for part in (group, artifact)):
        return ''
    path = group.replace('.', '/') + '/' + artifact
    try:
        url = f'https://repo.maven.apache.org/maven2/{path}/maven-metadata.xml'
        with urllib.request.urlopen(url, timeout=6) as stream:
            versions = ET.fromstring(stream.read(2_000_000)).findall('versioning/versions/version')
        return max((v.text for v in versions if v.text and numeric(v.text)), key=numeric, default='')
    except (OSError, ET.ParseError, ValueError):
        return ''


def summary(name, data):
    if not data or not data.get('defaultBranchRef'):
        return dict(name=name, problem='Repository unavailable')
    ref = data['defaultBranchRef']
    head = ref['target']
    row = declarations((data.get('pom') or {}).get('text'))
    release = data.get('latestRelease') or {}
    tags = (data.get('refs') or {}).get('nodes') or []
    tag = release.get('tagName') or (tags[0]['name'] if tags else '')
    wrapper = (data.get('wrapper') or {}).get('text') or ''
    match = re.search(r'apache-maven-([\w.\-]+?)-bin\.', wrapper)
    signals = []
    if row.get('model') == '4.1.0':
        signals.append('POM 4.1')
    if match and match[1].startswith('4.'):
        signals.append('Wrapper ' + match[1])
    if row.get('api', '').startswith('4.'):
        signals.append('Maven 4 API')
    for flow in (data.get('flows') or {}).get('entries') or []:
        content = (flow.get('object') or {}).get('text') or ''
        if flow['name'].endswith(('.yml', '.yaml')) and re.search(
                r'apache-maven-4\.|maven[-_]?versions?:[^\n]*\b4\.\d|maven4-enabled:\s*true',
                '\n'.join(line.split('#')[0] for line in content.splitlines()), re.I):
            signals.append('CI reference')
            break
    row.update(name=name, archived=data['isArchived'], sha=head['oid'], branch=ref['name'],
               build=(head.get('statusCheckRollup') or {}).get('state') or 'UNKNOWN',
               tag=tag, released=release.get('publishedAt'), signals=signals)
    return row


def main():
    names = json.load(sys.stdin)
    data = collect(dict.fromkeys(names, FIELDS))
    rows = [summary(name, data.get(name)) for name in names]
    if not any(row.get('sha') for row in rows):
        raise SystemExit('No repository metadata returned')
    comparisons = collect({r['name']: 'defaultBranchRef { compare(headRef:' +
                           json.dumps('refs/tags/' + r['tag']) + ') { behindBy aheadBy } }'
                           for r in rows if r.get('tag')})
    coords = sorted({d['id'] for row in rows for d in row.get('deps', [])
                     if numeric(d['version']) and d['id'].count(':') == 1})
    with ThreadPoolExecutor(max_workers=4) as pool:
        versions = dict(zip(coords, pool.map(latest, coords)))
    for row in rows:
        parent = next((d for d in row.get('deps', []) if d['kind'] == 'Parent'), None)
        if parent and not row.get('java'):
            inherited = parent_java(parent['id'], parent['version'])
            if inherited:
                row['java'], row['javaSource'] = inherited
        repo = comparisons.get(row['name']) or {}
        comparison = (repo.get('defaultBranchRef') or {}).get('compare')
        if comparison:
            row.update(ahead=comparison['behindBy'], diverged=comparison['aheadBy'] > 0)
        for dep in row.get('deps', []):
            newest = versions.get(dep['id'], '')
            if numeric(dep['version']) and numeric(newest) > numeric(dep['version']):
                dep['newer'] = newest

    history = json.loads(Path(sys.argv[1]).read_text())
    trend = [[point['date'], point['by_forge']['github']['total']] for point in history
             if 'github' in point.get('by_forge', {})]
    print(f"{len(rows)} repositories, {len(comparisons)} comparisons, "
          f"{sum(bool(v) for v in versions.values())}/{len(coords)} metadata lookups, {len(trend)} dates",
          file=sys.stderr)
    json.dump(dict(updated=datetime.now(timezone.utc).isoformat(), rows=rows, trend=trend,
                   checked=sum(bool(v) for v in versions.values()), coordinates=len(coords)), sys.stdout)


if __name__ == '__main__':
    main()
