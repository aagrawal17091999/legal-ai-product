"""Assemble the translation test set from the sourced material.

Step 3 of building eval/translation. Reads what the sourcing scripts fetched and
writes, for every chosen item:

  data/items/<id>/source.pdf    exactly what a user would upload (scan, photo or PDF)
  data/items/<id>/p<N>.png      each page rendered for the vision models and the reviewer
  data/items/<id>/ref.<lang>.txt reference translation, when one exists upstream

and the manifest eval/translation/set.json (committed). Gold transcriptions and
translations that a person has to check live in eval/translation/gold/ and are
created by the harness's `draft` step, not here.

Categories (why each is in the set):
  typed-digital    born-digital Indian-language PDF (SC official translation)
  typed-scan       a typed Indian-language page that was scanned
  photo            a typed page photographed on a phone (simulated: skew, blur,
                   uneven light, JPEG); most user uploads are phone photos
  form-handwritten pre-printed Hindi court form with handwritten entries
  handwritten      handwritten Indian-language page (ICDAR 2024 PLHWTR; not legal)
  english-scan     scanned English record, for the English -> Hindi direction

Re-running is safe: it rebuilds data/items/ and set.json from the same seeds.
"""

import io
import json
import os
import random
import re
import shutil

import fitz

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
ITEMS = os.path.join(DATA, 'items')

RENDER_DPI = 300
MAX_LONG_EDGE = 3600  # px; the high-res Claude tier reads up to 2576, tiles need more

# SC pairs chosen by hand from data/sc/pairs.jsonl: short (<= 7 pages), and the
# regional file covers the whole judgment (page ratio near 1), so the English
# original is a faithful reference for the whole document.
SC_PICKS = {
    'HIN': ['2022_6_1148_1150', '2019_5_1163_1168'],
    'MAR': ['2023_3_673_675'],
    'GUJ': ['2022_7_596_599'],
    'BEN': ['2021_9_602_606'],
    'TAM': ['2022_1_807_812'],
    'TEL': ['2023_1_783_786'],
    'KAN': ['2019_6_938_940'],
    'MAL': ['2021_9_23_28'],
    'ORI': ['2019_2_1084_1088'],
    'PUN': ['2020_3_970_974'],
    'URD': ['2023_5_639_643'],
}
# Scanned SC Hindi translations (the PDF is page images).
SC_SCAN_PICKS = ['2018_2_548_552', '2022_6_1143_1147']
# Digital Hindi pages to turn into simulated phone photos.
PHOTO_PICKS = ['2022_6_1148_1150', '2019_5_1163_1168']
# English originals used as sources for English -> Hindi; the reference is the
# verified transcript of the matching Hindi item.
EN_TO_HI_PICKS = ['2022_6_1148_1150']

LANG_NAMES = {
    'HIN': 'Hindi', 'MAR': 'Marathi', 'GUJ': 'Gujarati', 'BEN': 'Bengali', 'TAM': 'Tamil',
    'TEL': 'Telugu', 'KAN': 'Kannada', 'MAL': 'Malayalam', 'ORI': 'Odia', 'PUN': 'Punjabi',
    'URD': 'Urdu',
}
SC_URL = 'https://indian-supreme-court-judgments.s3.ap-south-1.amazonaws.com/data/pdf/year={y}/{kind}/{name}'


def render(page):
    zoom = RENDER_DPI / 72
    w, h = page.rect.width * zoom, page.rect.height * zoom
    if max(w, h) > MAX_LONG_EDGE:
        zoom *= MAX_LONG_EDGE / max(w, h)
    return page.get_pixmap(matrix=fitz.Matrix(zoom, zoom))


def write_item_pdf_pages(item_dir, pdf_bytes):
    """Copy the source PDF and render each page to PNG. Returns page count."""
    os.makedirs(item_dir, exist_ok=True)
    open(os.path.join(item_dir, 'source.pdf'), 'wb').write(pdf_bytes)
    doc = fitz.open(stream=pdf_bytes, filetype='pdf')
    for i, page in enumerate(doc):
        render(page).save(os.path.join(item_dir, f'p{i + 1}.png'))
    return doc.page_count


def images_to_pdf(paths):
    out = fitz.open()
    for p in paths:
        out.insert_pdf(fitz.open('pdf', fitz.open(p).convert_to_pdf()))
    return out.tobytes()


# English SCR pages carry margin letters (A-H on their own lines), page numbers and
# the reporter's running head. They are layout, not judgment text.
_NOISE = re.compile(r'^\s*(?:[A-H]|\d{1,4}|\[\d{4}\]\s*\d+\s*S\.C\.R\.?.*|SUPREME COURT REPORTS.*|.*\[\d{4}\]\s*\d+\s*S\.C\.R\.?)\s*$')


def english_reference(pdf_path):
    doc = fitz.open(pdf_path)
    lines = []
    for page in doc:
        for line in page.get_text().splitlines():
            if not _NOISE.match(line):
                lines.append(line.rstrip())
    text = '\n'.join(lines)
    return re.sub(r'\n{3,}', '\n\n', text).strip() + '\n'


def simulate_photo(png_path, seed):
    """A phone photo of a printed page: small skew, perspective, uneven light, blur, JPEG."""
    from PIL import Image, ImageFilter, ImageEnhance
    rnd = random.Random(seed)
    img = Image.open(png_path).convert('RGB')
    w, h = img.size
    img = img.resize((int(w * 0.6), int(h * 0.6)), Image.BILINEAR)
    w, h = img.size
    img = img.rotate(rnd.uniform(-2.5, 2.5), resample=Image.BICUBIC, expand=True, fillcolor=(90, 85, 80))
    # Uneven light: darken one side with a horizontal gradient.
    grad = Image.linear_gradient('L').rotate(rnd.choice([90, -90]), expand=True).resize(img.size)
    shade = Image.new('RGB', img.size, (40, 35, 30))
    img = Image.composite(img, shade, grad.point(lambda v: 150 + v * 105 // 255))
    img = ImageEnhance.Contrast(img).enhance(0.85)
    img = img.filter(ImageFilter.GaussianBlur(0.9))
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=62)
    return buf.getvalue()


def load_jsonl(path):
    return [json.loads(l) for l in open(path)] if os.path.exists(path) else []


def main():
    if os.path.exists(ITEMS):
        shutil.rmtree(ITEMS)
    os.makedirs(ITEMS)
    items = []
    pairs = {(p['key'], p['lang']): p for p in load_jsonl(os.path.join(DATA, 'sc', 'pairs.jsonl'))}

    def sc_item(key, lang, category, item_id):
        p = pairs[(key, lang)]
        d = os.path.join(ITEMS, item_id)
        pdf = open(os.path.join(DATA, 'sc', p['regional_pdf']), 'rb').read()
        n = write_item_pdf_pages(d, pdf)
        open(os.path.join(d, 'ref.en.txt'), 'w').write(
            english_reference(os.path.join(DATA, 'sc', p['english_pdf'])))
        return {
            'id': item_id, 'category': category,
            'source_language': LANG_NAMES[lang], 'target_language': 'English',
            'pages': n, 'source': 'source.pdf',
            'reference_translation': 'ref.en.txt',
            'reference_kind': 'official',  # Supreme Court's own English original
            'origin': {
                'dataset': 'indian-supreme-court-judgments (CC-BY-4.0)',
                'urls': [SC_URL.format(y=p['year'], kind='regional', name=os.path.basename(p['regional_pdf'])),
                         SC_URL.format(y=p['year'], kind='english', name=os.path.basename(p['english_pdf']))],
            },
        }

    for lang, keys in SC_PICKS.items():
        for key in keys:
            if (key, lang) in pairs:
                items.append(sc_item(key, lang, 'typed-digital', f'sc-{lang.lower()}-{key}'))
    for key in SC_SCAN_PICKS:
        if (key, 'HIN') in pairs:
            items.append(sc_item(key, 'HIN', 'typed-scan', f'sc-hin-scan-{key}'))

    # Simulated phone photos of digital Hindi pages: first two pages only.
    for n, key in enumerate(PHOTO_PICKS):
        src_id = f'sc-hin-{key}'
        src_dir = os.path.join(ITEMS, src_id)
        if not os.path.isdir(src_dir):
            continue
        item_id = f'photo-hin-{key}'
        d = os.path.join(ITEMS, item_id)
        os.makedirs(d)
        jpgs = []
        for i in (1, 2):
            png = os.path.join(src_dir, f'p{i}.png')
            if not os.path.exists(png):
                continue
            jpg = os.path.join(d, f'photo{i}.jpg')
            open(jpg, 'wb').write(simulate_photo(png, seed=100 * n + i))
            jpgs.append(jpg)
        write_item_pdf_pages(d, images_to_pdf(jpgs))
        items.append({
            'id': item_id, 'category': 'photo', 'source_language': 'Hindi',
            'target_language': 'English', 'pages': len(jpgs), 'source': 'source.pdf',
            # Only the first pages were photographed, so the whole-judgment English
            # original is NOT a page-aligned reference. The gold translation is
            # drafted and checked like the handwritten items.
            'reference_translation': None, 'reference_kind': 'gold',
            'derived_from': src_id,
            'origin': {'dataset': 'simulated from ' + src_id},
        })

    for key in EN_TO_HI_PICKS:
        p = pairs.get((key, 'HIN'))
        if not p:
            continue
        item_id = f'sc-en-{key}'
        d = os.path.join(ITEMS, item_id)
        pdf = open(os.path.join(DATA, 'sc', p['english_pdf']), 'rb').read()
        n = write_item_pdf_pages(d, pdf)
        items.append({
            'id': item_id, 'category': 'typed-digital', 'source_language': 'English',
            'target_language': 'Hindi', 'pages': n, 'source': 'source.pdf',
            # The Supreme Court's Hindi version; its text layer is unusable, so the
            # reference is the verified transcript of that item.
            'reference_translation': None, 'reference_kind': 'transcript-of',
            'reference_item': f'sc-hin-{key}',
            'origin': {'dataset': 'indian-supreme-court-judgments (CC-BY-4.0)',
                       'urls': [SC_URL.format(y=p['year'], kind='english', name=os.path.basename(p['english_pdf']))]},
        })

    items += hc_items()
    items += icdar_items()
    items += web_items()

    manifest = {
        'version': 1,
        'note': 'Built by build_set.py. Page images and sources are in data/items/<id>/ (gitignored, rebuilt from public sources).',
        'items': items,
    }
    json.dump(manifest, open(os.path.join(HERE, 'set.json'), 'w'), ensure_ascii=False, indent=2)
    by_cat = {}
    for it in items:
        by_cat.setdefault(it['category'], []).append(it['pages'])
    for c, ps in by_cat.items():
        print(f'{c:18} {len(ps):3} items {sum(ps):4} pages')
    print(f'total {len(items)} items, {sum(i["pages"] for i in items)} pages')


# ---------------------------------------------------------------------------
# High Court scans (pages labelled by classify_candidates.py)
# ---------------------------------------------------------------------------

HC_MAX_FORM_ITEMS = 6
HC_MAX_ENGLISH_ITEMS = 2
HC_MAX_HINDI_SCAN_ITEMS = 4


def previous_hc_picks():
    """(file, pages, category) of HC items in the current set.json, so a rebuild with
    more labelled pages keeps every item that already has gold and results."""
    path = os.path.join(HERE, 'set.json')
    if not os.path.exists(path):
        return []
    out = []
    for it in json.load(open(path))['items']:
        if it['id'].startswith('hc-'):
            url = it['origin']['urls'][0]
            out.append((url.rsplit('/', 1)[-1], it['origin']['source_pages'], it['category'],
                        it['source_language'], it['target_language']))
    return out


def hc_items():
    hc = os.path.join(DATA, 'hc')
    labels = [l for l in load_jsonl(os.path.join(hc, 'page_labels.jsonl')) if 'error' not in l]
    cands = {c['file']: c for c in load_jsonl(os.path.join(hc, 'candidates.jsonl'))}
    out = []
    seen = set()

    def make(file, pages, category, src_lang, tgt_lang):
        c = cands[file]
        doc = fitz.open(os.path.join(hc, 'pdf', file))
        sub = fitz.open()
        for p in pages:
            sub.insert_pdf(doc, from_page=p - 1, to_page=p - 1)
        item_id = f'hc-{category}-{file[:-4]}-p{"-".join(map(str, pages))}'
        n = write_item_pdf_pages(os.path.join(ITEMS, item_id), sub.tobytes())
        return {
            'id': item_id, 'category': category, 'source_language': src_lang,
            'target_language': tgt_lang, 'pages': n, 'source': 'source.pdf',
            'reference_translation': None, 'reference_kind': 'gold',
            'origin': {'dataset': 'indian-high-court-judgments (CC-BY-4.0)', 'urls': [c['url']],
                       'source_pages': pages},
        }

    for file, pages, category, src, tgt in previous_hc_picks():
        if file in cands:
            seen.add(file)
            out.append(make(file, pages, category, src, tgt))

    def count(cat):
        return len([o for o in out if o['category'] == cat])

    # Pre-printed Hindi forms filled in by hand, legible enough to be checkable.
    forms = [l for l in labels
             if l.get('handwriting') in ('partial', 'mostly')
             and l.get('legibility') in ('good', 'fair') and not l.get('blank')]
    forms.sort(key=lambda l: (l.get('main_language') == 'English', l['file'], l['page']))
    for l in forms:
        if count('form-handwritten') >= HC_MAX_FORM_ITEMS:
            break
        if l['file'] in seen:
            continue
        seen.add(l['file'])
        src = l.get('main_language') or 'English'
        # The handwriting on these forms is usually English under Hindi print;
        # translating into Hindi exercises both scripts.
        tgt = 'Hindi' if src == 'English' else 'English'
        out.append(make(l['file'], [l['page']], 'form-handwritten', src, tgt))

    # Typed Hindi pages that were really scanned (not born digital).
    hindi = [l for l in labels if l.get('main_language') == 'Hindi' and l.get('handwriting') in ('none', 'annotations')
             and l.get('legibility') in ('good', 'fair') and not l.get('blank') and l['file'] not in seen]
    hindi.sort(key=lambda l: (l['file'], l['page']))
    for l in hindi:
        if count('typed-scan') >= HC_MAX_HINDI_SCAN_ITEMS:
            break
        if l['file'] in seen:
            continue
        seen.add(l['file'])
        out.append(make(l['file'], [l['page']], 'typed-scan', 'Hindi', 'English'))

    # Typed English scans for English -> Hindi.
    eng = [l for l in labels if l.get('main_language') == 'English' and l.get('handwriting') in ('none', 'annotations')
           and l.get('kind') in ('judgment', 'application') and l.get('legibility') in ('good', 'fair')
           and l['file'] not in seen]
    eng.sort(key=lambda l: (l['file'], l['page']))
    random.Random(5).shuffle(eng)
    for l in eng:
        if count('english-scan') >= HC_MAX_ENGLISH_ITEMS:
            break
        if l['file'] in seen:
            continue
        seen.add(l['file'])
        out.append(make(l['file'], [l['page']], 'english-scan', 'English', 'Hindi'))
    return out


# ---------------------------------------------------------------------------
# ICDAR 2024 PLHWTR handwritten pages (reading has an upstream transcript)
# ---------------------------------------------------------------------------

ICDAR_PER_LANG = {'Hindi': 6, 'Bengali': 2, 'Telugu': 2}


def icdar_items():
    root = os.path.join(DATA, 'icdar')
    out = []
    for lang, k in ICDAR_PER_LANG.items():
        d = os.path.join(root, lang)
        if not os.path.isdir(d):
            continue
        pairs = []
        for dirpath, _, files in os.walk(d):
            for f in files:
                stem, ext = os.path.splitext(f)
                if ext.lower() in ('.jpg', '.jpeg', '.png') and os.path.exists(os.path.join(dirpath, stem + '.txt')):
                    pairs.append((os.path.join(dirpath, f), os.path.join(dirpath, stem + '.txt')))
        pairs.sort()
        random.Random(9).shuffle(pairs)
        for img, txt in pairs[:k]:
            stem = os.path.splitext(os.path.basename(img))[0]
            item_id = f'icdar-{lang.lower()}-{stem}'
            dd = os.path.join(ITEMS, item_id)
            write_item_pdf_pages(dd, images_to_pdf([img]))
            shutil.copy(txt, os.path.join(dd, 'ref.transcript.txt'))
            out.append({
                'id': item_id, 'category': 'handwritten', 'source_language': lang,
                'target_language': 'English', 'pages': 1, 'source': 'source.pdf',
                'reference_translation': None, 'reference_kind': 'gold',
                'reference_transcript': 'ref.transcript.txt',
                'origin': {'dataset': 'ICDAR 2024 HWD, PLHWTR-1.0 training set (IIIT Hyderabad)',
                           'file': os.path.relpath(img, root)},
            })
    return out



# ---------------------------------------------------------------------------
# Real handwritten documents found on the open web (web_picks.json)
# ---------------------------------------------------------------------------
# Police complaints, an agreement and applications in Hindi, Marathi, Urdu, Bengali
# and Tamil, photographed by the people who wrote or received them and posted on news
# sites or social media. Images stay under data/ (gitignored): they name real people,
# so they are for local testing only and are never committed or republished.

def web_items():
    picks_path = os.path.join(HERE, 'web_picks.json')
    raw = os.path.join(DATA, 'web', 'raw')
    if not os.path.exists(picks_path) or not os.path.isdir(raw):
        return []
    out = []
    for p in json.load(open(picks_path)):
        src = os.path.join(raw, p['file'])
        if not os.path.exists(src):
            continue
        stem = os.path.splitext(p['file'])[0]
        item_id = f"web-{p['language'].lower()}-{stem}"
        dd = os.path.join(ITEMS, item_id)
        img = src
        if p.get('crop') or not src.lower().endswith(('.jpg', '.jpeg', '.png')):
            from PIL import Image
            im = Image.open(src).convert('RGB')
            if p.get('crop'):
                im = im.crop(tuple(p['crop']))
            os.makedirs(dd, exist_ok=True)
            img = os.path.join(dd, 'original.jpg')
            im.save(img, quality=95)
        write_item_pdf_pages(dd, images_to_pdf([img]))
        out.append({
            'id': item_id, 'category': 'real-handwritten', 'source_language': p['language'],
            'target_language': 'English', 'pages': 1, 'source': 'source.pdf',
            'reference_translation': None, 'reference_kind': 'gold',
            'origin': {'dataset': 'open web (news and social media posts)',
                       'image_url': p['image_url'], 'page_url': p['page_url']},
        })
    return out


if __name__ == '__main__':
    main()
