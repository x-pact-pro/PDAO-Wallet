import unittest
import warnings
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from android_web_assets import check_android_assets


class AndroidAssetsTest(unittest.TestCase):
    def test_packaged_web_assets(self):
        cases = [
            ("reviewed files", [("index.html", b"app")], None),
            ("Capacitor placeholders", [("index.html", b"app"), ("cordova.js", b""),
                                        ("cordova_plugins.js", b"")], None),
            ("modified file", [("index.html", b"old")], "Different"),
            ("missing file", [], "Missing"),
            ("stale extra file", [("index.html", b"app"), ("old.js", b"")], "Unexpected"),
            ("duplicate file", [("index.html", b"app"), ("index.html", b"app")], "Duplicate"),
            ("modified placeholder", [("index.html", b"app"), ("cordova.js", b"old")], "empty"),
        ]
        with TemporaryDirectory() as temp:
            path = Path(temp) / "index.html"
            path.write_bytes(b"app")
            for prefix in ("assets/public/", "base/assets/public/"):
                for name, members, error in cases:
                    with self.subTest(prefix=prefix, case=name):
                        buf = BytesIO()
                        with ZipFile(buf, "w") as archive, warnings.catch_warnings():
                            warnings.filterwarnings("ignore", message="Duplicate name:")
                            archive.writestr("META-INF/MANIFEST.MF", b"native metadata")
                            for member, content in members:
                                archive.writestr(prefix + member, content)
                        with ZipFile(buf) as archive:
                            if error is None:
                                check_android_assets(archive, prefix, {"index.html": path})
                            else:
                                with self.assertRaisesRegex(ValueError, error):
                                    check_android_assets(archive, prefix, {"index.html": path})


if __name__ == "__main__":
    unittest.main()
