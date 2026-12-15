"""Check that the kept results still rebuild every table and number the report reads, byte for byte.

Run it from the repository's root:

    python3 -m unittest discover -s course/report -p "test_*.py"

It runs fresh.py, tables.py, followup.py and final.py on the files kept in course/results, writing into a temporary folder,
and compares each file they write with the committed one in course/report/tables. It never writes into that folder, uses only
Python's standard library and calls no model.

numbers.tex and followup-numbers.tex are compared without the macros whose inputs course/results does not keep. Every other
line of those two files must match the committed one, in the same order. The macros left out, by how their names start:

    Spend, TotalSpend, FuSpendAll  What the first study and its pilot cost. tables.py's spend() adds it up over the whole folder
                                   of runs, which now also holds later runs, so it would come out too high there. The kept
                                   results hold neither the first test's prepared homes nor its grading logs.
    Pilot                          The practice pilot's analysis, and the reading measured on the practice workspaces.
    Ingest, BreakEven              The first test's 40 prepared homes.
    Record                         The first test's workspaces, which only the generator writes, from their seeds.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

import examples
import fresh
from tables import cents, p_text, pct, pct_ci, points

HERE = os.path.dirname(os.path.abspath(__file__))
COMMITTED = os.path.join(HERE, "tables")
UNKEPT = {
    "numbers.tex": ("Spend", "TotalSpend", "Pilot", "Ingest", "BreakEven", "Record"),
    "followup-numbers.tex": ("FuSpendAll",),
}


def kept(*parts):
    return os.path.join(HERE, "..", "results", *parts)


def run(script, *args):
    done = subprocess.run([sys.executable, os.path.join(HERE, script), *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise AssertionError(f"{script} failed:\n{done.stderr}")


def lines_of(path, unkept=()):
    with open(path, "rb") as f:
        lines = f.read().splitlines(keepends=True)
    starts = tuple(f"\\newcommand{{\\{name}".encode() for name in unkept)
    return [line for line in lines if not (starts and line.startswith(starts))]


def first_difference(written, committed):
    for mine, theirs in zip(written, committed):
        if mine != theirs:
            return f"wrote\n  {mine.decode().rstrip()}\nwhere the committed file has\n  {theirs.decode().rstrip()}"
    if len(written) != len(committed):
        return f"wrote {len(written)} lines where the committed file has {len(committed)}"
    return None


class KeptResultsRebuildTheTables(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.out = os.path.join(cls.folder.name, "tables")
        no_runs = os.path.join(cls.folder.name, "runs")
        os.mkdir(cls.out)
        os.mkdir(no_runs)
        index = lambda name: kept("decision-index", name)
        first = lambda name: kept("timeline-comparison", name)
        run("fresh.py", "--result", kept("fresh-comparison"), "--out", cls.out)
        run("examples.py", "write", "--result", kept("fresh-comparison"), "--out", cls.out)
        run("final.py", "--result", kept("app-final-test"), "--out", cls.out)
        run(
            "followup.py",
            *("--freeze", index("freeze.json"), "--analysis", index("analysis-test.json"), "--report", index("report.json")),
            *("--index", index("picks.summary.json"), "--ablation", index("ablation.json"), "--posthoc", index("posthoc.json")),
            *("--spend", index("spend.json"), "--spend-root", no_runs, "--out", cls.out),
        )
        run(
            "tables.py",
            *("--freeze", kept("timeline-comparison-freeze.json"), "--analysis", first("analysis-test.json")),
            *("--reading", first("reading-test.json"), "--causes", first("causes-test.json"), "--out", cls.out),
        )

    @classmethod
    def tearDownClass(cls):
        cls.folder.cleanup()

    def test_the_scripts_write_the_files_the_report_reads(self):
        with open(os.path.join(HERE, "report.tex")) as f:
            read = sorted(f"{name}.tex" for name in re.findall(r"\\input\{tables/([^}]+)\}", f.read()))
        self.assertEqual(sorted(os.listdir(self.out)), read)
        self.assertEqual(sorted(os.listdir(COMMITTED)), read)

    def test_each_file_matches_the_committed_one(self):
        for name in sorted(os.listdir(self.out)):
            with self.subTest(name):
                unkept = UNKEPT.get(name, ())
                written = lines_of(os.path.join(self.out, name), unkept)
                committed = lines_of(os.path.join(COMMITTED, name), unkept)
                difference = first_difference(written, committed)
                if difference:
                    self.fail(f"{name} {difference}")


class Helpers(unittest.TestCase):
    def test_pct(self):
        self.assertEqual(pct(0.9097), "91.0")
        self.assertEqual(pct(0.5, 0), "50")
        self.assertEqual(pct(None), "n/a")

    def test_interval_text(self):
        self.assertEqual(pct_ci({"n": 720, "accuracy": 0.9097, "interval": {"low": 0.886, "high": 0.929}}), "91.0 [89, 93]")
        self.assertEqual(pct_ci({"n": 0}), "n/r")
        self.assertEqual(pct_ci(None), "n/r")

    def test_points(self):
        self.assertEqual(points(0.186), "+18.6")
        self.assertEqual(points(-0.02), "$-$2.0")
        self.assertEqual(points(None), "n/a")

    def test_p_text(self):
        self.assertEqual(p_text(0.0004), "$<$0.001")
        self.assertEqual(p_text(0.001), "0.001")
        self.assertEqual(p_text(0.0456), "0.046")
        self.assertEqual(p_text(None), "n/a")

    def test_tex_prints_every_character_of_a_source_as_it_is(self):
        self.assertEqual(
            examples.tex('50% of $5 & #1_a {b} ~^ \\ "x"'),
            "50\\% of \\$5 \\& \\#1\\_a \\{b\\} \\textasciitilde{}\\textasciicircum{} \\textbackslash{} \\textquotedbl{}x\\textquotedbl{}",
        )

    def test_cents(self):
        self.assertEqual(cents(0.0113), "1.13")
        self.assertEqual(cents(None), "n/a")

    def test_predicted(self):
        self.assertEqual(fresh.predicted("holds (first test: +20.3 points)"), "Yes")
        self.assertEqual(fresh.predicted("unsure: the first test missed a point rule by two answers of 84"), "Unsure")
        self.assertEqual(fresh.predicted("does not hold (first test: -2.1 points)"), "No")

    def test_the_freeze_predictions_as_the_report_reads_them(self):
        with open(kept("fresh-comparison", "freeze.json")) as f:
            freeze = json.load(f)
        said = freeze["predictions"]
        self.assertEqual([fresh.predicted(said[name]) for name in freeze["deciding"]], ["Yes", "Yes", "Yes", "No", "No", "Yes"])
        self.assertEqual([fresh.predicted(said[name]) for name in fresh.HARM_PREDICTIONS], ["Unsure", "Yes", "Yes", "Yes"])
        self.assertEqual([fresh.predicted(said[name]) for name in ("verdict 1", "verdict 2")], ["Yes", "No"])


if __name__ == "__main__":
    unittest.main()
