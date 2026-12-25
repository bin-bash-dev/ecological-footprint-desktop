import unittest

from install_courseware_tools import FONTS


class FontSetupTests(unittest.TestCase):
    def test_ci_downloads_the_exact_declared_cjk_font(self):
        specification = FONTS["notoSansCJKSC"]
        self.assertEqual(specification["family"], "Noto Sans CJK SC")
        self.assertEqual(specification["file"], "NotoSansCJKsc-Regular.otf")
        self.assertEqual(specification["sha256"], "2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b")
        self.assertIn("notofonts/noto-cjk", specification["url"])

    def test_fallback_font_remains_separately_pinned(self):
        specification = FONTS["notoSansSC"]
        self.assertEqual(specification["family"], "Noto Sans SC")
        self.assertEqual(specification["sha256"], "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da")
        self.assertNotEqual(specification["file"], FONTS["notoSansCJKSC"]["file"])


if __name__ == "__main__":
    unittest.main()
