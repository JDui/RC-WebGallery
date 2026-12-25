"""Linux regressions for the disposable Chromium profile used by the XHS worker."""

import asyncio
import contextlib
import os
from pathlib import Path
import signal
import socket
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


if sys.platform == 'linux':
    from xhs_worker.profile_lock import ProfileBusy, acquire_profile_lock


SINGLETONS = ('SingletonLock', 'SingletonCookie', 'SingletonSocket')
COOKIE_TOKEN = '11778622298783987023'
MISSING_PID = 4194303


@unittest.skipUnless(sys.platform == 'linux', 'Chromium Singleton links are Linux-specific')
class ProfileLockTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.profile = self.root / 'chromium-profile'
        self.profile.mkdir()
        self.socket_dir = Path(self.enterContext(
            tempfile.TemporaryDirectory(prefix='org.chromium.Chromium.')
        ))
        self.socket_path = self.socket_dir / 'SingletonSocket'

    def make_singletons(self, hostname=None, pid=MISSING_PID):
        (self.profile / 'SingletonLock').symlink_to(f'{hostname or socket.gethostname()}-{pid}')
        (self.profile / 'SingletonCookie').symlink_to(COOKIE_TOKEN)
        (self.profile / 'SingletonSocket').symlink_to(self.socket_path)
        (self.socket_dir / 'SingletonCookie').symlink_to(COOKIE_TOKEN)

    def assert_singletons_present(self):
        for name in SINGLETONS:
            self.assertTrue(os.path.lexists(self.profile / name), name)

    def assert_singletons_removed(self):
        for name in SINGLETONS:
            self.assertFalse(os.path.lexists(self.profile / name), name)

    def test_dead_owner_preserves_profile_data_and_link_targets(self):
        self.make_singletons()
        with socket.socket(socket.AF_UNIX) as stale_socket:
            stale_socket.bind(str(self.socket_path))
        files = {
            self.profile / 'Default' / 'Cookies': b'synthetic cookie database',
            self.profile / 'Default' / 'Login Data': b'synthetic login database',
            self.profile / 'Local State': b'{"profile":{"last_used":"Default"}}',
            self.profile / COOKIE_TOKEN: b'cookie link target',
            self.profile / f'{socket.gethostname()}-{MISSING_PID}': b'lock link target',
        }
        for path, content in files.items():
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(content)

        with acquire_profile_lock(self.root):
            self.assert_singletons_removed()

        self.assertTrue(self.socket_path.is_socket())
        self.assertEqual(os.readlink(self.socket_dir / 'SingletonCookie'), COOKIE_TOKEN)
        for path, content in files.items():
            self.assertEqual(path.read_bytes(), content)

    def test_previous_hostname_recovers_after_container_recreation(self):
        old_hostname = 'previous-container'
        with patch('socket.gethostname', return_value=old_hostname):
            with acquire_profile_lock(self.root):
                self.make_singletons()

        with patch('socket.gethostname', return_value='replacement-container'):
            with acquire_profile_lock(self.root):
                self.assert_singletons_removed()

    @unittest.skipUnless(Path('/.dockerenv').exists(), 'legacy fallback is Docker-specific')
    def test_empty_legacy_flock_recovers_after_container_recreation(self):
        lock = self.root / '.profile.lock'
        lock.touch()
        original_mtime = lock.stat().st_mtime_ns
        self.make_singletons(hostname='160b5d08f02f')
        singleton_ctime = (self.profile / 'SingletonLock').lstat().st_ctime_ns
        with patch('socket.gethostname', return_value='abcde1234567'):
            newer_mtime = singleton_ctime + 1_000_000_000
            os.utime(lock, ns=(newer_mtime, newer_mtime))
            with self.assertRaises(ProfileBusy):
                with acquire_profile_lock(self.root):
                    self.fail('legacy flock newer than Chromium lock was accepted')
            self.assert_singletons_present()

            os.utime(lock, ns=(original_mtime, original_mtime))
            with acquire_profile_lock(self.root):
                self.assert_singletons_removed()

    def test_unrecognized_hostname_is_not_removed(self):
        self.make_singletons(hostname='unrecognized-container')
        with self.assertRaises(ProfileBusy):
            with acquire_profile_lock(self.root):
                self.fail('unknown owner was accepted')
        self.assert_singletons_present()

    def test_running_pid_is_left_alone(self):
        self.make_singletons(pid=os.getpid())
        with self.assertRaises(ProfileBusy):
            with acquire_profile_lock(self.root):
                self.fail('live owner was accepted')
        self.assert_singletons_present()

    def test_listening_socket_is_left_alone(self):
        self.make_singletons()
        with socket.socket(socket.AF_UNIX) as active_socket:
            active_socket.bind(str(self.socket_path))
            active_socket.listen()
            with self.assertRaises(ProfileBusy):
                with acquire_profile_lock(self.root):
                    self.fail('live socket was accepted')
            self.assert_singletons_present()
            self.assertTrue(self.socket_path.is_socket())

    def test_concurrent_flock_blocks_cleanup(self):
        with acquire_profile_lock(self.root):
            self.make_singletons()
            with self.assertRaises(ProfileBusy):
                with acquire_profile_lock(self.root):
                    self.fail('second acquisition succeeded while flock was held')
            self.assert_singletons_present()
        with acquire_profile_lock(self.root):
            self.assert_singletons_removed()

    def test_malformed_singletons_are_left_alone(self):
        invalid = (
            ('SingletonLock', None),
            ('SingletonCookie', None),
            ('SingletonSocket', None),
            ('SingletonLock', '/tmp/unexpected-lock'),
            ('SingletonCookie', '../unexpected-cookie'),
            ('SingletonSocket', 'relative/SingletonSocket'),
            ('SingletonSocket', '/tmp/unexpected-file-name'),
        )
        for name, target in invalid:
            with self.subTest(name=name, target=target):
                with contextlib.ExitStack() as cleanup:
                    self.make_singletons()
                    for path in [*(self.profile / name for name in SINGLETONS),
                                 self.socket_dir / 'SingletonCookie']:
                        cleanup.callback(path.unlink, missing_ok=True)
                    path = self.profile / name
                    path.unlink()
                    if target is None:
                        path.write_bytes(b'keep this file')
                    else:
                        path.symlink_to(target)

                    with self.assertRaises(ProfileBusy):
                        with acquire_profile_lock(self.root):
                            self.fail('malformed Singleton entry was accepted')
                    self.assert_singletons_present()
                    if target is None:
                        self.assertEqual(path.read_bytes(), b'keep this file')
                    else:
                        self.assertEqual(os.readlink(path), target)

    @unittest.skipUnless(os.environ.get('RC_XHS_CHROMIUM_TEST') == '1',
                         'requires the packaged Chromium and the project container sandbox')
    def test_abrupt_chromium_exit_can_restart_with_cookie(self):
        from xhs_worker.runtime import BrowserFault, BrowserRuntime

        cookie_url = 'https://offline-profile-test.invalid/'
        cookie = {
            'name': 'synthetic_login', 'value': 'persisted',
            'url': cookie_url, 'expires': int(time.time()) + 3600,
        }

        async def exercise_runtime():
            runtime = BrowserRuntime(self.root, 'synthetic')
            reaper = asyncio.create_task(runtime.reap())
            try:
                with acquire_profile_lock(self.root):
                    with self.assertRaisesRegex(BrowserFault, '^PROFILE_BUSY$'):
                        await runtime._launch()

                await runtime._launch()
                await runtime.context.add_cookies([cookie])
                await runtime._close()
                await runtime._launch()
                self.assert_singletons_present()
                runtime.session_id = 'synthetic-session'
                runtime.session_deadline = time.monotonic() + 60
                hostname, pid = os.readlink(self.profile / 'SingletonLock').rsplit('-', 1)
                self.assertEqual(hostname, socket.gethostname())
                os.kill(int(pid), signal.SIGKILL)

                async def wait_for_reaper():
                    while runtime.state != 'WORKER_ERROR':
                        await asyncio.sleep(0.05)

                await asyncio.wait_for(wait_for_reaper(), timeout=3)
                self.assertIsNone(runtime.context)
                self.assertIsNone(runtime.playwright)
                self.assertIsNone(runtime.profile_lock)
                self.assertIsNone(runtime.session_id)
                self.assertEqual(runtime.session_deadline, 0)
                self.assert_singletons_removed()

                await runtime._launch()
                await runtime.page.goto('about:blank')
                self.assertEqual(runtime.page.url, 'about:blank')
                cookies = {item['name']: item['value']
                           for item in await runtime.context.cookies(cookie_url)}
                self.assertEqual(cookies.get('synthetic_login'), 'persisted')
            finally:
                reaper.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await reaper
                await runtime._close()

        asyncio.run(exercise_runtime())


@unittest.skipUnless(sys.platform == 'linux', 'the XHS worker uses Linux profile locks')
class BrowserLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from xhs_worker.runtime import BrowserRuntime

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.runtime = BrowserRuntime(root, 'synthetic')

    def start_reaper(self):
        task = asyncio.create_task(self.runtime.reap())

        async def stop_reaper():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

        self.addAsyncCleanup(stop_reaper)

    def observe_close(self):
        closed = asyncio.Event()
        close = self.runtime._close

        async def notify_after_close():
            await close()
            closed.set()

        self.enterContext(patch.object(self.runtime, '_close', side_effect=notify_after_close))
        return closed

    async def test_idle_reaper_waits_without_a_timer(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, 'call_later', wraps=loop.call_later) as call_later:
            with patch.object(self.runtime._lifecycle_changed, 'wait',
                              wraps=self.runtime._lifecycle_changed.wait) as wait:
                self.start_reaper()
                await asyncio.sleep(0)
                await asyncio.sleep(0)
                wait.assert_awaited_once()
                call_later.assert_not_called()

    async def test_login_closes_once_at_deadline(self):
        closed = self.observe_close()
        self.start_reaper()
        await asyncio.sleep(0)
        self.runtime.state = 'LOGIN_IN_PROGRESS'
        self.runtime.login_deadline = time.monotonic() + 0.05
        self.runtime._lifecycle_changed.set()

        await asyncio.wait_for(closed.wait(), timeout=1)
        self.assertEqual(self.runtime.state, 'LOGIN_REQUIRED')
        self.assertEqual(self.runtime.login_deadline, 0)
        self.runtime._close.assert_awaited_once()

    async def test_session_expiration_rechecks_renewal_under_lock(self):
        closed = self.observe_close()
        self.runtime.state = 'RUNNING'
        self.runtime.session_id = 'synthetic-session'
        lock_waiting = asyncio.Event()
        acquire = self.runtime.lock.acquire

        async def observe_acquire():
            lock_waiting.set()
            return await acquire()

        async with self.runtime.lock:
            with patch.object(self.runtime.lock, 'acquire', side_effect=observe_acquire):
                self.runtime.session_deadline = time.monotonic() + 0.05
                self.start_reaper()
                await asyncio.wait_for(lock_waiting.wait(), timeout=1)
                self.runtime._require_session('synthetic-session')

        await asyncio.sleep(0)
        self.runtime._close.assert_not_awaited()
        self.assertEqual(self.runtime.session_id, 'synthetic-session')
        self.assertEqual(self.runtime.state, 'RUNNING')

        self.runtime.session_deadline = time.monotonic() + 0.05
        self.runtime._lifecycle_changed.set()
        await asyncio.wait_for(closed.wait(), timeout=1)
        self.assertIsNone(self.runtime.session_id)
        self.assertEqual(self.runtime.session_deadline, 0)
        self.assertEqual(self.runtime.state, 'READY')
        self.runtime._close.assert_awaited_once()
