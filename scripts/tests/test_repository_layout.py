import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]


class RepositoryLayoutTests(unittest.TestCase):
    def test_upstream_is_outside_go_vendor_path(self):
        self.assertTrue((ROOT / "upstream/ecological-footprint").is_dir())
        self.assertFalse((ROOT / "vendor").exists())
        modules = (ROOT / ".gitmodules").read_text(encoding="utf-8")
        self.assertIn("path = upstream/ecological-footprint", modules)
        self.assertEqual(json.loads((ROOT / "mygo.json").read_text(encoding="utf-8"))["main"], "./desktop")

    def test_ci_uses_the_verified_go_baseline(self):
        self.assertIn("go 1.27.3", (ROOT / "go.mod").read_text(encoding="utf-8"))
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            with self.subTest(workflow=workflow.name):
                self.assertIn("go-version: '1.27.3'", workflow.read_text(encoding="utf-8"))
                self.assertIn('export PATH="$PATH:$PWD/build/tools/libreoffice/program', workflow.read_text(encoding="utf-8"))
                self.assertIn("$PWD/build/tools/ffmpeg/ffmpeg-9.1-full_build/bin", workflow.read_text(encoding="utf-8"))
                self.assertIn("PYTHONUTF8: '1'", workflow.read_text(encoding="utf-8"))
                self.assertIn("PYTHONIOENCODING: 'utf-8'", workflow.read_text(encoding="utf-8"))
                self.assertIn("assert 'libreoffice' not in sys.executable.lower()", workflow.read_text(encoding="utf-8"))

    def test_workflow_steps_have_consistent_indentation(self):
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            for number, line in enumerate(workflow.read_text(encoding="utf-8").splitlines(), 1):
                if re.match(r"^\s+- (name|uses|id):", line):
                    with self.subTest(workflow=workflow.name, line=number):
                        self.assertEqual(len(line) - len(line.lstrip(" ")), 6)
                if re.match(r"^\s+(shell|run|working-directory):", line):
                    with self.subTest(workflow=workflow.name, line=number):
                        self.assertEqual(len(line) - len(line.lstrip(" ")), 8)

    def test_workflow_block_scalars_keep_content_indented(self):
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            lines = workflow.read_text(encoding="utf-8").splitlines()
            for index, line in enumerate(lines):
                if not re.match(r"^\s+run: \|$", line):
                    continue
                parent_indent = len(line) - len(line.lstrip(" "))
                block_indent = None
                for content_index in range(index + 1, len(lines)):
                    content = lines[content_index]
                    indent = len(content) - len(content.lstrip(" "))
                    if content.strip() and indent <= parent_indent:
                        break
                    if content.strip() and block_indent is None:
                        block_indent = indent
                    with self.subTest(workflow=workflow.name, line=content_index + 1):
                        self.assertTrue(not content.strip() or (block_indent is not None and indent >= block_indent))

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
