import os
from pathlib import Path
import tarfile
import tempfile
import unittest

from archiveApplication import archive


class ApplicationArchiveTest(unittest.TestCase):
    def test_archive_canonicalizes_entry_metadata_and_has_stable_contents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source"
            source.mkdir()
            (source / "executable").write_text("fictional launch command")
            (source / "executable").chmod(0o711)
            (source / "data").write_text("fictional application data")
            (source / "data").chmod(0o600)
            first, second = root / "first.tar.gz", root / "second.tar.gz"
            archive(source, first)
            os.utime(source / "data", (500, 500))
            (source / "data").chmod(0o644)
            archive(source, second)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            with tarfile.open(first) as bundle:
                self.assertEqual(bundle.getnames(), [".", "./data", "./executable"])
                for entry in bundle:
                    self.assertEqual((entry.mtime, entry.uid, entry.gid), (0, 0, 0))
                self.assertEqual(bundle.getmember("./data").mode, 0o644)
                self.assertEqual(bundle.getmember("./executable").mode, 0o755)
            (source / "symlink").symlink_to("data")
            with self.assertRaisesRegex(ValueError, "regular files"):
                archive(source, second)


if __name__ == "__main__":
    unittest.main()
