import hashlib
import io
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import threading
import unittest
from urllib.request import Request

INSTALLER = Path(__file__).with_name("scada-install-app").resolve()


class BundleHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class AppInstallerTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.workspace = Path(temporary.name)
        self.destination = self.workspace / "app"
        self.archive = self.workspace / "bundle.tar.gz"
        handler = partial(BundleHandler, directory=self.workspace)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/{self.archive.name}"

    def bundle(self, *entries):
        with tarfile.open(self.archive, "w:gz") as archive:
            for name, member_type, content in entries:
                member = tarfile.TarInfo(name)
                member.type = member_type
                if member_type == tarfile.REGTYPE:
                    member.size = len(content)
                    member.mode = 0o777 if name.startswith("bin/") else 0o666
                    archive.addfile(member, io.BytesIO(content))
                else:
                    member.linkname = content
                    archive.addfile(member)
        return hashlib.sha256(self.archive.read_bytes()).hexdigest()

    def install(self, digest):
        return subprocess.run(
            [INSTALLER, self.url, digest, self.destination],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_installs_a_verified_bundle_and_allows_retries(self):
        digest = self.bundle(
            ("src/runtime/extension.js", tarfile.REGTYPE, b"export default {};"),
            ("bin/start.js", tarfile.REGTYPE, b"#!/usr/bin/env node"),
        )
        for _ in range(2):
            result = self.install(digest)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            (self.destination / "src/runtime/extension.js").read_bytes(),
            b"export default {};",
        )
        self.assertEqual((self.destination / "bin/start.js").stat().st_mode & 0o777, 0o755)

    def test_leaves_no_payload_when_digest_disagrees(self):
        self.bundle(("src/runtime/extension.js", tarfile.REGTYPE, b"test"))
        result = self.install("0" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("digest", result.stderr)
        self.assertFalse((self.destination / "src").exists())

    def test_rejects_unsafe_archive_members_before_installing_payload(self):
        for entry in (
            ("../outside", tarfile.REGTYPE, b"test"),
            ("/outside", tarfile.REGTYPE, b"test"),
            ("escape", tarfile.SYMTYPE, "../outside"),
            ("escape", tarfile.LNKTYPE, "../outside"),
            ("pipe", tarfile.FIFOTYPE, ""),
            (".scada-install/pending", tarfile.REGTYPE, b"test"),
        ):
            with self.subTest(entry=entry):
                digest = self.bundle(("allowed/file", tarfile.REGTYPE, b"allowed"), entry)
                result = self.install(digest)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.destination / "allowed").exists())
                self.assertFalse((self.workspace / "outside").exists())

    def test_refuses_to_overwrite_a_different_installation(self):
        previous = self.bundle(("file", tarfile.REGTYPE, b"previous"))
        result = self.install(previous)
        self.assertEqual(result.returncode, 0, result.stderr)
        replacement = self.bundle(("file", tarfile.REGTYPE, b"replacement"))
        self.assertNotEqual(self.install(replacement).returncode, 0)
        self.assertEqual((self.destination / "file").read_bytes(), b"previous")

    def test_recovers_an_interrupted_installation_with_the_same_digest(self):
        digest = self.bundle(("app/file", tarfile.REGTYPE, b"new"))
        state = self.destination / ".scada-install"
        state.mkdir(parents=True)
        (state / "pending").write_text(digest)
        (self.destination / "app").mkdir()
        (self.destination / "app/file").write_bytes(b"partial")
        result = self.install(digest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "app/file").read_bytes(), b"new")
        self.assertEqual((state / "installed").read_text(), digest)


class BundleRedirectTest(unittest.TestCase):
    def test_keeps_private_token_on_the_same_https_origin_only(self):
        handler = runpy.run_path(str(INSTALLER))["BundleRedirect"]("Deploy-Token")
        source = Request("https://packages.example.test/archive", headers={"Deploy-Token": "fixture"})
        same_origin = handler.redirect_request(
            source, None, 302, "Found", {}, "https://packages.example.test/archive/content"
        )
        other_origin = handler.redirect_request(
            source, None, 302, "Found", {}, "https://storage.example.test/content"
        )
        self.assertEqual(same_origin.get_header("Deploy-token"), "fixture")
        self.assertIsNone(other_origin.get_header("Deploy-token"))
        with self.assertRaisesRegex(ValueError, "require HTTPS"):
            handler.redirect_request(
                source, None, 302, "Found", {}, "http://packages.example.test/archive/content"
            )


if __name__ == "__main__":
    unittest.main()
