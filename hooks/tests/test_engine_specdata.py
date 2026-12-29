"""The indexed reader must return exactly what a full parse of spec.json returns."""

import json
import os
import shutil
import sys
import tempfile
import unittest

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HOOKS_DIR)

from dashclaw_engine import specdata  # noqa: E402


class SpecData(unittest.TestCase):
    def setUp(self):
        self._saved = (specdata._SPEC_PATH, specdata._INDEX_PATH)
        self._reset()
        with open(specdata._SPEC_PATH, "r", encoding="utf-8") as fh:
            self.full = json.load(fh)

    def tearDown(self):
        specdata._SPEC_PATH, specdata._INDEX_PATH = self._saved
        self._reset()

    def _reset(self):
        specdata._index = None
        specdata._full = None
        specdata._cache.clear()

    def test_index_matches_full_file(self):
        self.assertIsNot(specdata._load_index(), False)
        self.assertEqual(sorted(specdata.tool_names()), sorted(self.full["tools"]))
        self.assertEqual(specdata.aliases(), self.full["aliases"])
        for name in self.full["tools"]:
            self.assertEqual(specdata.tool(name), self.full["tools"][name])
        for name in self.full["tables"]:
            self.assertEqual(specdata.table(name), self.full["tables"][name])
        self.assertIsNone(specdata._full, "the whole file was parsed although the index is good")
        self.assertIsNone(specdata.tool("no-such-program"))

    def test_falls_back_when_the_file_changed(self):
        folder = tempfile.mkdtemp(prefix="dashclaw_spec_")
        try:
            for path in self._saved:
                shutil.copy(path, folder)
            specdata._SPEC_PATH = os.path.join(folder, "spec.json")
            specdata._INDEX_PATH = os.path.join(folder, "spec_index.json")
            with open(specdata._SPEC_PATH, "rb") as fh:
                raw = fh.read()
            for changed in (raw.replace(b"\n", b"\r\n"), b" " + raw[:-1]):
                with open(specdata._SPEC_PATH, "wb") as fh:
                    fh.write(changed)
                self._reset()
                self.assertEqual(specdata.tool("aws"), self.full["tools"]["aws"])
                self.assertEqual(specdata.table("paths"), self.full["tables"]["paths"])
        finally:
            shutil.rmtree(folder)


if __name__ == "__main__":
    unittest.main()
