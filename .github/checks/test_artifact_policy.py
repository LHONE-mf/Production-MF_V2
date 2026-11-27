import unittest
from artifact_policy import candidates

REPO = "LHONE-mf/Production-MF_V2"
def record(i, kind="review", branch="feature", status="completed", conclusion="success", expired=False, repo=REPO):
    return ({"id": i, "name": "production-mf-debug-" + kind, "created_at": f"2026-11-27T00:{i:02d}:00Z",
             "size_in_bytes": 100, "expired": expired},
            {"head_branch": branch, "head_sha": "sha", "status": status, "conclusion": conclusion,
             "head_repository": {"full_name": repo}})
def choose(records, protected=()):
    artifacts = [a for a, _ in records]
    runs = {a["id"]: r for a, r in records}
    return {a["id"] for a in candidates(artifacts, lambda a: runs[a["id"]], REPO, protected)}

class RetentionTests(unittest.TestCase):
    def test_latest_review_per_branch(self):
        self.assertEqual(choose([record(1), record(2), record(3, branch="other"), record(4, branch="other")]), {1, 3})
    def test_ci_and_review_independent(self):
        self.assertEqual(choose([record(1, "ci"), record(2), record(3, "ci"), record(4)]), {1, 2})
    def test_preserve_acceptance_and_unknown(self):
        self.assertEqual(choose([record(1, "acceptance"), record(2, "acceptance"), record(3, "backup"), record(4, "backup")]), set())
    def test_preserve_explicit_pin(self):
        self.assertEqual(choose([record(1), record(2), record(3)], {1}), {2})
    def test_failed_replacement_does_not_delete_success(self):
        self.assertEqual(choose([record(1), record(2), record(3, conclusion="failure")]), {1})
    def test_keep_newest_if_no_success(self):
        self.assertEqual(choose([record(1, conclusion="failure"), record(2, conclusion="failure")]), {1})
    def test_untrusted_incomplete_or_expired_not_deleted(self):
        self.assertEqual(choose([record(1, repo="fork/repo"), record(2, status="in_progress"), record(3, expired=True), record(4)]), set())
    def test_no_provenance(self):
        a, _ = record(1)
        self.assertEqual(candidates([a], lambda _: None, REPO), [])
    def test_legacy_apk_never_selected(self):
        a, r = record(1)
        a["name"] = "production-mf-c1-4-debug"
        self.assertEqual(choose([(a, r), record(2)]), set())

if __name__ == "__main__":
    unittest.main(verbosity=2)
