"""Collect YGOPRODeck Tournament Meta Decks (TCG) into a searchable snapshot."""
import argparse
import html
import json
import re
import time
from collections import Counter
from datetime import datetime
from pathlib import Path
from urllib.request import urlopen
from urllib.error import HTTPError
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'data/yugioh'
URL = 'https://ygoprodeck.com/api/decks/getDecks.php'
ZONES = ('main', 'extra', 'side')


def download(query, offset):
    params = {'_sft_category': 'Tournament Meta Decks', 'limit': 20, 'offset': offset}
    if query:
        params['name'] = query
    time.sleep(1)
    try:
        with urlopen(URL + '?' + urlencode(params), timeout=45) as response:
            rows = json.load(response)
    except HTTPError as error:
        if error.code == 400 and b'No decks matching your query' in error.read():
            return []
        raise
    if not isinstance(rows, list):
        raise ValueError('Unexpected deck search response')
    return rows


def convert(row, names):
    if row['format'] != 'Tournament Meta Decks' or not row.get('tournamentPlacement') or not row.get('tournamentName'):
        raise ValueError('missing TCG result')
    desc = html.unescape(row['deck_description'])
    date = re.search(r'Tournament: .*?([A-Za-z]+) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})', desc)
    if not date:
        raise ValueError('missing date')
    when = datetime.strptime(' '.join(date.groups()), '%B %d %Y').date().isoformat()
    slug = row['pretty_url']
    if not slug.endswith('-' + str(int(row['deckNum']))) or '/' in slug:
        raise ValueError('bad source')
    deck = dict(date=when, tournament=html.unescape(row['tournamentName']),
                placement=row['tournamentPlacement'], url='https://ygoprodeck.com/deck/' + slug)
    for zone in ZONES:
        ids = [int(i) for i in json.loads(row[zone + '_deck'] or '[]')]
        if any(i not in names for i in ids):
            raise ValueError('unmapped card')
        if not (40 <= len(ids) <= 60 if zone == 'main' else len(ids) <= 15):
            raise ValueError('invalid section size')
        deck[zone] = ids
    if max(Counter(i for z in ZONES for i in deck[z]).values()) > 3:
        raise ValueError('invalid quantity')
    return deck


def build(rows, names, export=None):
    seen, groups, used, skipped = set(), {}, set(), Counter()
    if export:
        export.mkdir(exist_ok=True, parents=True)
    for row in rows:
        try:
            key = int(row['deckNum'])
            if key in seen:
                continue
            deck = convert(row, names)
            name = html.unescape(row['deck_name']).strip()
            if not name:
                raise ValueError('missing name')
        except (ValueError, KeyError, TypeError) as error:
            skipped[str(error)] += 1
            continue
        seen.add(key)
        groups.setdefault(name, []).append(deck)
        for z in ZONES:
            used.update(deck[z])
        if export:
            lines = [v for z, marker in zip(ZONES, ('#main','#extra','!side'))
                     for v in [marker, *map(str, deck[z])]]
            (export / f'{key}.ydk').write_text('\n'.join(lines)+'\n', encoding='utf8')
    archetypes = {}
    for name, lists in sorted(groups.items()):
        lists.sort(key=lambda d: (d['date'], len(d['side']), d['url']), reverse=True)
        aliases = [name.lower(), name.lower()+' deck']
        if name == 'Salamangreat':
            aliases.extend(['salamangrest', 'salad'])
        archetypes[name] = dict(aliases=aliases, deck_count=len(lists), latest_result=lists[0]['date'], lists=lists)
    print(len(seen), 'lists,', len(groups), 'archetypes. Skipped:', skipped)
    return dict(source=URL, format='Tournament Meta Decks (TCG)', deck_count=len(seen),
                cards={i:names[i] for i in sorted(used)}, archetypes=archetypes)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--cache', type=Path, required=True, help='Directory for source responses')
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--pages', type=int, default=10000)
    parser.add_argument('--ydk', type=Path)
    args = parser.parse_args()
    args.cache.mkdir(exist_ok=True, parents=True)
    db = args.cache / 'cards.json'
    if not args.offline:
        with urlopen('https://db.ygoprodeck.com/api/v7/cardinfo.php', timeout=90) as response:
            db.write_bytes(response.read())
        for query in ('Toon', 'Salamangreat', ''):
            for i in range(0, args.pages*20, 20):
                page = download(query, i)
                (args.cache / f'{query}-{i}.json').write_text(json.dumps(page), encoding='utf8')
                if len(page) < 20:
                    break
    catalogue = set(json.loads((DATA / 'cat.json').read_text(encoding='utf8'))['names'])
    cards = json.loads(db.read_bytes())['data']
    names = {int(img['id']):c['name'] for c in cards for img in c.get('card_images', [])}
    names.update({int(c['id']):c['name'] for c in cards})
    rows = (r for p in sorted(args.cache.glob('*-[0-9]*.json')) for r in json.loads(p.read_bytes()))
    result = build(rows, names, args.ydk)
    result['outside_catalogue'] = sorted(set(result['cards'].values()) - catalogue)
    if not result['deck_count']:
        raise SystemExit('No valid decks, preserving existing index')
    def save(path, data):
        path.write_text(json.dumps(data, ensure_ascii=False, separators=(',',':'))+'\n', encoding='utf8')
    save(args.cache / 'ygoprodeck.json', result)
    folder = DATA / 'tops'
    folder.mkdir(exist_ok=True)
    buckets = [{} for _ in range(12)]
    sizes = [0] * len(buckets)
    for name, arch in sorted(result['archetypes'].items(), key=lambda item:-item[1]['deck_count']):
        index = sizes.index(min(sizes))
        buckets[index][name] = arch.pop('lists')
        sizes[index] += arch['deck_count']
        arch['bucket'] = index
    for i, bucket in enumerate(buckets):
        save(folder / f'{i}.json', bucket)
    save(folder / 'index.json', result)


if __name__ == '__main__':
    main()
