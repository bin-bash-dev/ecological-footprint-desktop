import unittest

from check_upstream_release import read_version, revision_for, semver_key


def version_source(version):
    return f"const VERSION = '{version}';"


class ReleaseLogicTests(unittest.TestCase):
    def test_matching_version_is_accepted(self):
        self.assertEqual(read_version(version_source("1.2.3"), '{"version":"1.2.3"}'), "1.2.3")

    def test_mismatched_version_fails(self):
        with self.assertRaisesRegex(RuntimeError, "mismatch"):
            read_version(version_source("1.2.3"), '{"version":"1.2.4"}')

    def test_invalid_semver_fails(self):
        for version in ("1.2", "01.2.3", "1.2.3-beta"):
            with self.subTest(version=version), self.assertRaises(RuntimeError):
                read_version(version_source(version), '{"version":"' + version + '"}')

    def test_upstream_upgrade_resets_revision(self):
        self.assertEqual(revision_for("1.1.0", "1.0.0", 7), 1)

    def test_same_upstream_keeps_desktop_revision(self):
        self.assertEqual(revision_for("1.0.0", "1.0.0", 7), 7)

    def test_downgrade_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, "downgrade"):
            revision_for("0.9.9", "1.0.0", 1)

    def test_semver_compares_numeric_components(self):
        self.assertGreater(semver_key("1.10.0"), semver_key("1.9.9"))

    def test_non_positive_revision_fails(self):
        with self.assertRaises(RuntimeError):
            revision_for("1.0.0", "1.0.0", 0)


if __name__ == "__main__":
    unittest.main()
