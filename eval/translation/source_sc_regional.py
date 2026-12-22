"""Pick Supreme Court judgments that exist both in an Indian language and in English.

Step 1b of building eval/translation. The Supreme Court publishes official
translations of its reported judgments (SUVAS) into Hindi and regional languages.
s3://indian-supreme-court-judgments (CC-BY-4.0) stores them next to the English
original under the same SCR key:

  data/pdf/year=Y/regional/<Y>_<vol>_<start>_<end>_<LANG>.pdf
  data/pdf/year=Y/english/<Y>_<vol>_<start>_<end>_EN.pdf

That pairing is the point: the English original is a human-quality reference for
any Indian-language -> English translation we produce. The regional PDFs' text
layers are unusable (legacy font encodings, OCR garbage), so the transcription
reference still has to be checked by a person; the translation reference does not.

Usage:
  python3 -I eval/translation/source_sc_regional.py --out <dir> [--per-lang 4]

Writes <out>/pairs.jsonl and <out>/pdf/{regional,english}/*.pdf.
"""

import argparse
import json
import os
import random
import urllib.request

BUCKET = 'https://indian-supreme-court-judgments.s3.ap-south-1.amazonaws.com/'
YEARS = range(2018, 2026)
# Language code in the filename -> name. Ordered by how often users are likely to
# upload them; per-language counts below follow the same priority.
LANGS = {
    'HIN': 'Hindi', 'MAR': 'Marathi', 'GUJ': 'Gujarati', 'BEN': 'Bengali',
    'TAM': 'Tamil', 'TEL': 'Telugu', 'KAN': 'Kannada', 'MAL': 'Malayalam',
    'ORI': 'Odia', 'PUN': 'Punjabi', 'URD': 'Urdu',
}
MAX_REGIONAL_PAGES = 8


def get(url, timeout=120):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read()


def index(year, kind):
    j = json.loads(get(f'{BUCKET}data/tar/year={year}/{kind}/{kind}.index.json'))
    return [f for p in j.get('parts', []) for f in p.get('files', [])]


def main():
    import fitz
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--per-lang', type=int, default=4)
    ap.add_argument('--hindi', type=int, default=8, help='Hindi gets more: most uploads are Hindi')
    ap.add_argument('--seed', type=int, default=11)
    a = ap.parse_args()
    rnd = random.Random(a.seed)
    for sub in ('pdf/regional', 'pdf/english'):
        os.makedirs(os.path.join(a.out, sub), exist_ok=True)

    by_lang = {k: [] for k in LANGS}
    for y in YEARS:
        try:
            en = set(index(y, 'english'))
            reg = index(y, 'regional')
        except Exception as e:
            print('skip year', y, e)
            continue
        for f in reg:
            stem, lang = f[:-4].rsplit('_', 1)
            if lang in by_lang and f'{stem}_EN.pdf' in en:
                by_lang[lang].append((y, stem, lang))

    out = open(os.path.join(a.out, 'pairs.jsonl'), 'w')
    for lang, items in by_lang.items():
        want = a.hindi if lang == 'HIN' else a.per_lang
        rnd.shuffle(items)
        got = 0
        for y, stem, _ in items:
            if got >= want:
                break
            reg_name, en_name = f'{stem}_{lang}.pdf', f'{stem}_EN.pdf'
            try:
                reg = get(f'{BUCKET}data/pdf/year={y}/regional/{reg_name}')
                doc = fitz.open(stream=reg, filetype='pdf')
                if doc.page_count > MAX_REGIONAL_PAGES:
                    continue
                en = get(f'{BUCKET}data/pdf/year={y}/english/{en_name}')
            except Exception as e:
                print('fetch failed', reg_name, e)
                continue
            scanned = sum(len(p.get_images()) > 0 and len(p.get_text().strip()) < 50 for p in doc)
            has_ocr_layer = all(len(p.get_images()) > 0 for p in doc)
            open(os.path.join(a.out, 'pdf/regional', reg_name), 'wb').write(reg)
            open(os.path.join(a.out, 'pdf/english', en_name), 'wb').write(en)
            out.write(json.dumps({
                'year': y, 'key': stem, 'lang': lang, 'language': LANGS[lang],
                'regional_pdf': f'pdf/regional/{reg_name}', 'english_pdf': f'pdf/english/{en_name}',
                'pages': doc.page_count, 'image_pages': scanned, 'scan_like': has_ocr_layer,
            }, ensure_ascii=False) + '\n')
            got += 1
        print(f'{lang}: {got}/{want} (pool {len(items)})', flush=True)


if __name__ == '__main__':
    main()
