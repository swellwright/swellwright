"""Offline tests only; the opt-in adds local POSIX descriptors, not systemd."""

import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import observe_fixed_source as source


HEADER = b"A1OBS1\tattempt-a\t3\n"
NOTE = b"0\t4\tnote\t-\n"
EXIT = b"1\t9\tparent-exit\t17\n"
ANCHOR = source.Anchor("attempt-a", 3, 10, 20)
HELD = 11
CURRENT = 12


class ReadingTests(unittest.TestCase):
    def setUp(self):
        self.content = HEADER + NOTE
        self.current_inode = ANCHOR.inode
        self.mode = stat.S_IFREG
        self.reads = []
        self.change = None
        self.addCleanup(patch.stopall)
        patch.object(source.os, "fstat", side_effect=self.fstat).start()
        patch.object(source.os, "pread", side_effect=self.pread, create=True).start()

    def fstat(self, fd):
        if fd not in (HELD, CURRENT):
            raise OSError("test descriptor is unavailable")
        return SimpleNamespace(
            st_dev=ANCHOR.device,
            st_ino=self.current_inode if fd == CURRENT else ANCHOR.inode,
            st_mode=self.mode,
            st_size=len(self.content),
            st_mtime_ns=1,
            st_ctime_ns=1,
            st_nlink=1,
        )

    def pread(self, fd, length, offset):
        self.reads.append((fd, length, offset))
        value = self.content[offset : offset + length]
        if self.change is not None:
            change, self.change = self.change, None
            change()
        return value

    def read(self, prior=None, anchor=ANCHOR, current=CURRENT):
        return source.observe(anchor, HELD, current, prior)

    def assert_unknown(self, result, prior=None, reason=None):
        self.assertEqual(result.status, "unknown")
        self.assertTrue(result.continuity_break)
        self.assertIs(result.snapshot, prior)
        self.assertEqual(result.facts, ())
        if reason is not None:
            self.assertEqual(result.reason, reason)

    def test_cold_reader_needs_an_independent_anchor(self):
        self.assert_unknown(self.read(anchor=None), reason="unanchored")
        self.assertEqual(self.reads, [])

    def test_second_reader_without_current_descriptor_cannot_replay(self):
        prior = self.read().snapshot
        self.assertIsNotNone(prior)
        self.assert_unknown(self.read(prior, current=None), prior, "unanchored")

    def test_second_reader_needs_a_live_descriptor_not_only_numbers(self):
        prior = self.read().snapshot
        self.assertIsNotNone(prior)
        self.assert_unknown(source.observe(ANCHOR, 99, CURRENT, prior), prior, "unavailable")

    def test_second_reader_with_held_current_identity_rereads_without_new_facts(self):
        first = self.read()
        self.assertEqual(first.status, "snapshot")
        self.assertEqual(first.snapshot.cursor, 1)
        self.assertEqual(first.snapshot.cut, len(HEADER + NOTE))
        repeat = self.read(first.snapshot)
        self.assertEqual(repeat.status, "replay")
        self.assertIs(repeat.snapshot, first.snapshot)
        self.assertEqual(repeat.facts, ())

    def test_later_stable_append_reports_only_new_fact_after_old_cut(self):
        first = self.read()
        self.assertEqual(first.facts, (source.Fact(0, 4, "note", None),))
        self.content += EXIT
        later = self.read(first.snapshot)
        self.assertEqual(later.status, "append")
        self.assertEqual(later.from_cut, first.snapshot.cut)
        self.assertEqual(later.snapshot.cut, len(self.content))
        self.assertEqual(later.facts, (source.Fact(1, 9, "parent-exit", 17),))

    def test_append_racing_a_cut_gives_no_new_positive_until_a_stable_read(self):
        prior = self.read().snapshot
        self.change = lambda: setattr(self, "content", self.content + EXIT)
        self.assert_unknown(self.read(prior), prior, "unstable")
        self.assertEqual(self.read(prior).status, "append")

    def test_changed_bytes_at_same_length_during_read_are_not_accepted(self):
        self.change = lambda: setattr(self, "content", HEADER + NOTE.replace(b"\t4\t", b"\t5\t"))
        self.assert_unknown(self.read(), reason="unstable")

    def test_short_descriptor_read_is_not_a_complete_cut(self):
        prior = self.read().snapshot
        self.content += EXIT
        with patch.object(source.os, "pread", return_value=self.content[:-1]):
            self.assert_unknown(self.read(prior), prior, "unstable")

    def test_earlier_bytes_must_match_exactly_before_appending(self):
        prior = self.read().snapshot
        self.content = HEADER + NOTE.replace(b"\t4\t", b"\t5\t") + EXIT
        self.assert_unknown(self.read(prior), prior, "prefix-changed")

    def test_torn_final_record_does_not_advance_the_prior_cut(self):
        prior = self.read().snapshot
        self.content += EXIT[:-1]
        self.assert_unknown(self.read(prior), prior, "malformed")
        self.content += b"\n"
        self.assertEqual(self.read(prior).facts, (source.Fact(1, 9, "parent-exit", 17),))

    def test_truncating_the_prior_prefix_does_not_advance(self):
        prior = self.read().snapshot
        self.content = HEADER
        self.assert_unknown(self.read(prior), prior, "prefix-changed")

    def test_appended_sequence_duplicate_advances_physical_cut_but_not_facts(self):
        prior = self.read().snapshot
        self.content += b"1\t4\tnote\t-\n"
        result = self.read(prior)
        self.assertEqual(result.status, "append")
        self.assertEqual(result.snapshot.cursor, 2)
        self.assertEqual(result.facts, ())

    def test_conflicting_sequence_refuses_the_whole_new_suffix(self):
        prior = self.read().snapshot
        self.content += EXIT + b"2\t4\tparent-exit\t17\n"
        self.assert_unknown(self.read(prior), prior, "conflict")

    def test_cannot_infer_cleanup_or_parent_exit_from_missing_data(self):
        self.content = HEADER
        result = self.read()
        self.assertEqual(result.status, "snapshot")
        self.assertEqual(result.facts, ())
        self.content += b"0\t1\tcleanup-absent\t-\n"
        self.assert_unknown(self.read(result.snapshot), result.snapshot, "malformed")

    def test_position_gap_is_not_a_sequence_gap(self):
        self.content = HEADER + EXIT
        self.assert_unknown(self.read(), reason="malformed")

    def test_wrong_attempt_or_generation_refuses_even_unchanged_inode(self):
        for header in (b"A1OBS1\tattempt-b\t3\n", b"A1OBS1\tattempt-a\t4\n"):
            with self.subTest(header=header):
                self.content = header + NOTE
                self.assert_unknown(self.read(), reason="identity")

    def test_replacement_inode_refused_even_when_bytes_match(self):
        prior = self.read().snapshot
        self.current_inode += 1
        self.assert_unknown(self.read(prior), prior, "identity")

    def test_rejects_nonregular_descriptors_before_any_read(self):
        self.mode = stat.S_IFIFO
        self.assert_unknown(self.read(), reason="identity")
        self.assertEqual(self.reads, [])

    def test_rejects_an_oversized_source_without_reading_it(self):
        self.content = b"x" * (source.MAX_BYTES + 1)
        self.assert_unknown(self.read(), reason="limit")
        self.assertEqual(self.reads, [])

    def test_accepts_record_bound_then_rejects_one_more(self):
        self.content = HEADER + b"".join(
            f"{i}\t{i + 1}\tnote\t-\n".encode("ascii") for i in range(source.MAX_RECORDS)
        )
        first = self.read()
        self.assertEqual(first.snapshot.cursor, source.MAX_RECORDS)
        self.content += f"{source.MAX_RECORDS}\t999\tnote\t-\n".encode("ascii")
        self.assert_unknown(self.read(first.snapshot), first.snapshot, "limit")


class PosixDescriptorTests(unittest.TestCase):
    def setUp(self):
        if os.environ.get("SW_TEST_FIXED_SOURCE_POSIX") != "1":
            self.skipTest("local POSIX descriptors are opt-in")
        self.assertTrue(
            os.name == "posix" and hasattr(os, "pread"),
            "explicit local POSIX descriptor gate unavailable",
        )

    def test_reads_by_position_without_moving_either_descriptor_and_refuses_same_name_replacement(self):
        with TemporaryDirectory() as work:
            path = Path(work) / "fixed-journal"
            path.write_bytes(HEADER + NOTE)
            with path.open("rb") as held, path.open("rb") as current:
                details = os.fstat(held.fileno())
                anchor = source.Anchor("attempt-a", 3, details.st_dev, details.st_ino)
                held.seek(3)
                current.seek(5)
                initial = source.observe(anchor, held.fileno(), current.fileno())
                self.assertEqual(initial.status, "snapshot")
                self.assertEqual((held.tell(), current.tell()), (3, 5))

                with path.open("ab") as writer:
                    writer.write(EXIT)
                with path.open("rb") as second:
                    new = source.observe(anchor, held.fileno(), second.fileno(), initial.snapshot)
                self.assertEqual(new.status, "append")
                self.assertEqual(new.facts, (source.Fact(1, 9, "parent-exit", 17),))

                replacement = path.with_suffix(".stand-in")
                replacement.write_bytes(HEADER + NOTE + EXIT)
                replacement.replace(path)
                with path.open("rb") as other:
                    unknown = source.observe(anchor, held.fileno(), other.fileno(), new.snapshot)
                self.assertEqual((unknown.status, unknown.reason), ("unknown", "identity"))
                self.assertIs(unknown.snapshot, new.snapshot)

    def test_pipe_is_not_a_journal_and_no_byte_is_consumed(self):
        read_end, write_end = os.pipe()
        second = os.dup(read_end)
        try:
            os.write(write_end, b"x")
            details = os.fstat(read_end)
            anchor = source.Anchor("attempt-a", 3, details.st_dev, details.st_ino)
            result = source.observe(anchor, read_end, second)
            self.assertEqual((result.status, result.reason), ("unknown", "identity"))
            self.assertEqual(os.read(read_end, 1), b"x")
        finally:
            os.close(write_end)
            os.close(read_end)
            os.close(second)
