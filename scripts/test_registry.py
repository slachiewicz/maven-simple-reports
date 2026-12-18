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
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from registry_build_status import build_status
from registry_reexamine import examine


class RegistryTest(unittest.TestCase):
    def test_incomplete_probe_preserves_last_success(self):
        for check in (examine, build_status):
            with self.subTest(check=check.__name__):
                entry = dict(repo='example/project', state='active', live_signal='Wrapper',
                             build='SUCCESS', last_checked='old', build_checked='old')
                before = entry.copy()
                with patch('registry_lib.gh', side_effect=[('ok', {}), ('error', 'timeout')]):
                    check(entry)
                self.assertEqual(before, entry)

    def test_confirmed_removal(self):
        entry = dict(repo='example/project', state='active', live_signal='Wrapper')
        with patch('registry_lib.gh', return_value=('404', None)):
            examine(entry)
        self.assertEqual('gone', entry['state'])
        self.assertIsNone(entry['live_signal'])

    def test_render_snapshot_age_and_reject_empty_registry(self):
        with tempfile.TemporaryDirectory() as work:
            source = Path(work) / 'registry.json'
            report = Path(work) / 'report.html'
            command = [sys.executable, Path(__file__).with_name('render_registry_report.py'),
                       source, report]
            source.write_text(json.dumps(dict(updated='2020-01-02T03:04:00Z',
                                              repos=[dict(repo='example/project', state='active')])))
            subprocess.run(command, check=True)
            html = report.read_text()
            self.assertIn('2020-01-02 03:04 UTC', html)
            self.assertIn('id=freshness', html)
            self.assertNotIn('hidden', html.split('id=freshness', 1)[1].split('>', 1)[0])
            source.write_text('{"repos":[]}')
            self.assertNotEqual(0, subprocess.run(command, capture_output=True).returncode)
            self.assertEqual(html, report.read_text())
