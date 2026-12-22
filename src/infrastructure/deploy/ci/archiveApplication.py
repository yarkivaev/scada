"""Write a sorted tar.gz with normalized permissions, ownership and time."""

import gzip
from pathlib import Path
import sys
import tarfile


def normalized(entry):
    if not (entry.isfile() or entry.isdir()):
        raise ValueError(f"Application archive only accepts regular files and directories: {entry.name}")
    entry.uid = entry.gid = entry.mtime = 0
    entry.uname = entry.gname = ""
    entry.mode = 0o755 if entry.isdir() or entry.mode & 0o111 else 0o644
    return entry


def archive(source, destination):
    # Check every entry first, including types tarfile may silently ignore.
    for path in Path(source).rglob("*"):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Application archive only accepts regular files and directories: {path}")
    with open(destination, "wb") as output:
        with gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", dereference=True) as bundle:
                bundle.add(source, arcname=".", filter=normalized)


if __name__ == "__main__":
    archive(*sys.argv[1:])
