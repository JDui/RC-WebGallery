"""Recover Chromium's Linux singleton links under the worker's shared flock."""
import errno
import fcntl
import os
from pathlib import Path
import re
import socket
import stat


class ProfileBusy(RuntimeError):
    """Another owner is active, or the profile cannot safely be recovered."""


_LINKS = ('SingletonSocket', 'SingletonCookie', 'SingletonLock')
_OWNER = re.compile(r'([a-zA-Z0-9_.-]{1,255})-([1-9][0-9]{0,9})')
_MARKER = b'zzs-chromium-host:'


def _links(directory):
    entries = {}
    for name in _LINKS:
        try:
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if not stat.S_ISLNK(info.st_mode) or info.st_uid != os.geteuid():
            raise ProfileBusy
        entries[name] = (os.readlink(name, dir_fd=directory), info.st_ino, info.st_ctime_ns)
    return entries


def _check_socket(target):
    path = Path(target)
    if not path.is_absolute() or path.name != 'SingletonSocket' or '..' in path.parts:
        raise ProfileBusy
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid():
        raise ProfileBusy
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(0.2)
        if probe.connect_ex(target) not in (errno.ENOENT, errno.ECONNREFUSED):
            raise ProfileBusy


def _recover(directory, host, previous, lock_mtime_ns):
    entries = _links(directory)
    if not entries:
        return
    if 'SingletonLock' in entries:
        match = _OWNER.fullmatch(entries['SingletonLock'][0])
        if not match:
            raise ProfileBusy
        owner, pid = match.groups()
        if owner == host:
            try:
                os.kill(int(pid), 0)
            except ProcessLookupError:
                pass
            else:
                raise ProfileBusy
        elif previous != _MARKER + os.fsencode(owner):
            # Before host markers, the embedded Docker worker held the same
            # flock but left it empty. Only recognize Docker's default IDs.
            if (previous or lock_mtime_ns > entries['SingletonLock'][2] or not Path('/.dockerenv').exists()
                    or not all(re.fullmatch('[0-9a-f]{12}', value) for value in (owner, host))):
                raise ProfileBusy
    if 'SingletonCookie' in entries and not re.fullmatch('[0-9]{1,20}', entries['SingletonCookie'][0]):
        raise ProfileBusy
    if 'SingletonSocket' in entries:
        _check_socket(entries['SingletonSocket'][0])

    # Keep the owner link until last. Never traverse a link to remove its target.
    for name in _LINKS:
        if name in entries:
            if _links(directory) != entries:
                raise ProfileBusy
            os.unlink(name, dir_fd=directory)
            del entries[name]


def acquire_profile_lock(root: Path):
    """Return a locked file to hold for the entire browser lifetime."""
    handle = None
    try:
        fd = os.open(root / '.profile.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        handle = os.fdopen(fd, 'r+b', buffering=0)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise ProfileBusy
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = handle.read(512)
        host = socket.gethostname()
        try:
            directory = os.open(root / 'chromium-profile', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            pass
        else:
            try:
                _recover(directory, host, previous, info.st_mtime_ns)
            finally:
                os.close(directory)
        marker = _MARKER + os.fsencode(host)
        if previous != marker and (not previous or previous.startswith(_MARKER)):
            handle.seek(0)
            handle.write(marker)
            handle.truncate()
        return handle
    except (OSError, OverflowError, ProfileBusy) as exc:
        if handle is not None:
            handle.close()
        raise ProfileBusy from exc


def recover_idle_profile(root: Path) -> None:
    """Best effort at worker startup/shutdown. Launch always checks again."""
    profile = root / 'chromium-profile'
    if profile.is_symlink() or not any(os.path.lexists(profile / name) for name in _LINKS):
        return
    try:
        acquire_profile_lock(root).close()
    except ProfileBusy:
        pass
