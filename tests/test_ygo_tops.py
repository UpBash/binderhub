import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "build_ygo_tops.py"
spec = importlib.util.spec_from_file_location("build_ygo_tops", SCRIPT)
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class YgoTopStatsTests(unittest.TestCase):
    """Regression coverage for YDK ingestion and format-level ratios."""
    def test_parse_ydk_sections(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.ydk"
            path.write_text("#main\n10\n10\n#extra\n20\n!side\n30\n", encoding="utf-8")
            self.assertEqual(builder.parse_ydk(path), {
                "main": ["10", "10"], "extra": ["20"], "side": ["30"]
            })

    def test_passcodes_map_without_guessing_and_preserve_counts(self):
        sections = {"main": ["10", "10", "99"], "extra": ["20"], "side": []}
        cards, unknown = builder.deck_cards(
            sections,
            {"10": {"name": "Aleister"}, "20": {"name": "Mechaba"}},
            {"Aleister", "Mechaba"}
        )
        self.assertEqual(cards["main"], {"Aleister": 2})
        self.assertEqual(cards["extra"], {"Mechaba": 1})
        self.assertEqual(unknown, {"99": 1})

    def test_stats_percentages_average_and_ratio_distribution(self):
        rows = [
            {"main": {"Aleister": 3, "Ash Blossom": 3}},
            {"main": {"Aleister": 2}},
            {"main": {"Aleister": 3, "Ash Blossom": 1}},
            {"main": {}}
        ]
        stats = {x["name"]: x for x in builder.make_stats(rows, "main")}
        self.assertEqual(stats["Aleister"]["inclusion_pct"], 75.0)
        self.assertEqual(stats["Aleister"]["average_copies"], 2.0)
        self.assertEqual(stats["Aleister"]["ratios"], {"2": 1, "3": 2})
        self.assertEqual(stats["Ash Blossom"]["inclusion_pct"], 50.0)
        self.assertEqual(stats["Ash Blossom"]["average_copies"], 1.0)

    def test_format_windows_are_separate(self):
        decks = [
            {"id":"oct","name": "Invoked", "format_id": "2026-10", "format_label": "Oct 2026",
             "date": "2026-10-10", "all_cards": {"Aleister": 3},
             "main": {"Aleister": 3}, "extra": {}, "side": {}},
            {"id":"dec","name": "Invoked", "format_id": "2026-12", "format_label": "Dec 2026",
             "date": "2026-12-10", "all_cards": {"Aleister": 2},
             "main": {"Aleister": 2}, "extra": {}, "side": {}}
        ]
        _, output = builder.build_outputs(decks, {})
        invoked = output["archetypes"]["Invoked"]
        self.assertEqual(invoked["formats"]["2026-10"]["cards"][0]["average_copies"], 3.0)
        self.assertEqual(invoked["formats"]["2026-12"]["cards"][0]["average_copies"], 2.0)


if __name__ == "__main__":
    unittest.main()
