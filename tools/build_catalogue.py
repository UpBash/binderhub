#!/usr/bin/env python3
"""Download the public card databases for each game and build the compact
catalogue files the hub loads (data/<game>.json).

Run it again any day: it refreshes the catalogue and appends that day's
reference prices to data/history/<game>.json, so price charts grow from real
daily snapshots.

Sources
  Magic      Scryfall bulk "Default Cards"          prices: EUR (Cardmarket trend, via Scryfall)
  Pokemon    PokemonTCG/pokemon-tcg-data on GitHub  prices: none in this source
  Yu-Gi-Oh!  YGOPRODeck card database API           prices: USD (TCGplayer, per printing)
  One Piece  optcgapi.com                           prices: USD (TCGplayer market)

Usage: python3 tools/build_catalogue.py [--cache DIR] [--offline] [game ...]
"""
import argparse, datetime, gzip, json, os, re, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data")
UA = {"User-Agent": "BinderhubCatalogue/0.1", "Accept": "application/json"}
TODAY = datetime.date.today().isoformat()


def get(url, path, offline):
    if os.path.exists(path) and (offline or os.path.getmtime(path) > datetime.datetime.now().timestamp() - 20 * 3600):
        return path
    if offline:
        sys.exit(f"missing cached file {path}")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    print("  downloading", url)
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=600) as r, open(path + ".part", "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    os.replace(path + ".part", path)
    return path


def load(path):
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rt", encoding="utf-8") as f:
        if path.endswith((".jsonl", ".jsonl.gz")):
            return [json.loads(l) for l in f if l.strip()]
        return json.load(f)


def num(x):
    try:
        v = float(x)
        return round(v, 2) if v > 0 else None
    except (TypeError, ValueError):
        return None


# Each game returns: meta, sets [[code, name, date, series]], cards [[name, set_i, number, rarity, variant, img, price, type]]

MTG_STAPLES = 300


def magic(cache, offline):
    bulk = json.load(urllib.request.urlopen(urllib.request.Request("https://api.scryfall.com/bulk-data", headers=UA), timeout=60)) if not offline else None
    if bulk:
        uri = next(b for b in bulk["data"] if b["type"] == "default_cards")["jsonl_download_uri"]
        get(uri, os.path.join(cache, "mtg", "default.jsonl.gz"), False)
    get("https://api.scryfall.com/sets", os.path.join(cache, "mtg", "sets.json"), offline)
    rows = load(os.path.join(cache, "mtg", "default.jsonl.gz"))
    smeta = {s["code"]: s for s in load(os.path.join(cache, "mtg", "sets.json"))["data"]}
    sets, sidx, cards = [], {}, []
    rank = {}
    for c in rows:
        if c.get("edhrec_rank") and c.get("layout") != "art_series":  # art cards share the real card's rank
            rank[c["name"]] = min(rank.get(c["name"], 10**9), c["edhrec_rank"])
    rows.sort(key=lambda c: (c.get("released_at", ""), c["set"]))
    for c in rows:
        if c.get("digital"):
            continue
        code = c["set"]
        if code not in sidx:
            s = smeta.get(code, {})
            sidx[code] = len(sets)
            sets.append([code.upper(), c["set_name"], c.get("released_at", ""), (s.get("set_type") or "").replace("_", " ")])
        v = []
        fe = c.get("frame_effects") or []
        if c.get("border_color") == "borderless": v.append("Borderless")
        if "showcase" in fe: v.append("Showcase")
        if "extendedart" in fe: v.append("Extended art")
        if c.get("full_art") and not c.get("type_line", "").startswith("Basic"): v.append("Full art")
        if c.get("frame") in ("1993", "1997") and c.get("released_at", "") >= "2020": v.append("Retro frame")
        if c.get("textless"): v.append("Textless")
        if "serialized" in (c.get("promo_types") or []): v.append("Serialized")
        elif c.get("promo"): v.append("Promo")
        if c.get("finishes") == ["etched"]: v.append("Etched")
        if c.get("lang", "en") != "en": v.append(c["lang"].upper() + " only")
        p = c.get("prices") or {}
        price = num(p.get("eur")) or num(p.get("eur_foil"))
        cards.append([c["name"], sidx[code], c["collector_number"], (c.get("rarity") or "").title(), " · ".join(v), c["id"], price, c.get("type_line", "")])
    meta = {"source": "Scryfall", "sourceUrl": "https://scryfall.com", "currency": "EUR", "priceNote": "Cardmarket trend price, via Scryfall",
            "img": "https://cards.scryfall.io/normal/front/{0}/{1}/{id}.jpg",
            "staples": sorted((n for n, r in rank.items() if r <= MTG_STAPLES), key=lambda n: (rank[n], n)), "stapleLabel": f"Commander staples (top {MTG_STAPLES} on EDHREC)"}
    return meta, sets, cards


PKM_VARIANT = {"Illustration Rare": "Illustration rare", "Special Illustration Rare": "Special illustration", "Hyper Rare": "Gold",
               "Rare Secret": "Secret", "Rare Rainbow": "Rainbow", "Rare Shiny": "Shiny", "Shiny Rare": "Shiny", "Shiny Ultra Rare": "Shiny",
               "Rare Shiny GX": "Shiny", "Trainer Gallery Rare Holo": "Trainer gallery", "Rare Holo Star": "Gold star", "Amazing Rare": "Amazing rare",
               "Radiant Rare": "Radiant", "Rare Ultra": "Full art", "Double Rare": "", "Ultra Rare": "Full art", "ACE SPEC Rare": "ACE SPEC",
               "Rare Prism Star": "Prism star", "Black White Rare": "Black white rare", "Mega Hyper Rare": "Gold"}


def pokemon(cache, offline):
    base = "https://raw.githubusercontent.com/PokemonTCG/pokemon-tcg-data/master"
    sp = get(base + "/sets/en.json", os.path.join(cache, "pkm", "sets.json"), offline)
    smeta = sorted(load(sp), key=lambda s: s["releaseDate"])
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(lambda s: get(f"{base}/cards/en/{s['id']}.json", os.path.join(cache, "pkm", "cards", s["id"] + ".json"), offline), smeta))
    sets, cards = [], []
    for i, s in enumerate(smeta):
        sets.append([s.get("ptcgoCode") or s["id"].upper(), s["name"], s["releaseDate"].replace("/", "-"), s["series"], s["id"], s.get("printedTotal")])
        rows = load(os.path.join(cache, "pkm", "cards", s["id"] + ".json"))
        rows.sort(key=lambda c: (int(re.sub(r"\D", "", c["number"]) or 0), c["number"]))
        for c in rows:
            r = c.get("rarity") or ""
            img = c["images"]["small"].replace("https://images.pokemontcg.io/", "")
            cards.append([c["name"], i, c["number"], r, PKM_VARIANT.get(r, ""), img, None, " ".join([c.get("supertype", "")] + (c.get("subtypes") or []))])
    meta = {"source": "Pokémon TCG data (pokemontcg.io)", "sourceUrl": "https://github.com/PokemonTCG/pokemon-tcg-data", "currency": None,
            "priceNote": "This source has no prices", "img": "https://images.pokemontcg.io/{id}"}
    return meta, sets, cards


def yugioh(cache, offline):
    cp = get("https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes", os.path.join(cache, "ygo", "cards.json"), offline)
    sp = get("https://db.ygoprodeck.com/api/v7/cardsets.php", os.path.join(cache, "ygo", "sets.json"), offline)
    st = get("https://db.ygoprodeck.com/api/v7/cardinfo.php?staple=yes", os.path.join(cache, "ygo", "staples.json"), offline)
    smeta = {s["set_name"]: s for s in load(sp)}
    rows = load(cp)["data"]
    by_set = {}
    alts = {}
    for c in rows:
        if len(c.get("card_images", [])) > 1:
            alts[c["name"]] = [im["id"] for im in c["card_images"]]
        for p in c.get("card_sets") or []:
            by_set.setdefault(p["set_name"], []).append((c, p))
    names = sorted(by_set, key=lambda n: ((smeta.get(n, {}).get("tcg_date") or "9999"), n))
    sets, cards = [], []
    for i, n in enumerate(names):
        s = smeta.get(n, {})
        prs = by_set[n]
        code = s.get("set_code") or prs[0][1]["set_code"].split("-")[0]
        sets.append([code, n, s.get("tcg_date") or "", ""])
        prs.sort(key=lambda cp: cp[1]["set_code"])
        for c, p in prs:
            r = p.get("set_rarity") or ""
            cards.append([c["name"], i, p["set_code"], r, "", c["card_images"][0]["id"], num(p.get("set_price")), c.get("humanReadableCardType", c.get("type", ""))])
    meta = {"source": "YGOPRODeck", "sourceUrl": "https://ygoprodeck.com", "currency": "USD", "priceNote": "TCGplayer price for this printing, via YGOPRODeck",
            "img": "https://images.ygoprodeck.com/images/cards_small/{id}.jpg", "alts": alts,
            "tags": {c["name"]: [c["archetype"]] for c in rows if c.get("archetype")}, "tagLabel": "archetype",
            "staples": sorted({c["name"] for c in load(st)["data"]}), "stapleLabel": "Staples"}
    return meta, sets, cards


OP_VARIANT = re.compile(r"(art|foil|parallel|reprint|manga|^sp$|^spr$|^tr$|gold|pack|topper|poster|leader|gem|promo|stamp|^sec$|treasure|serial)", re.I)


def onepiece(cache, offline):
    sp = get("https://optcgapi.com/api/allSets/", os.path.join(cache, "op", "sets.json"), offline)
    a = get("https://optcgapi.com/api/allSetCards/", os.path.join(cache, "op", "setcards.json"), offline)
    b = get("https://optcgapi.com/api/allSTCards/", os.path.join(cache, "op", "stcards.json"), offline)
    rows = load(a) + load(b)
    order = {s["set_id"]: k for k, s in enumerate(load(sp))}
    groups = {}
    for c in rows:
        groups.setdefault(c["set_id"], []).append(c)
    sids = sorted(groups, key=lambda s: (not s.startswith("ST"), order.get(s, 999), s))  # app lists newest first: boosters, then starter decks
    sets, cards = [], []
    for i, sid in enumerate(sids):
        g = groups[sid]
        sets.append([sid, g[0]["set_name"], "", "Starter deck" if sid.startswith("ST") else "Booster"])
        g.sort(key=lambda c: (c["card_set_id"], c["card_image_id"]))
        for c in g:
            name, var = c["card_name"], []
            while (m := re.search(r"\s*\(([^()]*)\)\s*$", name)):
                t = m.group(1).strip()
                if t.isdigit() or re.fullmatch(r"[A-Z]{2,4}\d*-\d{3}", t):
                    name = name[:m.start()]
                elif OP_VARIANT.search(t):
                    var.insert(0, t); name = name[:m.start()]
                else:
                    break
            cards.append([name.strip(), i, c["card_set_id"], c.get("rarity") or "", " · ".join(var), c["card_image_id"], num(c.get("market_price")),
                          " · ".join(x for x in [c.get("card_type"), c.get("card_color")] if x)])
    tags = {}
    for c, card in zip([c for sid in sids for c in groups[sid]], cards):
        for t in (c.get("sub_types") or "").split("/"):
            if t.strip():
                tags.setdefault(card[0], set()).add(t.strip())
    meta = {"source": "OPTCG API", "sourceUrl": "https://optcgapi.com", "currency": "USD", "priceNote": "TCGplayer market price, via optcgapi.com",
            "img": "https://optcgapi.com/media/static/Card_Images/{id}.jpg", "tags": {n: sorted(v) for n, v in tags.items()}, "tagLabel": "type"}
    return meta, sets, cards


GAMES = {"magic": ("Magic", magic), "pokemon": ("Pokémon", pokemon), "yugioh": ("Yu-Gi-Oh!", yugioh), "onepiece": ("One Piece", onepiece)}


HIST_BUCKETS = 32
MAIN = {"magic": {"expansion", "core", "masters", "draft innovation"}, "onepiece": {"Booster"}}


def row_keys(sets, cards):
    """Stable id per printing: set|number|rarity|version|n (n separates exact duplicates)."""
    seen, out = {}, []
    for c in cards:
        k = f"{sets[c[1]][0]}|{c[2]}|{c[3]}|{c[4]}"
        n = seen.get(k, 0); seen[k] = n + 1
        out.append(f"{k}|{n}")
    return out


def default_set(key, sets):
    order = sorted(range(len(sets)), key=lambda i: (sets[i][2] or "0", i), reverse=True)
    for i in order:
        if (not sets[i][2] or sets[i][2] <= TODAY) and (key not in MAIN or sets[i][3] in MAIN[key]):
            return i
    return order[0]


def dump(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    return os.path.getsize(path)


def write(key, title, meta, sets, cards):
    """Write the files the app loads, all under data/<key>/:
    cat.json    compact catalogue: names, types, rarities and versions stored once, rows as indexes
    first.json  the default set only, for an instant first screen
    img.json    image ids per row, loaded only where remote images can show
    hist/<n>.json    daily reference prices for the sets with index % 32 == n, loaded when a card opens
    The full price history is kept in history/<key>.json (not served)."""
    # within a set, cards follow their collector number, the order the app shows them in
    def natural(c):
        m = re.search(r"\d+", c[2])
        return (c[1], int(m.group()) if m else 0, c[2])
    cards.sort(key=natural)
    counts = [0] * len(sets)
    for c in cards:
        counts[c[1]] += 1
    for s, n in zip(sets, counts):
        s.append(n)
    keys = row_keys(sets, cards)
    tabs = {"names": {}, "types": {}, "rars": {}, "vars": {}}
    def ix(t, v):
        d = tabs[t]
        if v not in d: d[v] = len(d)
        return d[v]
    # rows: [name, number, rarity, version, price, type override]; sets as runs; type stored once per name
    name_type, flat, blocks = [], [], []
    for c in cards:
        ni = ix("names", c[0])
        if ni == len(name_type):
            name_type.append(ix("types", c[7]))
        ti = ix("types", c[7])
        no = int(c[2]) if c[2].isdigit() and str(int(c[2])) == c[2] else c[2]
        flat += [ni, no, ix("rars", c[3]), ix("vars", c[4]), c[6], 0 if ti == name_type[ni] else ti + 1]
        if blocks and blocks[-1][0] == c[1]:
            blocks[-1][1] += 1
        else:
            blocks.append([c[1], 1])
    meta = dict(meta)
    alts = meta.pop("alts", None)
    tags, staples = meta.pop("tags", None), meta.pop("staples", None)
    out = os.path.join(OUT, key)
    if os.path.isdir(out):
        import shutil; shutil.rmtree(out)
    doc = {"game": title, "built": TODAY, **meta, "sets": sets, **{t: list(d) for t, d in tabs.items()}, "nameType": name_type,
           "blocks": blocks, "stride": 6, "c": flat}
    if alts:
        doc["alts"] = {n: len(v) for n, v in alts.items()}
    names = list(tabs["names"])
    if tags:  # decks: archetypes (Yu-Gi-Oh!) or types (One Piece), per card name
        tl = sorted({t for v in tags.values() for t in v}, key=str.lower)
        ti = {t: i for i, t in enumerate(tl)}
        doc["tags"] = tl
        doc["nameTags"] = [[ti[t] for t in tags.get(n, [])] for n in names]
    if staples:
        ni = tabs["names"]
        doc["staples"] = [ni[n] for n in staples if n in ni]  # in the order given: Magic by EDHREC rank, Yu-Gi-Oh! by name
    size = dump(os.path.join(out, "cat.json"), doc)
    dump(os.path.join(out, "img.json"), [c[5] for c in cards])
    si = default_set(key, sets)
    dump(os.path.join(out, "first.json"), {"built": TODAY, "set": si, "info": sets[si], "currency": meta.get("currency"),
                                           "rows": [[i, *c] for i, c in enumerate(cards) if c[1] == si]})
    # price history: master file grows by one column per day; per-set slices are served
    hp = os.path.join(ROOT, "history", key + ".json")
    hist = json.load(open(hp, encoding="utf-8")) if os.path.exists(hp) else {"dates": [], "p": {}}
    if meta.get("currency"):
        if TODAY not in hist["dates"]:
            hist["dates"].append(TODAY)
        di = hist["dates"].index(TODAY)
        for c, k in zip(cards, keys):
            if c[6] is None:
                continue
            arr = hist["p"].setdefault(k, [])
            arr.extend([None] * (di + 1 - len(arr)))
            arr[di] = c[6]
        dump(hp, hist)
        per = {}
        for c, k in zip(cards, keys):
            if k in hist["p"]:
                per.setdefault(c[1] % HIST_BUCKETS, {})[k] = hist["p"][k]
        for b_i, p in per.items():
            dump(os.path.join(out, "hist", f"{b_i}.json"), {"dates": hist["dates"], "p": p})
    print(f"  {title}: {len(sets)} sets, {len(cards)} printings, catalogue {size / 1e6:.1f} MB")
    return {"key": key, "game": title, "sets": len(sets), "cards": len(cards), "built": TODAY, "source": meta["source"], "currency": meta.get("currency")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=os.path.join(ROOT, ".cache"))
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("games", nargs="*", default=list(GAMES))
    a = ap.parse_args()
    idx_path = os.path.join(OUT, "index.json")
    index = {g["key"]: g for g in (json.load(open(idx_path)) if os.path.exists(idx_path) else [])}
    for key in a.games:
        title, fn = GAMES[key]
        print(title)
        index[key] = write(key, title, *fn(a.cache, a.offline))
    with open(idx_path, "w", encoding="utf-8") as f:
        json.dump([index[k] for k in GAMES if k in index], f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
