import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CHECK = Path(__file__).resolve().parents[1] / '.github/scripts/check-weekly-release.sh'
DAY = 86400
FIRST_RUN = 1_800_000_000


class RevisionAssets(unittest.TestCase):
    def test_interrupted_and_mismatched_release_inventory_is_incomplete_until_repaired(self):
        revision = 'a' * 40
        with tempfile.TemporaryDirectory() as folder:
            release = dict(tag_name='weekly-' + revision, draft=False, assets=[])

            def check(expected):
                result = subprocess.run([sys.executable, str(CHECK.with_name('verify-revision-assets.py')), revision, folder],
                                        input=json.dumps(release), text=True, capture_output=True)
                self.assertEqual(result.returncode, expected, result.stderr)

            # A reserved tag without any uploaded assets is insufficient.
            for name in ('compose.yaml', 'compose.volume.yaml', 'zotero-connector.zip'):
                check(1)
                payload = ('fixture ' + name).encode()
                (Path(folder) / name).write_bytes(payload)
                release['assets'].append(dict(name=name, state='uploaded', size=len(payload),
                                              digest='sha256:' + hashlib.sha256(payload).hexdigest()))
            check(0)
            release['draft'] = True
            check(1)
            release['draft'] = False
            connector = release['assets'].pop()
            check(1)
            for change in (dict(state='starter'), dict(digest='sha256:' + '0' * 64), dict(size=0)):
                release['assets'].append(connector | change)
                check(1)
                release['assets'].pop()
            release['assets'].append(connector)
            check(0)
            release['tag_name'] = 'weekly-' + 'b' * 40
            check(1)


class WeeklyRelease(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME='Test', GIT_AUTHOR_EMAIL='test@example.invalid',
                        GIT_COMMITTER_NAME='Test', GIT_COMMITTER_EMAIL='test@example.invalid',
                        GIT_TEST_DATE_NOW=str(FIRST_RUN), GITHUB_REPOSITORY='test/repo',
                        GITHUB_OUTPUT=str(self.root / 'output'),
                        PATH=str(self.root) + os.pathsep + os.environ['PATH'])
        self.git('init', '-q', '-b', 'main')
        self.git('init', '--bare', '-q', str(self.root / 'origin'))
        self.git('remote', 'add', 'origin', str(self.root / 'origin'))
        self.calls = self.root / 'calls'
        self.env['CALLS'] = str(self.calls)
        gh = self.root / 'gh'
        gh.write_text("""#!/bin/sh
set -eu
test "$1" = api
echo "$3" >> "$CALLS"
if [ "${API_FAILURE:-}" = yes ]; then exit 1; fi
if [ "$3" = "repos/test/repo/commits/${MERGED_COMMIT:-none}/pulls" ]; then echo 123; fi
""")
        gh.chmod(0o755)
        self.commit('initial', FIRST_RUN - 14 * DAY)

    def git(self, *args, timestamp=None):
        env = self.env.copy()
        if timestamp is not None:
            env.update(GIT_COMMITTER_DATE=f'{timestamp} +0000', GIT_AUTHOR_DATE=f'{timestamp} +0000')
        return subprocess.check_output(['git', *args], cwd=self.repo, env=env, text=True).strip()

    def commit(self, message, timestamp=FIRST_RUN):
        self.git('commit', '-q', '--allow-empty', '-m', message, timestamp=timestamp)
        return self.git('rev-parse', 'HEAD')

    def check(self, *, candidate=None, **env):
        # Each hosted attempt checks out current main and fetches tags from the remote.
        self.git('push', '-q', 'origin', 'main')
        checkout = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(checkout.cleanup)
        self.git('clone', '-q', '--branch', 'main', str(self.root / 'origin'), checkout.name)
        self.calls.write_text('')
        output = Path(self.env['GITHUB_OUTPUT'])
        output.write_text('')
        command = ['bash', str(CHECK)]
        if candidate:
            subprocess.run(['git', 'checkout', '-q', '--detach', candidate], cwd=checkout.name, check=True)
            command.append('confirm')
        subprocess.run(command, cwd=checkout.name, env=self.env | env,
                       text=True, capture_output=True, check=True)
        lines = output.read_text().splitlines()
        if lines:
            expected = ['publish=true']
            if not candidate:
                expected.append('revision=' + self.git('rev-parse', 'HEAD'))
            self.assertEqual(lines, expected)
            return True
        return False

    def test_failed_first_build_and_superseded_retry(self):
        self.git('switch', '-qc', 'feature')
        self.commit('feature')
        self.git('switch', '-q', 'main')
        self.git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature', timestamp=FIRST_RUN)
        self.git('push', '-q', 'origin', 'HEAD:refs/tags/weekly-backup')
        self.assertTrue(self.check())
        self.assertEqual(self.calls.read_text(), '')
        self.assertTrue(self.check(GIT_TEST_DATE_NOW=str(FIRST_RUN + 14 * DAY)))
        old_event_sha = self.git('rev-parse', 'HEAD')
        newer = self.commit('new main revision', FIRST_RUN + 14 * DAY)
        self.assertTrue(self.check())
        self.git('push', '-q', 'origin', f'{newer}:refs/tags/weekly-{newer}')
        self.assertFalse(self.check(GITHUB_SHA=old_event_sha))
        self.assertEqual(self.calls.read_text(), '')

    def test_publish_rechecks_the_tested_revision_on_retry(self):
        tested = self.commit('tested revision')
        newer = self.commit('main advanced during the build')
        self.git('push', '-q', 'origin', f'{newer}:refs/tags/weekly-manual-backup')
        self.assertTrue(self.check(candidate=tested))
        self.git('tag', '-a', f'weekly-{newer}', newer, '-m', 'newer release')
        self.git('push', '-q', 'origin', f'refs/tags/weekly-{newer}')
        self.assertFalse(self.check(candidate=tested))
        self.assertFalse(self.check(candidate=newer))
        self.assertTrue(self.check(candidate=self.commit('after the release')))
        self.assertEqual(self.calls.read_text(), '')

    def test_idle_runs_only_check_new_commits(self):
        first = self.commit('direct push')
        self.assertFalse(self.check())
        self.assertEqual(self.calls.read_text().splitlines(), [f'repos/test/repo/commits/{first}/pulls'])
        self.assertFalse(self.check())
        self.assertEqual(self.calls.read_text(), '')
        squash = self.commit('squashed pull request')
        self.assertTrue(self.check(MERGED_COMMIT=squash))
        self.assertEqual(self.calls.read_text().splitlines(), [f'repos/test/repo/commits/{squash}/pulls'])

    def test_api_error_keeps_the_range_pending(self):
        squash = self.commit('rebased pull request')
        with self.assertRaises(subprocess.CalledProcessError):
            self.check(API_FAILURE='yes')
        self.assertTrue(self.check(MERGED_COMMIT=squash, GIT_TEST_DATE_NOW=str(FIRST_RUN + 14 * DAY)))
