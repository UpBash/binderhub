#!/usr/bin/env python3
"""Set covers, and the release dates and announced sets the card data lacks.

Writes data/<game>/sets.json, loaded by the "New releases" and "Upcoming" views:
  {"kind": "box" | "logo" | "symbol", "source": ..., "sourceUrl": ...,
   "by": {<set key>: {"u": remote image, "f": local copy, "d": release date, "url": product page}},
   "announced": [{"code", "name", "d", "u", "f", "url"}]}   # dated after today, not in the card data yet
The set key is the set code (Pokemon: the set id, since codes repeat).

Sources
  Yu-Gi-Oh!  YGOPRODeck set list: product image per set (box or pack)
  One Piece  en.onepiece-cardgame.com product list: official product image, release date, announced sets
  Pokemon    pokemon-tcg-data set list: official set logo (no box images in this source)
  Magic      Scryfall set list: set symbol (no box images in this source)
  Dragon Ball (Fusion World, Masters)  TCGplayer data via TCGCSV, saved by build_catalogue.py: a booster box (or
             other sealed product) per set, and announced sets: dated after today, no cards yet. Run it after the catalogue.

Recent and upcoming sets also get a small local WebP copy in data/img/sets/<game>/, so they show where
remote images cannot load (inside a Claude artifact). Older sets use the remote image.
Usage: python3 tools/build_setinfo.py [--offline] [game ...]
"""
import argparse, datetime, html, io, json, os, re, sys, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_catalogue as bc  # noqa: E402

ROOT = bc.ROOT
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(ROOT, ".cache")
TODAY = datetime.date.today()
LOCAL_DAYS = 400          # sets released this recently (or later) get a local copy
COVER_W, QUALITY = 240, 72
OP = "https://en.onepiece-cardgame.com"
UA = {"User-Agent": "BinderhubCatalogue/0.1"}


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return r.read()


def recent(d):
    return bool(d) and (datetime.date.fromisoformat(d) - TODAY).days >= -LOCAL_DAYS


def onepiece_products(offline):
    """Every product on the official boosters and decks lists: code, name, date, image, page."""
    path = os.path.join(CACHE, "op", "products.json")
    if offline and os.path.exists(path):
        return bc.load(path)
    out, seen = [], set()
    for sub in ("boosters", "decks"):
        for page in range(1, 9):
            doc = fetch(f"{OP}/products/?subcategory={sub}&page={page}").decode("utf-8", "replace")
            new = 0
            for box in re.findall(r'<li class="linkListColBox"[^>]*>(.*?)</li>', doc, re.S):
                title = re.search(r'<h4 class="linkListColTitle">(.*?)</h4>', box, re.S)
                code = title and re.search(r"\[([A-Z]+-\d+)\]", title.group(1))
                if not code or code.group(1) in seen:
                    continue
                seen.add(code.group(1)); new += 1
                img = re.search(r'data-src="([^"]+)"', box)
                link = re.search(r'href="([^"]+/products/[^"]+)"', box)
                date = re.search(r'datetime="(\d{4}-\d{2}-\d{2})"', box)
                name = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", title.group(1)))).replace(f"[{code.group(1)}]", "").strip()
                out.append({"code": code.group(1), "name": name, "d": date.group(1) if date else "",
                            "u": urllib.parse.urljoin(OP, img.group(1).split("?")[0]) if img else "", "url": urllib.parse.urljoin(OP, link.group(1)) if link else ""})
            if not new:
                break
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(out, open(path, "w", encoding="utf-8"), ensure_ascii=False)
    return out


DBS_CATEGORY = {"dbsfw": 80, "dbsm": 27}
# which sealed product of a set shows as its cover: a booster box first, a starter deck itself (not its display),
# then a display, pack, other deck or box, and a case only when nothing else is there
DBS_PICK = [r"booster box(?! case)", r"(starter|start) deck(?!.*\b(display|case)\b)", r"display(?! case)", r"booster pack",
            r"deck(?!.*\b(display|case)\b)", r"\bbox\b(?! case)", r"^(?!.*\bcase\b)", r"."]


def dbs_products(game):
    """Dragon Ball covers and announced sets, from the TCGplayer data tools/build_catalogue.py saved in .cache:
    for each set, one sealed product (booster box first) as its cover; sets with a release date still to come
    and no cards yet become announced sets. Set codes follow build_catalogue.dragonball()."""
    cat = DBS_CATEGORY[game]
    folder = os.path.join(CACHE, f"tcgcsv{cat}")
    groups = bc.load(os.path.join(folder, "groups.json")).get("results") or []
    by, announced, seen = {}, [], set()
    for g in groups:
        path = os.path.join(folder, f"{g['groupId']}-products.json")
        products = (bc.load(path).get("results") or []) if os.path.exists(path) else []
        cards = [p for p in products if bc.ext(p, "Number")]
        sealed = [p for p in products if not bc.ext(p, "Number")]
        cover = None
        for pat in DBS_PICK:
            hit = sorted((p for p in sealed if re.search(pat, p.get("name") or "", re.I)), key=lambda p: p["productId"])
            if hit:
                cover = hit[0]
                break
        entry = {}
        if cover:
            entry = {"u": f"https://tcgplayer-cdn.tcgplayer.com/product/{cover['productId']}_400w.jpg"}
            if cover.get("url"):
                entry["url"] = cover["url"]
        code = (g.get("abbreviation") or "").strip() or str(g["groupId"])
        d = (g.get("publishedOn") or "")[:10]
        if cards:
            if code in seen:
                code = f"{code}-{g['groupId']}"
            seen.add(code)
            if entry:
                by[code] = entry
        elif d > TODAY.isoformat() and not bc.dbs_series(code, g.get("name") or "") == "Promo":
            announced.append({"code": code, "name": g.get("name") or code, "d": d, **entry})
    return by, announced


def build(game, offline):
    cat = json.load(open(os.path.join(DATA, game, "cat.json"), encoding="utf-8"))
    sets = cat["sets"]
    key = (lambda s: s[4]) if game == "pokemon" else (lambda s: s[0])
    by, announced = {}, []
    if game == "yugioh":
        meta = {"kind": "box", "source": "YGOPRODeck", "sourceUrl": "https://ygoprodeck.com"}
        for s in bc.load(os.path.join(CACHE, "ygo", "sets.json")):
            if s.get("set_image"):
                by.setdefault(s["set_code"], {"u": s["set_image"]})
    elif game == "pokemon":
        meta = {"kind": "logo", "source": "Pokémon TCG data", "sourceUrl": "https://github.com/PokemonTCG/pokemon-tcg-data"}
        for s in bc.load(os.path.join(CACHE, "pkm", "sets.json")):
            if (s.get("images") or {}).get("logo"):
                by[s["id"]] = {"u": s["images"]["logo"]}
    elif game == "magic":
        meta = {"kind": "symbol", "source": "Scryfall", "sourceUrl": "https://scryfall.com"}
        for s in bc.load(os.path.join(CACHE, "mtg", "sets.json"))["data"]:
            if s.get("icon_svg_uri"):
                by[s["code"].upper()] = {"u": s["icon_svg_uri"].split("?")[0]}
    elif game in DBS_CATEGORY:
        meta = {"kind": "box", "source": "TCGCSV (TCGplayer)", "sourceUrl": "https://tcgcsv.com"}  # as the card data, so the source shows once
        by, announced = dbs_products(game)
        have = {s[0] for s in sets}
        announced = [a for a in announced if a["code"] not in have]
    else:
        meta = {"kind": "box", "source": "ONE PIECE CARD GAME official site", "sourceUrl": OP + "/products/"}
        have = {s[0] for s in sets}
        for p in onepiece_products(offline):
            by[p["code"]] = {k: p[k] for k in ("u", "d", "url") if p[k]}
            if p["code"] not in have and p["d"] and p["d"] > TODAY.isoformat():
                announced.append(p)
    # keep only sets of this catalogue (plus announced ones), and make local copies of recent ones
    known = {key(s): s for s in sets}
    by = {k: v for k, v in by.items() if k in known}
    jobs = []
    for k, v in by.items():
        d = known[k][2] or v.get("d", "")
        if meta["kind"] != "symbol" and v.get("u") and (recent(d) or (game == "onepiece" and not d)):
            jobs.append((k, v))
    jobs += [(a["code"], a) for a in announced if a.get("u")]
    outdir = os.path.join(DATA, "img", "sets", game)
    os.makedirs(outdir, exist_ok=True)
    wanted = set()

    def local(job):
        k, v = job
        name = re.sub(r"[^A-Za-z0-9_-]", "_", k) + ".webp"
        path = os.path.join(outdir, name)
        try:
            if not os.path.exists(path):
                from PIL import Image
                im = Image.open(io.BytesIO(fetch(v["u"]))).convert("RGBA")
                if im.width > COVER_W:
                    im = im.resize((COVER_W, round(im.height * COVER_W / im.width)), Image.LANCZOS)
                im.save(path, "WEBP", quality=QUALITY, method=6)
            v["f"] = f"data/img/sets/{game}/{name}"
            wanted.add(name)
        except Exception as e:  # a missing image only means no local copy
            print(f"    no local cover for {k}: {e}")
    if offline:
        for k, v in jobs:
            name = re.sub(r"[^A-Za-z0-9_-]", "_", k) + ".webp"
            if os.path.exists(os.path.join(outdir, name)):
                v["f"] = f"data/img/sets/{game}/{name}"; wanted.add(name)
    else:
        with ThreadPoolExecutor(6) as ex:
            list(ex.map(local, jobs))
    for f in os.listdir(outdir):  # covers of sets that are no longer recent
        if f not in wanted:
            os.remove(os.path.join(outdir, f))
    doc = {**meta, "built": TODAY.isoformat(), "by": by,
           "announced": sorted(announced, key=lambda a: a["d"])}
    size = bc.dump(os.path.join(DATA, game, "sets.json"), doc)
    print(f"  {game}: {len(by)} of {len(sets)} sets with a cover, {len(wanted)} local copies, {len(announced)} announced, {size / 1e3:.0f} kB")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("games", nargs="*", default=list(bc.GAMES))
    a = ap.parse_args()
    for g in a.games:
        build(g, a.offline)


if __name__ == "__main__":
    main()
