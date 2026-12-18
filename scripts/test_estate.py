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
import unittest
from unittest.mock import patch

from estate import declarations, numeric, parent_java, summary


class EstateTest(unittest.TestCase):
    def test_managed_version_and_property(self):
        row = declarations("""<project xmlns="http://maven.apache.org/POM/4.0.0">
          <properties><javaVersion>17</javaVersion><junitVersion>4.13.2</junitVersion></properties>
          <dependencyManagement><dependencies><dependency>
            <groupId>junit</groupId><artifactId>junit</artifactId><version>${junitVersion}</version>
          </dependency></dependencies></dependencyManagement>
          <dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId></dependency></dependencies>
        </project>""")
        self.assertTrue(row['junit'])
        self.assertEqual('17', row['java'])
        self.assertEqual('4.13.2', row['deps'][0]['version'])
        self.assertEqual('Direct', row['deps'][0]['kind'])

    def test_numeric_comparison(self):
        self.assertGreater(numeric('3.10.0'), numeric('3.9.9'))
        self.assertEqual(numeric('2'), numeric('2.0'))
        for value in ('4.0.0-rc-3', '4.1-SNAPSHOT', '${unknown}', ''):
            self.assertFalse(numeric(value))

    def test_parent_source(self):
        with patch('estate.urllib.request.urlopen') as request:
            request.return_value.__enter__.return_value.read.return_value = (
                b'<project><properties><javaVersion>8</javaVersion></properties></project>')
            java, url = parent_java('example:parent', '23')
            self.assertEqual('8', java)
            self.assertTrue(url.endswith('/parent/23/parent-23.pom'))

    def test_tag_fallback_and_maven_4_workflow(self):
        data = dict(isArchived=False, defaultBranchRef=dict(name='main', target=dict(oid='abc')),
                    refs=dict(nodes=[dict(name='v1')]),
                    flows=dict(entries=[dict(name='test.yml', object=dict(text='maven4-enabled: true'))]))
        row = summary('example/project', data)
        self.assertIsNone(row['released'])
        self.assertEqual('v1', row['tag'])
        self.assertEqual(['CI reference'], row['signals'])
        self.assertEqual('UNKNOWN', row['build'])
        self.assertEqual('No root POM', row['problem'])
