"""Simulate page-routing policies from results already on disk.

Uses data/routes.jsonl (route_pages.py) for the router's view of each page, and each
system's judged results: results/<system>/scores (reference-based judge) for the main
set, data/realdocs/*/judge.* (reference-free, two judges averaged) for real handwritten
pages. Prints quality and cost for "everything on one model" and for routing hard
pages to a strong model and easy pages to a cheap one.

  python3 -I eval/translation/simulate_routing.py
"""
import json, os, glob, itertools, collections

HERE = os.path.dirname(os.path.abspath(__file__))
FX = 86
SYSTEMS = ['routed', 'haiku55-vision', 'sonnet55-vision-med', 'sonnet55-vision', 'sonnet55-vision-flag', 'opus55-vision-med', 'opus55-vision']
STRONG = ['opus55-vision-med', 'opus55-vision', 'opus55-vision-med-flag']  # opus55-vision-med-flag was run on hard pages only
CHEAP = ['sonnet55-vision', 'sonnet55-vision-flag']
JUDGES = ['claude-opus-5-5', 'claude-sonnet-5-5']

s = json.load(open(os.path.join(HERE, 'set.json')))
items = {i['id']: i for i in (s['items'] if isinstance(s, dict) else s)}
routes = collections.defaultdict(list)
for l in open(os.path.join(HERE, 'data', 'routes.jsonl')):
    r = json.loads(l); routes[r['id']].append(r)

def gold_status(i):
    p = os.path.join(HERE, 'gold', f'{i}.json')
    return json.load(open(p))['status']['transcript'] if os.path.exists(p) else None

def metrics(sysname, iid):
    out = json.load(open(os.path.join(HERE, 'results', sysname, 'outputs', f'{iid}.json'))) \
        if os.path.exists(os.path.join(HERE, 'results', sysname, 'outputs', f'{iid}.json')) else None
    if out is None:
        return None
    cost = out.get('usd', 0) * FX
    if items[iid]['category'] == 'real-handwritten':
        js = [os.path.join(HERE, 'data', 'realdocs', iid, f'judge.{sysname}.{j}.json') for j in JUDGES]
        js = [json.load(open(p)) for p in js if os.path.exists(p)]
        if not js:
            return None
        us, sc, fc = [], [], []
        for j in js:
            if j.get('failed'):
                us.append(0); sc.append(5); fc.append(0); continue
            us.append(1 if j['usable'] else 0)
            sc.append(sum(1 for e in j['errors'] if e['severity'] == 'critical' and not e['flagged'])
                      + sum(1 for f in j['facts'] if f['verdict'] == 'wrong' and not f['flagged']))
            fc.append(sum(f['verdict'] == 'correct' for f in j['facts']) / max(1, len(j['facts'])))
        return dict(usable=sum(us) / len(us), silent=sum(sc) / len(sc), cost=cost, ok=out['ok'])
    sp = os.path.join(HERE, 'results', sysname, 'scores', f'{iid}.json')
    if not os.path.exists(sp):
        return None
    sc = json.load(open(sp))
    j = sc.get('judged')
    if not out['ok']:
        return dict(usable=0, silent=5, cost=cost, ok=False)
    if not j:
        return None
    return dict(usable=1 if j['usable_for_filing'] else 0,
                silent=sum(1 for e in j['errors'] if e['severity'] == 'critical' and not e['flagged']),
                cost=cost, ok=True)

def hard(iid, rule):
    return any(rule(r) for r in routes[iid])

RULES = {
    'handwriting partial/mostly': lambda r: r['handwriting'] in ('partial', 'mostly'),
    '+ photo/degraded/not-good': lambda r: r['handwriting'] in ('partial', 'mostly') or r['image'] in ('photo', 'degraded') or r['legibility'] != 'good',
}

ids = [i for i, it in items.items()
       if routes.get(i) and (it['category'] != 'real-handwritten' or gold_status(i) == 'verified')
       and all(metrics(s_, i) for s_ in SYSTEMS)
       and (not hard(i, RULES['+ photo/degraded/not-good']) or all(metrics(s_, i) for s_ in STRONG))]
pages = sum(items[i]['pages'] for i in ids)
print(f'{len(ids)} items, {pages} pages with results from every system\n')

def row(name, pick):
    u = sc = c = 0
    for i in ids:
        m = metrics(pick(i), i); u += m['usable']; sc += m['silent']; c += m['cost']
    return [name, f'{u:.1f}/{len(ids)}', f'{sc:.1f}', f'{c / pages:.2f}']

rows = [['policy', 'usable', 'silent critical errors', '₹/page']]
for s_ in SYSTEMS:
    rows.append(row(f'all {s_}', lambda i, s_=s_: s_))
for rname, rule in list(RULES.items())[1:]:
    nh = sum(items[i]['pages'] for i in ids if hard(i, rule))
    for cheap, strong in itertools.product(CHEAP, STRONG):
        rows.append(row(f'{cheap} -> {strong} if {rname} ({nh} hard pages)',
                        lambda i, c_=cheap, s_=strong, r_=rule: s_ if hard(i, r_) else c_))
w = [max(len(r[k]) for r in rows) for k in range(4)]
for r in rows:
    print('  '.join(x.ljust(w[k]) for k, x in enumerate(r)))

print('\nby page type (easy = no handwriting, clean image, good legibility):')
rule = RULES['+ photo/degraded/not-good']
for label, sel in [('easy', lambda i: not hard(i, rule)), ('hard', lambda i: hard(i, rule))]:
    sub = [i for i in ids if sel(i)]
    pg = sum(items[i]['pages'] for i in sub)
    for s_ in SYSTEMS + (['opus55-vision-med-flag'] if label == 'hard' else []):
        ms = [metrics(s_, i) for i in sub]
        print(f'  {label:4} {s_:20} usable {sum(m["usable"] for m in ms):.1f}/{len(sub)}  silent crit {sum(m["silent"] for m in ms):.1f}  ₹/page {sum(m["cost"] for m in ms) / pg:.2f}')
