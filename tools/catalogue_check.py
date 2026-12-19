#!/usr/bin/env python3
"""Daily catalogue check: decide which rebuilt games really changed, and keep only those.

Used by .github/workflows/daily-catalogue.yml around tools/build_catalogue.py:

  python3 tools/catalogue_check.py before            # remember what the catalogue holds now
  python3 tools/build_catalogue.py <games>           # rebuild (each game on its own; a failed game changes nothing)
  python3 tools/catalogue_check.py after <games>     # compare, put back games that did not really change

A game counts as changed when its sets or its printings changed: a new set, a set's name, date or type,
or a card added, removed or corrected (name, number, rarity, version, type, picture). Prices, staples,
deck tags and the build date do not count: prices have their own daily update, and rewriting the
catalogue for those alone would only grow the repository.

A rebuild that looks broken is refused and the old files are kept: fewer than 98% of the printings
or of the sets it had, or no file at all (the source failed). The workflow then shows a warning.

Writes: .catalogue/changed (games kept, one per line), .catalogue/summary.md (what changed, for the
commit message and the run's summary page).
"""
import hashlib, json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
WORK = os.path.join(ROOT, ".catalogue")
STATE = os.path.join(WORK, "before.json")


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def look(game):
    """What matters about a game's catalogue: its sets, and a fingerprint of its printings without prices."""
    path = os.path.join(DATA, game, "cat.json")
    if not os.path.exists(path):
        return None
    try:
        d = load(path)
        d["stride"], d["c"], d["blocks"], d["sets"]
    except Exception:  # a broken or half-written file counts as a failed rebuild
        return None
    img_path = os.path.join(DATA, game, "img.json")
    imgs = load(img_path) if os.path.exists(img_path) else []
    k, flat = d["stride"], d["c"]
    rows, r = [], 0
    for si, n in d["blocks"]:
        for _ in range(n):
            j = r * k
            ni = flat[j]
            t = flat[j + 5] - 1 if flat[j + 5] else d["nameType"][ni]
            rows.append([si, d["names"][ni], flat[j + 1], d["rars"][flat[j + 2]], d["vars"][flat[j + 3]], d["types"][t],
                         imgs[r] if r < len(imgs) else None])
            r += 1
    sets = [s[:4] + [s[-1]] for s in d["sets"]]  # code, name, date, type, printings
    h = hashlib.sha256(json.dumps([sets, rows], ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    return {"sets": sets, "cards": len(rows), "hash": h}


def git(*a):
    subprocess.run(["git", *a], cwd=ROOT, check=True)


def put_back(game):
    """Restore the game's files as they are in the last commit, and drop files the rebuild added."""
    git("checkout", "-q", "HEAD", "--", f"data/{game}")
    git("clean", "-fdq", "--", f"data/{game}")


def before():
    os.makedirs(WORK, exist_ok=True)
    games = [g["key"] for g in load(os.path.join(DATA, "index.json"))]
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump({"index": load(os.path.join(DATA, "index.json")), "games": {g: look(g) for g in games}}, f)
    print("remembered:", ", ".join(games))


def after(games):
    st = load(STATE)
    old_index = {g["key"]: g for g in st["index"]}
    idx_path = os.path.join(DATA, "index.json")
    new_index = {g["key"]: g for g in load(idx_path)} if os.path.exists(idx_path) else {}
    kept, lines, warn = [], [], []
    for g in games:
        title = (old_index.get(g) or new_index.get(g) or {}).get("game", g)
        old, new = st["games"].get(g), look(g)
        if new is None:
            warn.append(f"{title}: the rebuild failed, the old catalogue is kept")
            if old:
                put_back(g)
            continue
        if old and (new["cards"] < old["cards"] * 0.98 or len(new["sets"]) < len(old["sets"]) * 0.98):
            warn.append(f"{title}: the rebuild has {new['cards']} printings in {len(new['sets'])} sets "
                        f"(was {old['cards']} in {len(old['sets'])}), which looks wrong; the old catalogue is kept")
            put_back(g)
            continue
        if old and new["hash"] == old["hash"]:
            put_back(g)
            continue
        kept.append(g)
        if not old:
            lines.append(f"- **{title}**: new game, {len(new['sets'])} sets, {new['cards']} printings")
            continue
        was = {s[0] + "|" + s[1]: s for s in old["sets"]}
        now = {s[0] + "|" + s[1]: s for s in new["sets"]}
        added = [s for k, s in now.items() if k not in was]
        gone = [s for k, s in was.items() if k not in now]
        grown = [(was[k], s) for k, s in now.items() if k in was and s[4] != was[k][4]]
        moved = [(was[k], s) for k, s in now.items() if k in was and s[4] == was[k][4] and s[:4] != was[k][:4]]
        diff = new["cards"] - old["cards"]
        lines.append(f"- **{title}**: {len(new['sets'])} sets, {new['cards']} printings ({'+' if diff >= 0 else ''}{diff})")
        for s in sorted(added, key=lambda s: s[2] or "")[:25]:
            lines.append(f"  - new set {s[1]} ({s[0]}{', ' + s[2] if s[2] else ''}): {s[4]} printings")
        if len(added) > 25:
            lines.append(f"  - and {len(added) - 25} more new sets")
        for a, b in grown[:25]:
            lines.append(f"  - {b[1]} ({b[0]}): {a[4]} → {b[4]} printings")
        if len(grown) > 25:
            lines.append(f"  - and {len(grown) - 25} more sets with a different number of printings")
        for a, b in moved[:10]:
            lines.append(f"  - {b[1]} ({b[0]}): date or type corrected")
        for s in gone[:10]:
            lines.append(f"  - set no longer in the source: {s[1]} ({s[0]})")
        if not (added or grown or moved or gone):
            lines.append("  - card details corrected (names, rarities, versions or pictures)")
    # index.json: new figures for the games kept, the old entry for every other game
    merged = [new_index[k] if k in kept and k in new_index else old_index[k] for k in [g["key"] for g in st["index"]] if k in old_index or k in new_index]
    merged += [new_index[k] for k in kept if k in new_index and k not in old_index]
    with open(idx_path, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=1)
    os.makedirs(WORK, exist_ok=True)
    with open(os.path.join(WORK, "changed"), "w") as f:
        f.write("".join(g + "\n" for g in kept))
    summary = (["## Catalogue changes", *lines] if lines else ["No new sets or cards today."]) + \
              ([f"\n## Warnings", *[f"- {w}" for w in warn]] if warn else [])
    with open(os.path.join(WORK, "summary.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(summary) + "\n")
    for w in warn:
        print(f"::warning::{w}")
    print("\n".join(summary))


if __name__ == "__main__":
    if sys.argv[1:2] == ["before"]:
        before()
    elif sys.argv[1:2] == ["after"]:
        after(sys.argv[2:])
    else:
        sys.exit(__doc__)
