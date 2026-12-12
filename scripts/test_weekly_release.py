import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CHECK = Path(__file__).resolve().parents[1] / '.github/scripts/check-weekly-release.sh'
VERIFY = CHECK.with_name('verify-revision-assets.py')
PUBLISH = CHECK.with_name('publish-service-images.sh')
DAY = 86400
FIRST_RUN = 1_800_000_000


class RevisionAssets(unittest.TestCase):
    def test_interrupted_and_mismatched_release_inventory_is_incomplete_until_repaired(self):
        revision = 'a' * 40
        with tempfile.TemporaryDirectory() as folder:
            release = dict(tag_name='weekly-' + revision, draft=False, assets=[])

            def check(expected):
                result = subprocess.run([sys.executable, str(VERIFY), revision, folder],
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
        self.release = self.root / 'release.json'
        self.env['FAKE_RELEASE'] = str(self.release)
        gh = self.root / 'gh'
        gh.write_text("""#!/bin/sh
set -eu
test "$1" = api
if [ "$3" = 'repos/test/repo/releases?per_page=100' ]; then
    if [ "${API_FAILURE:-}" = yes ]; then exit 1; fi
    if [ -f "$FAKE_RELEASE" ]; then cat "$FAKE_RELEASE"; else echo '[]'; fi
    exit 0
fi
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

    def complete_release(self, revision):
        release = dict(tag_name='weekly-' + revision, draft=False, assets=[])
        for name in ('compose.yaml', 'compose.volume.yaml', 'zotero-connector.zip'):
            (self.root / name).write_text(name)
            release['assets'].append(dict(name=name, state='uploaded', size=len(name),
                                          digest='sha256:' + hashlib.sha256(name.encode()).hexdigest()))
        release['body'] = subprocess.check_output([sys.executable, str(VERIFY), revision, str(self.root)],
                                                  input=json.dumps(release), text=True)
        self.release.write_text(json.dumps([release]))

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
        self.complete_release(newer)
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
        self.assertTrue(self.check(candidate=newer))  # Tag exists, but the release was interrupted.
        self.complete_release(newer)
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

    def test_a_missing_or_replaced_asset_invalidates_completion_for_the_same_tag(self):
        revision = self.commit('release candidate')
        self.git('push', '-q', 'origin', f'{revision}:refs/tags/weekly-{revision}')
        self.assertTrue(self.check())
        with self.assertRaises(subprocess.CalledProcessError):
            self.check(candidate=revision, API_FAILURE='yes')
        self.complete_release(revision)
        self.assertFalse(self.check())
        state = json.loads(self.release.read_text())
        asset = state[0]['assets'].pop()
        self.release.write_text(json.dumps(state))
        self.assertTrue(self.check(candidate=revision))
        state[0]['assets'].append(asset | dict(digest='sha256:' + '0' * 64))
        self.release.write_text(json.dumps(state))
        self.assertTrue(self.check())

    def test_publication_resumes_after_each_interruption_and_verifies_before_latest(self):
        revision = self.commit('tested build')
        artifacts = self.root / 'tested'
        artifacts.mkdir()
        archive = artifacts / 'zotero-connector.zip'
        archive.write_bytes(b'tested client')
        (self.repo / 'compose.yaml').write_text('ghcr.io/angeladmerkel/zotpub-library:latest\n'
                                                'ghcr.io/angeladmerkel/zotpub-translation:latest\n')
        (self.repo / 'compose.volume.yaml').write_text('volume override')
        self.env.update(REVISION=revision, GITHUB_SERVER_URL='https://example.invalid', GH_TOKEN='',
                        GITHUB_TOKEN='', DOCKER_HOST='unix:///nonexistent/fixture.sock')
        # Both command names resolve to local, file-backed fakes. No network or daemon is used.
        for name in ('gh', 'docker'):
            tool = self.root / name
            tool.write_text('#!' + sys.executable + '\n' + RELEASE_FIXTURE)
            tool.chmod(0o755)

        def publish(stop=''):
            self.calls.write_text('')
            result = subprocess.run(['bash', str(PUBLISH), 'invalid.example/test', revision,
                                     str(artifacts / 'compose.yaml'), str(archive)],
                                    cwd=self.repo, env=self.env | {'STOP':stop}, text=True, capture_output=True)
            self.assertEqual(result.returncode != 0, bool(stop), result.stderr)
            return self.calls.read_text()

        before = publish('create')
        self.assertIn('push invalid.example/test-connector:' + revision, before)
        self.assertNotIn(':latest', before)
        self.assertFalse(self.release.exists())
        partial = publish('upload')
        self.assertNotIn(':latest', partial)
        self.assertTrue(json.loads(self.release.read_text())[0]['draft'])
        self.git('push', '-q', 'origin', f'{revision}:refs/tags/weekly-{revision}')
        self.assertTrue(self.check(candidate=revision))
        corrupted = publish('bad-download')
        self.assertNotIn(':latest', corrupted)
        self.assertEqual(corrupted.count('release upload'), 1)
        interrupted = publish('promotion')
        self.assertLess(interrupted.index('--draft=false'), interrupted.index(':latest'))
        self.assertNotIn('release upload', interrupted)
        self.assertTrue(self.check(candidate=revision))
        resumed = publish()
        self.assertNotIn('release upload', resumed)
        self.assertLess(resumed.index('push invalid.example/test-connector:latest'), resumed.index('--latest --notes-file'))
        self.assertFalse(self.check(candidate=revision))
        (self.root / 'uploaded/zotero-connector.zip').write_bytes(b'broken client')
        (self.root / 'uploaded/compose.volume.yaml').unlink()
        self.assertTrue(self.check(candidate=revision))
        repaired = publish()
        self.assertEqual(repaired.count('release upload'), 2)
        self.assertEqual((self.root / 'uploaded/zotero-connector.zip').read_bytes(), archive.read_bytes())
        self.assertFalse(self.check(candidate=revision))


RELEASE_FIXTURE = r"""
import hashlib, json, os, shutil, sys
from pathlib import Path

tool, args = Path(sys.argv[0]).name, sys.argv[1:]
stop, revision = os.environ.get('STOP'), os.environ['REVISION']
state = Path(os.environ['FAKE_RELEASE'])
uploads = state.parent / 'uploaded'
uploads.mkdir(exist_ok=True)
with open(os.environ['CALLS'], 'a') as log:
    print(tool, *args, file=log)
def field(name):
    return args[args.index(name) + 1]
def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()
if tool == 'docker':
    if args[:2] == ['image', 'inspect']:
        tag = args[-1]
        arch = tag.split('-')[-1]
        if 'RepoDigests' in field('--format'):
            print(json.dumps([tag.split(':')[0] + '@' + digest(arch.encode())]))
        elif '-connector:' in tag:
            print(revision)
        else:
            print('linux/' + arch, revision)
    elif args[:3] == ['buildx','imagetools','create']:
        if '--metadata-file' in args:
            Path(field('--metadata-file')).write_text(json.dumps({'containerimage.descriptor':{'digest':digest(args[4].encode())}}))
        elif stop == 'promotion' and '-translation:latest' in field('--tag'):
            sys.exit(71)
    elif args[:3] == ['buildx','imagetools','inspect']:
        print(json.dumps({'manifests':[dict(platform=dict(os='linux',architecture=a),digest=digest(a.encode()))
                                      for a in ['amd64','arm64']]}))
    else:
        assert args[0] in ('tag','push')
    sys.exit()

release = json.loads(state.read_text())[0] if state.exists() else None
if args[0] == 'api':
    if release:
        release['assets'] = [dict(name=f.name, size=f.stat().st_size, digest=digest(f.read_bytes()), state='uploaded')
                             for f in uploads.iterdir()]
    print(json.dumps([release] if release else []))
    sys.exit()
assert args[0] == 'release' and args[2] == 'weekly-' + revision
if args[1] == 'create':
    if stop == 'create': sys.exit(72)
    assert not release and '--draft' in args
    release = dict(tag_name=args[2], draft=True, target_commitish=field('--target'))
elif args[1] == 'upload':
    source = Path(args[3])
    if stop == 'upload' and source.suffix == '.zip': sys.exit(73)
    shutil.copyfile(source, uploads / source.name)
elif args[1] == 'download':
    source = uploads / field('--pattern')
    dest = Path(field('--dir')) / source.name
    shutil.copyfile(source, dest)
    if stop == 'bad-download' and source.suffix == '.zip': dest.write_bytes(b'bad download')
else:
    assert args[1] == 'edit'
    if '--draft=false' in args:
        assert '--latest=false' in args
        release['draft'] = False
if '--notes-file' in args: release['body'] = Path(field('--notes-file')).read_text()
state.write_text(json.dumps([release]))
"""
