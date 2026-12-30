"""Share immutable disk blocks, never writable files, with the run's first npm install."""
import ctypes
import errno
import os
from pathlib import Path
import re
import stat
import uuid

# Darwin fcntl.h and clonefile.h. Node's COPYFILE_FICLONE_FORCE returns ENOSYS on macOS.
NOFOLLOW_ANY = 0x20000000
CLONE_NOOWNERCOPY = 0x0002
LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.fclonefileat.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_int)
LIBC.flistxattr.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_int)
LIBC.flistxattr.restype = ctypes.c_ssize_t


def regular(name, parent=None):
    """Open without following any link, even if the first member is changing paths."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW_ANY, dir_fd=parent)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
            return None
        raise
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(fd)
        return None
    return os.fdopen(fd, 'rb')


def same_bytes(left, right):
    while True:
        block = left.read(1024 * 1024)
        if block != right.read(1024 * 1024):
            return False
        if not block:
            return True


def same_input(name):
    local = regular(name)
    if local is None:
        return False
    with local:
        source = regular('../m1/' + name)
        if source is None:
            return False
        with source:
            return same_bytes(local, source)


def metadata(info):
    return info.st_size, info.st_mode, info.st_uid, info.st_gid, info.st_flags


def plain(file):
    # Avoid transferring extra metadata such as a resource fork or quarantine state.
    names = ctypes.create_string_buffer(1024)
    size = LIBC.flistxattr(file.fileno(), names, len(names), 0)
    if size < 0:
        raise OSError(ctypes.get_errno(), 'flistxattr failed for npm package file')
    return names.raw[:size] in (b'', b'com.apple.provenance\0')


def clone_match(directory, parent, name, info):
    source = regular(os.path.join('../m1', directory, name))
    if source is None:
        return False
    temporary = '.crew-clone-' + uuid.uuid4().hex
    with source:
        if metadata(os.fstat(source.fileno())) != metadata(info):
            return False
        if LIBC.fclonefileat(source.fileno(), parent, os.fsencode(temporary), CLONE_NOOWNERCOPY):
            raise OSError(ctypes.get_errno(), 'APFS clone failed for npm package file', name)
    try:
        # Compare the actual snapshot. A source edit during setup must never reach a new member.
        with regular(temporary, parent) as snapshot, regular(name, parent) as original:
            if (metadata(os.fstat(snapshot.fileno())) != metadata(info)
                    or not plain(snapshot) or not plain(original) or not same_bytes(snapshot, original)):
                return False
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if current.st_ino != info.st_ino or current.st_ctime_ns != info.st_ctime_ns:
            raise RuntimeError(f'New npm installation changed during setup: {name}')
        os.utime(temporary, ns=(info.st_atime_ns, info.st_mtime_ns), dir_fd=parent)
        os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        return True
    finally:
        try:
            os.unlink(temporary, dir_fd=parent)
        except FileNotFoundError:
            pass  # An installed clone has already moved into place.


def share():
    target = Path.cwd()
    marker = target.with_name(target.name + '.unready')
    if (not re.fullmatch(r'm(?:[2-9]|[1-9][0-9]+)', target.name)
            or not re.fullmatch(r'[0-9a-f]{8}', target.parent.name)
            or target.parent.parent.name != 'worktrees' or not marker.is_file() or marker.is_symlink()):
        raise ValueError('Expected a preparing member under worktrees/<run>')
    if not stat.S_ISDIR(os.lstat('node_modules').st_mode):
        raise ValueError('Expected a fresh node_modules directory without links')
    if (os.path.lexists('../m1.unready') or not same_input('package.json')
            or not same_input('package-lock.json')):
        return 0

    count = 0
    for directory, _, files, parent in os.fwalk('node_modules', follow_symlinks=False):
        for name in files:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size >= 128 * 1024:
                count += clone_match(directory, parent, name, info)
    return count


if __name__ == '__main__':
    print(f'APFS npm clones: {share()} files')
