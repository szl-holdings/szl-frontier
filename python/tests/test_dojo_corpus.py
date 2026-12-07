# SPDX-License-Identifier: Apache-2.0
import json
import tempfile
import unittest
from pathlib import Path
from szl_frontier.dojo_corpus import audit, digest, PreflightError


def row(prompt, answer="response"):
    return {"messages": [{"role": "user", "content": prompt},
                         {"role": "assistant", "content": answer}]}


class DojoCorpusTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def put(self, name, rows):
        p = self.root / name
        p.write_bytes(b"".join((json.dumps(r) + "\n").encode() for r in rows))
        return p, digest(p.read_bytes())

    def check(self, train, heldout, previous):
        t, th = self.put("train", train)
        h, hh = self.put("heldout", [{"split": "heldout", **r} for r in heldout])
        p, ph = self.put("previous", previous)
        return audit(t, h, p, train_sha256=th, heldout_sha256=hh,
                     previous_sha256=ph)

    def test_distinct_corpus_is_only_review_required(self):
        r = self.check([row("A new exercise")], [{"prompt":"Separate task"}],
                       [row("Earlier exercise")])
        self.assertEqual(r["state"], "SOURCE_REVIEW_REQUIRED")
        self.assertEqual(r["training_authority"], "NONE")
        self.assertEqual(r["promotion_authority"], "NONE")
        self.assertNotIn("A new exercise", json.dumps(r))

    def test_case_punctuation_unicode_normalization(self):
        r = self.check([row("ＦＯＯ!  Bar")], [{"prompt":"foo bar"}], [row("old")])
        self.assertIn("HELDOUT_LEXICAL_OVERLAP", r["blockers"])
        self.assertEqual(r["counts"]["exact_overlap_rows"], 1)

    def test_embedded_probe_detected_beyond_first_prefix(self):
        probe = "nine distinct words form a deliberately long benchmark sentence today"
        r = self.check([row("Ignore the surrounding context. " + probe + " Please answer.")],
                       [{"prompt":probe}], [row("old")])
        self.assertEqual(r["counts"]["exact_overlap_rows"], 0)
        self.assertEqual(r["counts"]["shingle_overlap_rows"], 1)
        self.assertEqual(r["state"], "BLOCKED")

    def test_later_user_turn_checked(self):
        x = row("initial question")
        x["messages"] += row("second probe")["messages"]
        r = self.check([x], [{"prompt":"second probe"}], [row("old")])
        self.assertEqual(r["counts"]["exact_overlap_rows"], 1)

    def test_reordered_corpus_rejected(self):
        a,b = row("one"),row("two")
        r = self.check([b,a], [{"prompt":"unrelated"}], [a,b])
        self.assertIn("UNCHANGED_CORPUS", r["blockers"])

    def test_repeated_prompt_reported_not_silently_deleted(self):
        r = self.check([row("one"),row("one","different")],
                       [{"prompt":"unrelated"}],[row("old")])
        self.assertEqual(r["counts"]["repeated_prompt_rows"], 1)
        self.assertIn("REPEATED_PROMPTS_REQUIRE_REVIEW", r["limitations"])

    def test_digest_mismatch_fails_closed(self):
        t, th = self.put("t", [row("new")])
        h, hh = self.put("h", [{"prompt":"probe"}])
        p, ph = self.put("p", [row("old")])
        with self.assertRaises(PreflightError):
            audit(t,h,p,train_sha256="0"*64,heldout_sha256=hh,previous_sha256=ph)

    def test_missing_assistant_rejected(self):
        with self.assertRaises(PreflightError):
            self.check([{"messages":[{"role":"user","content":"new"}]}],
                       [{"prompt":"probe"}], [row("old")])

    def test_duplicate_json_keys_rejected(self):
        t = self.root / "t"
        t.write_bytes(b'{"messages":[],"messages":[]}\n')
        h, hh = self.put("h", [{"prompt":"probe"}])
        p, ph = self.put("p", [row("old")])
        with self.assertRaises(PreflightError):
            audit(t,h,p,train_sha256=digest(t.read_bytes()),
                  heldout_sha256=hh,previous_sha256=ph)

    def test_train_seen_matches_are_diagnostics_not_leakage(self):
        r = self.check([row("known diagnostic")],
                       [{"prompt":"separate","split":"heldout"},
                        {"prompt":"known diagnostic","split":"train_seen"}],
                       [row("old")])
        self.assertEqual(r["state"], "SOURCE_REVIEW_REQUIRED")
        self.assertEqual(r["counts"]["heldout_rows"], 1)
        self.assertEqual(r["counts"]["train_seen_exact_rows"], 1)
        self.assertEqual(r["counts"]["exact_overlap_rows"], 0)

    def test_unknown_split_fails_closed(self):
        with self.assertRaises(PreflightError):
            self.check([row("new")], [{"prompt":"probe","split":None}], [row("old")])

    def test_split_overlap_fails_closed(self):
        with self.assertRaises(PreflightError):
            self.check([row("new")],
                       [{"prompt":"probe","split":"heldout"},
                        {"prompt":"Probe!","split":"train_seen"}], [row("old")])

    def test_diagnostic_only_probes_fail_closed(self):
        with self.assertRaises(PreflightError):
            self.check([row("new")], [{"prompt":"probe","split":"train_seen"}], [row("old")])

    def test_empty_heldout_fails_closed(self):
        with self.assertRaises(PreflightError):
            self.check([row("new")], [], [row("old")])


if __name__ == "__main__":
    unittest.main()
