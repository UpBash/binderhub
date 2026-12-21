#!/usr/bin/env python3
"""Build a source-attributed Yu-Gi-Oh! TCG tournament deck statistics index.

Inputs are curated YDK exports plus one JSON sidecar per deck. No website
scraping or AI-generated deck contents are used. See the intake README.
"""
from __future__ import annotations
import argparse, json, re, sys, urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DECK_DIR = ROOT / "data/yugioh/tournament-decks"
CATALOGUE = ROOT / "data/yugioh/cat.json"
CARD_CACHE = ROOT / "data/yugioh/source/cards-tcg.json"
OUT_DECKS = ROOT / "data/yugioh/tournament-decks.json"
OUT_SEARCH = ROOT / "data/yugioh/archetypes.json"
API = "https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes&format=tcg"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_card_database(offline=False):
    if offline:
        if not CARD_CACHE.exists():
            raise SystemExit(f"Offline card cache missing: {CARD_CACHE}")
        payload = read_json(CARD_CACHE)
    else:
        req = urllib.request.Request(API, headers={"User-Agent": "Cardstoa-TCG-Deck-Indexer/1.0"})
        with urllib.request.urlopen(req, timeout=60) as response:
            payload = json.load(response)
        CARD_CACHE.parent.mkdir(parents=True, exist_ok=True)
        CARD_CACHE.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    rows = payload.get("data")
    if not isinstance(rows, list):
        raise SystemExit("YGOPRODeck card API returned no data array")
    return {str(c["id"]): c for c in rows if c.get("id") and c.get("name")}


def parse_ydk(path):
    sections = {"main": [], "extra": [], "side": []}
    section = "main"
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if line == "#main":
            section = "main"
        elif line == "#extra":
            section = "extra"
        elif line == "!side":
            section = "side"
        elif line and not line.startswith("#") and line.isdigit():
            sections[section].append(line)
    return sections


def placement_weight(value):
    s = str(value or "").lower()
    m = re.search(r"(\d+)", s)
    if not m:
        return 1.0
    rank = int(m.group(1))
    if rank <= 1 or "winner" in s:
        return 4.0
    if rank <= 4:
        return 3.0
    if rank <= 8:
        return 2.0
    if rank <= 16:
        return 1.5
    return 1.0


def deck_cards(sections, card_db, canonical_names):
    """Return canonical card-name counts per section; never guess unknown IDs."""
    result = {}
    unknown = Counter()
    for zone, ids in sections.items():
        counts = Counter()
        for card_id in ids:
            card = card_db.get(card_id)
            if not card or card["name"] not in canonical_names:
                unknown[card_id] += 1
            else:
                counts[card["name"]] += 1
        result[zone] = dict(sorted(counts.items()))
    return result, unknown


def build_index(catalogue, card_db, deck_dir):
    canonical_names = set(catalogue.get("names", []))
    decks, unmapped, seen_sources = [], Counter(), set()
    for ydk in sorted(deck_dir.glob("*.ydk")):
        meta_path = ydk.with_suffix(".json")
        if not meta_path.exists():
            print(f"SKIP {ydk.name}: missing {meta_path.name} metadata", file=sys.stderr)
            continue
        meta = read_json(meta_path)
        if str(meta.get("format", "TCG")).upper() != "TCG":
            print(f"SKIP {ydk.name}: only TCG is supported", file=sys.stderr)
            continue
        source_url = str(meta.get("url") or "").strip()
        if not source_url.startswith(("https://", "http://")):
            print(f"SKIP {ydk.name}: a valid source URL is required", file=sys.stderr)
            continue
        if source_url in seen_sources:
            print(f"SKIP duplicate source: {source_url}", file=sys.stderr)
            continue
        seen_sources.add(source_url)
        sections = parse_ydk(ydk)
        if not any(sections.values()):
            print(f"SKIP {ydk.name}: no card IDs", file=sys.stderr)
            continue
        by_zone, unknown = deck_cards(sections, card_db, canonical_names)
        unmapped.update(unknown)
        all_counts = Counter()
        for zone_counts in by_zone.values():
            all_counts.update(zone_counts)
        if not all_counts:
            print(f"SKIP {ydk.name}: no cards matched catalogue", file=sys.stderr)
            continue
        date = str(meta.get("date") or "")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            print(f"SKIP {ydk.name}: date must be YYYY-MM-DD", file=sys.stderr)
            continue
        name = str(meta.get("archetype") or meta.get("deck") or ydk.stem).strip()
        format_id = str(meta.get("format_id") or date[:7]).strip()
        format_label = str(meta.get("format_label") or format_id).strip()
        decks.append({
            "id": ydk.stem, "name": name, "aliases": [str(x).strip() for x in (meta.get("aliases") or []) if str(x).strip()], "tournament": str(meta.get("tournament") or ""),
            "date": date, "placement": str(meta.get("placement") or ""),
            "players": meta.get("players"), "player": str(meta.get("player") or ""),
            "format": "TCG", "format_id": format_id, "format_label": format_label,
            "tier": str(meta.get("tier") or ""), "url": source_url,
            "main_count": sum(by_zone["main"].values()),
            "extra_count": sum(by_zone["extra"].values()),
            "side_count": sum(by_zone["side"].values()),
            "main": by_zone["main"], "extra": by_zone["extra"], "side": by_zone["side"],
            "all_cards": dict(sorted(all_counts.items())),
            "weighted_score": placement_weight(meta.get("placement"))
        })
    decks.sort(key=lambda d: (d["date"], d["weighted_score"]), reverse=True)
    return decks, dict(unmapped.most_common(100))


def make_stats(rows, zone="all_cards"):
    """Percentages use decklists as denominator; copies average includes zeroes."""
    total = len(rows)
    names = sorted({name for row in rows for name in row[zone]})
    cards = []
    for name in names:
        counts = [row[zone].get(name, 0) for row in rows]
        present = sum(n > 0 for n in counts)
        ratios = Counter(counts)
        cards.append({
            "name": name,
            "deck_count": present,
            "inclusion_pct": round(100 * present / total, 1) if total else 0,
            "copies_total": sum(counts),
            "average_copies": round(sum(counts) / total, 2) if total else 0,
            "ratios": {str(k): ratios[k] for k in sorted(ratios) if k > 0},
            "most_common_ratio": (Counter(n for n in counts if n > 0).most_common(1)[0][0] if present else 0),
        })
    return sorted(cards, key=lambda x: (-x["inclusion_pct"], -x["average_copies"], x["name"]))


def build_outputs(decks, unmapped):
    grouped = defaultdict(list)
    for row in decks:
        grouped[row["name"]].append(row)
    archetypes = {}
    for name, rows in sorted(grouped.items()):
        formats = defaultdict(list)
        for row in rows:
            formats[row["format_id"]].append(row)
        format_data = {}
        for fmt, fmt_rows in sorted(formats.items()):
            format_data[fmt] = {
                "label": fmt_rows[0]["format_label"],
                "deck_count": len(fmt_rows),
                "date_from": min(r["date"] for r in fmt_rows),
                "date_to": max(r["date"] for r in fmt_rows),
                "cards": make_stats(fmt_rows),
                "main_deck_cards": make_stats(fmt_rows, "main"),
                "extra_deck_cards": make_stats(fmt_rows, "extra"),
                "side_deck_cards": make_stats(fmt_rows, "side")
            }
        archetypes[name] = {
            "aliases": sorted({name.lower(), name.lower().replace("-", " ")} | {alias.lower() for row in rows for alias in row.get("aliases", [])}),
            "format": "TCG", "deck_count": len(rows),
            "latest_result": max(r["date"] for r in rows),
            "cards": make_stats(rows),
            "formats": format_data,
            "deck_ids": [r["id"] for r in rows if "id" in r]
        }
    generated = datetime.now(timezone.utc).isoformat()
    return ({
        "schema_version": 2, "format": "Yu-Gi-Oh! TCG", "generated_at": generated,
        "source_policy": "Verified, source-attributed tournament decklists; curated imports only.",
        "deck_count": len(decks), "decks": decks, "unmapped_passcodes": unmapped
    }, {
        "schema_version": 2, "format": "Yu-Gi-Oh! TCG", "generated_at": generated,
        "source": "Cardstoa curated tournament top-cut decklist index", "archetypes": archetypes
    })


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline-cache", action="store_true")
    args = parser.parse_args()
    if not CATALOGUE.exists():
        raise SystemExit(f"Missing catalogue: {CATALOGUE}")
    card_db = load_card_database(args.offline_cache)
    decks, unmapped = build_index(read_json(CATALOGUE), card_db, DECK_DIR)
    raw, search = build_outputs(decks, unmapped)
    OUT_DECKS.write_text(json.dumps(raw, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    OUT_SEARCH.write_text(json.dumps(search, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    count = sum(len(a["cards"]) for a in search["archetypes"].values())
    print(f"Indexed {len(decks)} TCG tournament decks; {count} archetype-card stats.")
    print(f"Unmapped passcodes: {sum(unmapped.values())}. Outputs: {OUT_DECKS}, {OUT_SEARCH}")


if __name__ == "__main__":
    main()
