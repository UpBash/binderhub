#!/usr/bin/env python3
"""Build Cardstoa's Yu-Gi-Oh! TCG tournament search index from curated .ydk top-cut lists.

Input:
  data/yugioh/tournament-decks/*.ydk
  matching *.json sidecars (same basename)

Sidecar example:
{
  "tournament": "YCS Example",
  "date": "2026-12-01",
  "placement": "Top 8",
  "players": 1200,
  "player": "Player name",
  "archetype": "Deck name",
  "url": "https://source.example/deck/123",
  "format": "TCG",
  "tier": "Premier"
}

The script fetches the YGOPRODeck TCG card database once per build (or uses
--offline-cache), resolves YDK passcodes to canonical card names, then matches
those names to Cardstoa's existing catalogue. It never guesses missing cards.
"""
from __future__ import annotations
import argparse, json, re, sys, urllib.request
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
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
        if line == "#main": section = "main"; continue
        if line == "#extra": section = "extra"; continue
        if line == "!side": section = "side"; continue
        if line.startswith("#") or not line: continue
        if line.isdigit(): sections[section].append(line)
    return sections

def placement_weight(value):
    s = str(value or "").lower()
    m = re.search(r"(\d+)", s)
    if not m: return 1.0
    rank = int(m.group(1))
    if rank <= 1 or "winner" in s: return 4.0
    if rank <= 4: return 3.0
    if rank <= 8: return 2.0
    if rank <= 16: return 1.5
    return 1.0

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline-cache", action="store_true", help="Use cached YGOPRODeck card data")
    args = ap.parse_args()
    if not CATALOGUE.exists(): raise SystemExit(f"Missing catalogue: {CATALOGUE}")
    catalogue = read_json(CATALOGUE)
    canonical_names = set(catalogue.get("names", []))
    card_db = load_card_database(args.offline_cache)
    decks = []
    card_decks = defaultdict(Counter)
    card_copies = defaultdict(Counter)
    archetype_decks = defaultdict(list)
    aliases = defaultdict(set)
    unmapped = Counter()
    seen_sources = set()

    for ydk in sorted(DECK_DIR.glob("*.ydk")):
        meta_path = ydk.with_suffix(".json")
        if not meta_path.exists():
            print(f"SKIP {ydk.name}: missing {meta_path.name} metadata", file=sys.stderr)
            continue
        meta = read_json(meta_path)
        if str(meta.get("format", "TCG")).upper() != "TCG":
            print(f"SKIP {ydk.name}: format is not TCG", file=sys.stderr); continue
        if not meta.get("url"):
            print(f"SKIP {ydk.name}: source URL required", file=sys.stderr); continue
        source_key = str(meta["url"])
        if source_key in seen_sources:
            print(f"SKIP duplicate source: {source_key}", file=sys.stderr); continue
        seen_sources.add(source_key)
        sections = parse_ydk(ydk)
        ids = sections["main"] + sections["extra"] + sections["side"]
        if not ids: print(f"SKIP {ydk.name}: no card IDs", file=sys.stderr); continue
        resolved = []
        for card_id in ids:
            card = card_db.get(card_id)
            if not card:
                unmapped[card_id] += 1; continue
            name = card["name"]
            if name not in canonical_names:
                unmapped[card_id] += 1; continue
            resolved.append((card_id, name, card.get("archetype")))
        if not resolved:
            print(f"SKIP {ydk.name}: no cards matched catalogue", file=sys.stderr); continue
        deck_name = str(meta.get("archetype") or meta.get("deck") or ydk.stem).strip()
        weight = placement_weight(meta.get("placement"))
        unique_names = sorted({n for _, n, _ in resolved})
        for card_id, name, archetype in resolved:
            card_decks[name][deck_name] += weight
            card_copies[name][deck_name] += 1
            if archetype: aliases[archetype].add(archetype)
        record = {
            "id": ydk.stem, "name": deck_name,
            "tournament": meta.get("tournament", ""),
            "date": meta.get("date", ""),
            "placement": meta.get("placement", ""),
            "players": meta.get("players"),
            "player": meta.get("player", ""),
            "format": "TCG", "tier": meta.get("tier", ""),
            "url": source_key,
            "main": len(sections["main"]), "extra": len(sections["extra"]),
            "side": len(sections["side"]), "cards": unique_names,
            "weighted_score": weight
        }
        decks.append(record)
        archetype_decks[deck_name].append(record)

    decks.sort(key=lambda d: (d["date"], d["weighted_score"]), reverse=True)
    total = len(decks)
    stats = {}
    for card, by_deck in card_decks.items():
        stats[card] = {
            "top_deck_count": len(by_deck),
            "weighted_presence": round(sum(by_deck.values()), 2),
            "top_decks": [k for k, _ in by_deck.most_common(8)],\n            "copies_total": sum(card_copies[card].values())
        }
    archetypes = {}
    for name, rows in sorted(archetype_decks.items()):
        freq = Counter()
        for row in rows:
            freq.update(row["cards"])
        archetypes[name] = {
            "aliases": sorted({name.lower(), name.lower().replace("-", " ")}),
            "format": "TCG",
            "source": "curated tournament top-cut decklists",
            "deck_count": len(rows),
            "latest_result": max((r["date"] for r in rows), default=""),
            "cards": [{"name": c, "deck_count": sum(c in r["cards"] for r in rows),
                       "copies_total": sum(1 for r in rows for x in r["cards"] if x == c)}
                      for c, _ in freq.most_common()],
            "deck_ids": [r["id"] for r in rows]
        }

    output_decks = {
        "schema_version": 1, "format": "Yu-Gi-Oh! TCG",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source_policy": "Only attributed tournament results and decklists with source URLs are included.",
        "deck_count": total, "decks": decks, "card_stats": stats,
        "unmapped_passcodes": dict(unmapped.most_common(100))
    }
    output_search = {
        "schema_version": 1, "format": "Yu-Gi-Oh! TCG",
        "generated_at": output_decks["generated_at"],
        "source": "Cardstoa curated tournament top-cut decklist index",
        "archetypes": archetypes
    }
    OUT_DECKS.write_text(json.dumps(output_decks, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    OUT_SEARCH.write_text(json.dumps(output_search, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"Indexed {total} TCG tournament decks; {len(stats)} cards; {len(archetypes)} deck archetypes.")
    print(f"Unmapped card IDs: {sum(unmapped.values())}. Outputs: {OUT_DECKS.relative_to(ROOT)}, {OUT_SEARCH.relative_to(ROOT)}")

if __name__ == "__main__":
    main()
