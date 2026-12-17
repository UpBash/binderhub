#!/usr/bin/env python3
"""Card names in other languages, so a search for "Schwarzer Magier" finds Dark Magician.

Writes data/<game>/names-<lang>.json: {"name in that language": "English name", ...}, only for cards in
data/<game>/cat.json and only where the name differs from the English one. The site loads the file for the
language it is shown in, the first time someone searches.

  Yu-Gi-Oh!: YGOPRODeck (German, French, Italian; it has no Spanish names).
  Magic: Scryfall search, one page of 175 cards at a time, 10 requests a second at most (their limit).
  Pokémon and One Piece: the sources have English names only.

Run: python3 tools/build_names.py [yugioh] [magic]   (both when none is named). Names rarely change: run it now and then.
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UA = {"User-Agent": "BinderhubCatalogue/0.1", "Accept": "application/json"}


def fetch(url):
    for i in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return json.load(r)
        except Exception as e:  # a busy server: wait and try again
            if i == 4:
                raise
            print("  retry", url, e)
            time.sleep(2 + i * 3)


def english_names(game):
    with open(os.path.join(ROOT, "data", game, "cat.json"), encoding="utf-8") as f:
        return set(json.load(f)["names"])


def save(game, lang, names):
    path = os.path.join(ROOT, "data", game, f"names-{lang}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(names.items())), f, ensure_ascii=False, separators=(",", ":"))
    print(f"  {path}: {len(names)} names")


def yugioh():
    known = english_names("yugioh")
    for lang in ("de", "fr", "it"):
        data = fetch(f"https://db.ygoprodeck.com/api/v7/cardinfo.php?language={lang}")["data"]
        out = {}
        for c in data:
            en, there = c.get("name_en"), (c.get("name") or "").strip()
            if en in known and there and there != en:
                out[there] = en
        save("yugioh", lang, out)
        time.sleep(1)


def magic():
    known = english_names("magic")
    for lang in ("de", "fr", "it", "es"):
        out = {}
        url = "https://api.scryfall.com/cards/search?" + urllib.parse.urlencode({"q": f"lang:{lang}", "unique": "cards", "order": "name"})
        pages = 0
        while url:
            page = fetch(url)
            for c in page.get("data", []):
                en = c.get("name")
                if en not in known:
                    continue
                if c.get("printed_name") and c["printed_name"] != en:
                    out[c["printed_name"]] = en
                faces = [f for f in c.get("card_faces") or [] if f.get("printed_name")]
                if faces:
                    whole = " // ".join(f["printed_name"] for f in faces)
                    if whole != en:
                        out[whole] = en
                    for f in faces:  # each face alone finds the card too
                        if f["printed_name"] not in en.split(" // "):
                            out.setdefault(f["printed_name"], en)
            pages += 1
            url = page.get("next_page") if page.get("has_more") else None
            time.sleep(0.12)
        print(f"  magic {lang}: {pages} pages")
        save("magic", lang, out)


if __name__ == "__main__":
    games = sys.argv[1:] or ["yugioh", "magic"]
    for g in games:
        print(g)
        {"yugioh": yugioh, "magic": magic}[g]()
