import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]


class RepositoryLayoutTests(unittest.TestCase):
    def test_upstream_is_outside_go_vendor_path(self):
        self.assertTrue((ROOT / "upstream/ecological-footprint").is_dir())
        self.assertFalse((ROOT / "vendor").exists())
        modules = (ROOT / ".gitmodules").read_text(encoding="utf-8")
        self.assertIn("path = upstream/ecological-footprint", modules)

    def test_ci_uses_the_verified_go_baseline(self):
        self.assertIn("go 1.27.3", (ROOT / "go.mod").read_text(encoding="utf-8"))
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            with self.subTest(workflow=workflow.name):
                self.assertIn("go-version: '1.27.3'", workflow.read_text(encoding="utf-8"))

    def test_courseware_contains_no_build_tool_binaries(self):
        allowed = {".pptx"}
        for source in (ROOT / "courseware/sources").iterdir():
            self.assertIn(source.suffix.lower(), allowed)
        self.assertEqual(json.loads((ROOT / "courseware/catalog.json").read_text(encoding="utf-8"))["schema"], 1)

    def test_scripts_do_not_use_recursive_deletion(self):
        forbidden = ("shutil." + "rmtree", "rm " + "-rf", "Remove-Item " + "-Recurse", "fs." + "rmSync", "fs." + "rm({")
        for directory in ("scripts", "web", "desktop"):
            for source in (ROOT / directory).rglob("*"):
                if not source.is_file() or "artifacts" in source.parts or "fixture" in source.parts:
                    continue
                if source.suffix.lower() not in (".py", ".js", ".go", ".css", ".html"):
                    continue
                text = source.read_text(encoding="utf-8", errors="ignore")
                for pattern in forbidden:
                    with self.subTest(source=source.relative_to(ROOT), pattern=pattern):
                        self.assertNotIn(pattern, text)


if __name__ == "__main__":
    unittest.main()
