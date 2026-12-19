#!/usr/bin/env python3
"""Download card images for the newest sets of each game and pack them into
WebP sprite sheets in data/img/, so the hub shows card art even where it may
not load images from other sites (for example inside a Claude artifact).

Each set becomes one or more sheets of up to PER_SHEET cards in a COLS-wide
grid, in the same order as that set's cards in data/<game>.json.
data/img/<game>.json maps set index -> {"n": cards, "s": sheet files, "miss": [ranks without art]}.

Usage: python3 tools/build_sprites.py [--budget N] [game ...]
Re-run after build_catalogue.py, since positions follow the catalogue order.
"""
import argparse, datetime, io, json, os, re, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(ROOT, ".cache", "img")
W, H, COLS, PER_SHEET, QUALITY = 160, 223, 10, 60, 70
UA = {"User-Agent": "BinderhubCatalogue/0.1"}
URL = {
    "magic": lambda i: f"https://cards.scryfall.io/normal/front/{i[0]}/{i[1]}/{i}.jpg",
    "pokemon": lambda i: i if i.startswith("http") else f"https://images.pokemontcg.io/{i}",
    "yugioh": lambda i: f"https://images.ygoprodeck.com/images/cards_small/{i}.jpg",
    "onepiece": lambda i: f"https://optcgapi.com/media/static/Card_Images/{i}.jpg",
    # Dragon Ball: the official picture where the catalogue found one, else TCGplayer's (a numeric product id), as on the site
    "dbsfw": lambda i: f"https://tcgplayer-cdn.tcgplayer.com/product/{i}_400w.jpg" if i.isdigit() else f"https://www.dbs-cardgame.com/fw/images/cards/card/en/{i}",
    "dbsm": lambda i: f"https://tcgplayer-cdn.tcgplayer.com/product/{i}_400w.jpg" if i.isdigit() else f"https://www.dbs-cardgame.com/images/cardlist/cardimg/{i}",
}
MAIN = {"magic": {"expansion", "core", "masters", "draft innovation"}, "dbsfw": {"Booster", "Starter deck"}, "dbsm": {"Booster", "Starter deck"}}
BUDGET = {"magic": 2400, "yugioh": 1300, "pokemon": 1400, "onepiece": 1300, "dbsfw": 1300, "dbsm": 1300}
THREADS = {"magic": 6, "pokemon": 8, "yugioh": 6, "onepiece": 6, "dbsfw": 4, "dbsm": 4}
_lock = threading.Lock()
_last = {}


def polite(game):
    # at most ~8 requests a second per host
    with _lock:
        now = time.time(); wait = _last.get(game, 0) + 0.125 - now
        _last[game] = max(now, _last.get(game, 0) + 0.125)
    if wait > 0:
        time.sleep(wait)


def fetch(game, img_id):
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(img_id))
    path = os.path.join(CACHE, game, safe + ".webp")
    if os.path.exists(path):
        return Image.open(path)
    for attempt in range(3):
        try:
            polite(game)
            with urllib.request.urlopen(urllib.request.Request(URL[game](str(img_id)), headers=UA), timeout=40) as r:
                im = Image.open(io.BytesIO(r.read())).convert("RGB")
            im = im.resize((W, H), Image.LANCZOS)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            im.save(path, "WEBP", quality=88)
            return im
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(2 * (attempt + 1))
        except Exception:
            time.sleep(2 * (attempt + 1))
    return None


def load_catalogue(game):
    d = json.load(open(os.path.join(DATA, game, "cat.json"), encoding="utf-8"))
    imgs = json.load(open(os.path.join(DATA, game, "img.json"), encoding="utf-8"))
    f, k, cards, r = d["c"], d["stride"], [], 0
    for si, n in d["blocks"]:
        for _ in range(n):
            j = r * k; ni = f[j]
            t = d["types"][f[j + 5] - 1] if f[j + 5] else d["types"][d["nameType"][ni]]
            cards.append([d["names"][ni], si, str(f[j + 1]), d["rars"][f[j + 2]], d["vars"][f[j + 3]], imgs[r], f[j + 4], t])
            r += 1
    d["cards"] = cards
    return d


def pick_sets(game, d, budget):
    today = datetime.date.today().isoformat()
    counts = [s[-1] for s in d["sets"]]
    order = sorted(range(len(d["sets"])), key=lambda i: (d["sets"][i][2] or "0", i), reverse=True)
    out, total = [], 0
    for i in order:
        s = d["sets"][i]
        if s[2] and s[2] > today:
            continue
        if game in MAIN and s[3] not in MAIN[game]:
            continue
        if game == "onepiece" and s[3] != "Booster" and len(out) < 4:
            continue  # boosters first
        if total + counts[i] > budget and out:
            continue
        out.append(i); total += counts[i]
        if total >= budget * 0.95:
            break
    return out


def build(game, budget):
    d = load_catalogue(game)
    by_set = {}
    for i, c in enumerate(d["cards"]):
        by_set.setdefault(c[1], []).append(i)
    chosen = pick_sets(game, d, budget)
    out_dir = os.path.join(DATA, "img", game)
    os.makedirs(out_dir, exist_ok=True)
    index, used = {}, set()
    for si in chosen:
        code = re.sub(r"[^A-Za-z0-9-]", "_", d["sets"][si][0])
        if code in used:  # two sets can share a code (a main set and its subset): keep their sheets apart
            code = f"{code}_{si}"
        used.add(code)
        idxs = by_set[si]
        with ThreadPoolExecutor(THREADS[game]) as ex:
            ims = list(ex.map(lambda i: fetch(game, d["cards"][i][5]) if d["cards"][i][5] else None, idxs))
        files, miss = [], [r for r, im in enumerate(ims) if im is None]
        for k in range(0, len(idxs), PER_SHEET):
            part = ims[k:k + PER_SHEET]
            rows = (len(part) + COLS - 1) // COLS
            sheet = Image.new("RGB", (COLS * W, rows * H), (238, 238, 240))
            for r, im in enumerate(part):
                if im is not None:
                    sheet.paste(im, ((r % COLS) * W, (r // COLS) * H))
            name = f"{code}-{k // PER_SHEET}.webp"
            sheet.save(os.path.join(out_dir, name), "WEBP", quality=QUALITY, method=6)
            files.append(f"img/{game}/{name}")
        index[si] = {"n": len(idxs), "s": files, "miss": miss}
        print(f"  {d['sets'][si][1]}: {len(idxs)} cards, {len(miss)} without art")
    with open(os.path.join(DATA, "img", game + ".json"), "w", encoding="utf-8") as f:
        json.dump({"built": d["built"], "w": W, "h": H, "cols": COLS, "per": PER_SHEET, "sets": index}, f, separators=(",", ":"))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--budget", type=int, default=0, help="max cards per game (default: per-game preset)")
    ap.add_argument("games", nargs="*", default=list(URL))
    a = ap.parse_args()
    for g in a.games:
        print(g)
        build(g, a.budget or BUDGET[g])
