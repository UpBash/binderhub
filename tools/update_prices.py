#!/usr/bin/env python3
"""Daily reference prices, price charts and the week's biggest movers.

  fetch [game ...]   download today's prices (same sources as build_catalogue.py) and record them
  apply [game ...]   put the latest prices into the served catalogue and write, under data/<game>/:
                       hist/s<set>.json   price history of one set, loaded when a card of it opens
                       movers.json        biggest 7-day risers and fallers ("Rising this week")

History is kept as one snapshot per day: history/<game>/<YYYY-MM-DD>.json.gz = {printing key: price}.
Snapshots are kept daily for KEEP_DAILY days, then one a week (Mondays) for KEEP_WEEKLY days.
The GitHub Action keeps them on the "prices" branch, so the daily data does not grow main.
A printing key is set|number|rarity|version|n, as in build_catalogue.row_keys and the app.
Usage: python3 tools/update_prices.py fetch|apply [game ...]
"""
import datetime, glob, gzip, json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_catalogue as bc  # noqa: E402

ROOT, DATA = bc.ROOT, os.path.join(bc.ROOT, "data")
HISTORY = os.path.join(ROOT, "history")
PRICED = ["magic", "yugioh", "onepiece", "dbsfw", "dbsm"]   # Pokemon's source has no prices
KEEP_DAILY, KEEP_WEEKLY = 35, 730
WEEK, WEEK_MAX = 7, 10                            # compare with the snapshot 7 days back (or up to 10, if one is missing)
MIN_NEW, MIN_OLD, MIN_CHANGE, TOP = 1.0, 0.5, 0.10, 60


def day(s):
    return datetime.date.fromisoformat(s)


def snapshots(game):
    """Dates with a snapshot, oldest first."""
    return sorted(os.path.basename(p)[:10] for p in glob.glob(os.path.join(HISTORY, game, "????-??-??.json.gz")))


def read(game, date):
    with gzip.open(os.path.join(HISTORY, game, date + ".json.gz"), "rt", encoding="utf-8") as f:
        return json.load(f)


def record(game, date, prices):
    """Save one day's prices and drop snapshots past the keep rules."""
    os.makedirs(os.path.join(HISTORY, game), exist_ok=True)
    path = os.path.join(HISTORY, game, date + ".json.gz")
    with gzip.GzipFile(path, "wb", mtime=0) as f:     # mtime 0: the same prices give the same bytes
        f.write(json.dumps(prices, separators=(",", ":"), sort_keys=True).encode())
    last = day(snapshots(game)[-1])
    for d in snapshots(game):
        age = (last - day(d)).days
        if age > KEEP_DAILY and (day(d).weekday() != 0 or age > KEEP_WEEKLY):
            os.remove(os.path.join(HISTORY, game, d + ".json.gz"))
    print(f"  {game}: {len(prices)} prices recorded for {date}, {len(snapshots(game))} days kept")


def fetch(game):
    title, fn = bc.GAMES[game]
    bc.WANT_IMAGES = False   # prices only: no need to read the official picture lists
    print(title)
    meta, sets, cards = fn(os.path.join(ROOT, ".cache"), False)
    cards.sort(key=bc.natural)
    keys = bc.row_keys(sets, cards)
    record(game, bc.TODAY, {k: c[6] for c, k in zip(cards, keys) if c[6] is not None})


def catalogue_keys(cat):
    """The printing key of every row of a served cat.json, in row order."""
    f, k, sets = cat["c"], cat["stride"], cat["sets"]
    rows, keys, seen = [], [], {}
    r = 0
    for si, cnt in cat["blocks"]:
        for _ in range(cnt):
            j = r * k
            b = f"{sets[si][0]}|{f[j + 1]}|{cat['rars'][f[j + 2]]}|{cat['vars'][f[j + 3]]}"
            n = seen.get(b, 0); seen[b] = n + 1
            rows.append(si); keys.append(f"{b}|{n}")
            r += 1
    return rows, keys


def apply(game):
    dates = snapshots(game)
    if not dates:
        print(f"  {game}: no price history yet"); return
    snaps = [read(game, d) for d in dates]
    out = os.path.join(DATA, game)
    cp = os.path.join(out, "cat.json")
    cat = json.load(open(cp, encoding="utf-8"))
    rows, keys = catalogue_keys(cat)
    k, latest = cat["stride"], snaps[-1]
    changed = 0
    for i, key in enumerate(keys):
        p = latest.get(key)
        if p is not None and cat["c"][i * k + 4] != p:
            cat["c"][i * k + 4] = p; changed += 1
    if changed:
        bc.dump(cp, cat)
        fp = os.path.join(out, "first.json")
        first = json.load(open(fp, encoding="utf-8"))
        for row in first["rows"]:
            row[7] = cat["c"][row[0] * k + 4]
        bc.dump(fp, first)
    # history per set: {"dates": [...], "p": {key: [price or null per date]}}
    for old in glob.glob(os.path.join(out, "hist", "*.json")):
        os.remove(old)
    per = {}
    for si, key in zip(rows, keys):
        arr = [s.get(key) for s in snaps]
        while arr and arr[-1] is None:
            arr.pop()
        if arr:
            per.setdefault(si, {})[key] = arr
    for si in range(len(cat["sets"])):  # every set, so a card of a set without prices finds an empty history
        bc.dump(os.path.join(out, "hist", f"s{si}.json"), {"dates": dates, "p": per.get(si, {})})
    # movers: the latest price against the one about a week earlier
    last = day(dates[-1])
    base = next((b for b in reversed(range(len(dates))) if WEEK <= (last - day(dates[b])).days <= WEEK_MAX), None)
    mv = {"ready": base is not None, "since": dates[0], "to": dates[-1], "currency": cat.get("currency")}
    if base is not None:
        old, ch = snaps[base], []
        for i, key in enumerate(keys):
            a, b = old.get(key), latest.get(key)
            if a and b and a >= MIN_OLD and max(a, b) >= MIN_NEW and abs(b / a - 1) >= MIN_CHANGE:
                ch.append((b / a - 1, i, a, b))
        ch.sort(key=lambda x: (-x[0], -x[3], x[1]))
        mv.update({"from": dates[base], "up": [[i, a, b] for c, i, a, b in ch if c > 0][:TOP],
                   "down": [[i, a, b] for c, i, a, b in reversed(ch) if c < 0][:TOP]})
    bc.dump(os.path.join(out, "movers.json"), mv)
    print(f"  {game}: {changed} prices updated, history of {len(per)} sets over {len(dates)} days, "
          + (f"{len(mv['up'])} risers and {len(mv['down'])} fallers since {mv['from']}" if base is not None else "movers once a week of prices is recorded"))


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("fetch", "apply"):
        sys.exit(__doc__)
    games = sys.argv[2:] or PRICED
    for g in games:
        if g not in PRICED:
            sys.exit(f"{g}: no prices in this game's source")
        (fetch if sys.argv[1] == "fetch" else apply)(g)


if __name__ == "__main__":
    main()
