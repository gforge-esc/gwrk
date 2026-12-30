"""Exercise the generator's link contract with malformed documentation."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("build_portal", Path(__file__).parents[2] / "scripts/build-portal.py")
portal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portal)


class GuideLinks(unittest.TestCase):
    def test_cross_document_fragment_survives(self):
        self.assertEqual(
            portal.rewrite_guide_links('<a href="getting-started.html#configuration-layering">Config</a>', "index"),
            '<a href="#guide-getting-started/configuration-layering" data-guide-target="getting-started">Config</a>',
        )

    def test_same_document_fragment_has_document_identity(self):
        self.assertIn('href="#guide-agent-guide/setup"', portal.rewrite_guide_links('<a href="#setup">Setup</a>', "agent-guide"))

    def test_unmapped_document_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Unmapped"):
            portal.rewrite_guide_links('<a href="new-guide.html#setup">Setup</a>', "index")

    def test_missing_fragment_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Missing guide anchor"):
            portal.validate_portal_links('<article data-guide-panel="index"><a href="#guide-index/missing">Lost</a></article>')

    def test_missing_document_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Missing guide document"):
            portal.validate_portal_links('<a href="#guide-unknown">Lost</a>')

    def test_fragment_is_scoped_to_target_document(self):
        with self.assertRaisesRegex(RuntimeError, "Missing guide anchor"):
            portal.validate_portal_links('<article data-guide-panel="index"><i id="setup"></i><a href="#guide-agent-guide/setup">Lost</a></article><article data-guide-panel="agent-guide"></article>')

    def test_missing_portal_anchor_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Missing portal anchor"):
            portal.validate_portal_links('<a href="#missing">Lost</a>')

    def test_unserved_internal_path_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Unserved internal link"):
            portal.validate_portal_links('<a href="/missing">Lost</a>')

    def test_existing_fragment_passes(self):
        portal.validate_portal_links('<article data-guide-panel="index"><a href="#guide-index/setup">Setup</a><i id="setup"></i></article>')


class PortalQueryLinks(unittest.TestCase):
    """FR-008 / US-005 / TR-011: Validate OAuth-safe root query-parameter deep links."""

    def test_root_query_deep_links_pass(self):
        html = (
            '<nav>'
            '<a href="/?view=portfolio">Portfolio</a>'
            '<a href="?view=portfolio">Portfolio Relative</a>'
            '<a href="/?project=gwrk&amp;view=overview">Overview</a>'
            '<a href="/?project=gwrk&amp;view=initiatives&amp;stage=open">Open Initiatives</a>'
            '<a href="?project=gwrk&amp;view=plan">Build Plan</a>'
            '<a href="/?project=gwrk&amp;view=decisions&amp;status=Proposed">Proposed ADRs</a>'
            '<a href="?project=gwrk&amp;view=signals">Signals</a>'
            '<a href="/?project=gwrk&amp;initiative=058-portfolio-portal-ui-and-slack-deep-links&amp;phase=phase-03&amp;run=14552">Initiative Detail</a>'
            '</nav>'
        )
        portal.validate_portal_links(html)

    def test_portfolio_anchor_oauth_and_external_links_pass(self):
        html = (
            '<a href="#portfolio">Portfolio</a>'
            '<a href="/oauth2/start">Sign in</a>'
            '<a href="https://github.com/gforge-esc/gwrk">GitHub</a>'
        )
        portal.validate_portal_links(html)

    def test_unknown_query_key_on_root_link_fails(self):
        for bad_href in (
            '/?view=portfolio&amp;token=secret',
            '?evil=1',
            '/?project=gwrk&amp;apiKey=raw-secret',
        ):
            with self.subTest(href=bad_href):
                with self.assertRaises(RuntimeError):
                    portal.validate_portal_links(f'<a href="{bad_href}">Bad Query</a>')

    def test_root_query_link_with_fragment_fails(self):
        for bad_href in (
            '/?view=portfolio#section',
            '?project=gwrk&amp;view=overview#home',
        ):
            with self.subTest(href=bad_href):
                with self.assertRaises(RuntimeError):
                    portal.validate_portal_links(f'<a href="{bad_href}">Bad Fragment</a>')

    def test_unserved_path_with_query_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Unserved internal link"):
            portal.validate_portal_links('<a href="/missing?view=portfolio">Bad Path</a>')

    def test_relative_html_href_with_query_fails(self):
        for bad_href in (
            'guide.html?view=portfolio',
            '/docs/index.html',
        ):
            with self.subTest(href=bad_href):
                with self.assertRaisesRegex(RuntimeError, "Unmapped guide reference"):
                    portal.validate_portal_links(f'<a href="{bad_href}">Bad HTML</a>')

    def test_unsafe_schemes_bare_root_and_oauth_query_fail(self):
        for bad_href in (
            'javascript:alert(1)',
            '//evil.example/?view=portfolio',
            '/?',
            '/oauth2/start?rd=https://evil.example',
        ):
            with self.subTest(href=bad_href):
                with self.assertRaises(RuntimeError):
                    portal.validate_portal_links(f'<a href="{bad_href}">Bad Link</a>')


if __name__ == '__main__':
    unittest.main()
