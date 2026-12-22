"""Find scanned (image-only) High Court PDFs that could go into the translation test set.

Step 1 of building eval/translation. The public HC dataset (s3://indian-high-court-
judgments, CC-BY-4.0) is ~96% born-digital English, so handwritten or Indian-language
scans are rare and have to be fished for. This samples random files from the courts
and years most likely to hold them, keeps the ones with no usable text layer, and
renders a preview of their first pages for the classifier (classify_candidates.py).

Usage:
  python3 -I eval/translation/source_hc_scans.py --per-folder 40 --out <dir>

Writes <out>/candidates.jsonl (one line per scanned PDF found) and
<out>/pdf/<file>.pdf + <out>/preview/<file>_p<N>.jpg.
"""

import argparse
import concurrent.futures as cf
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '..', 'pipeline'))

import fitz  # noqa: E402
import hc_source as h  # noqa: E402

# Courts whose records most often include Hindi or regional-language material.
COURTS = [
    '9_13',   # Allahabad
    '23_23',  # Madhya Pradesh
    '8_9',    # Rajasthan
    '10_8',   # Patna
    '22_18',  # Chhattisgarh
    '20_7',   # Jharkhand
    '5_15',   # Uttarakhand
    '2_5',    # Himachal Pradesh
    '24_17',  # Gujarat
    '27_1',   # Bombay
    '19_16',  # Calcutta
    '21_11',  # Orissa
    '33_10',  # Madras
    '1_12',   # Jammu & Kashmir
    '18_6',   # Gauhati
]

MIN_IMAGE_COVERAGE = 0.6       # share of the page area covered by images
PREVIEW_PAGES = 3
PREVIEW_DPI = 110


def folders(keys):
    out = []
    for key, _ in keys:
        m = h._FOLDER.search(key)
        if m and m[2] in COURTS:
            out.append((key, int(m[1]), m[2], m[3]))
    return out


def _image_coverage(page):
    area = abs(page.rect)
    if not area:
        return 0.0
    covered = 0.0
    for info in page.get_image_info():
        covered += abs(fitz.Rect(info['bbox']) & page.rect)
    return min(1.0, covered / area)


def inspect(item, out_dir):
    year, court, bench, name = item
    try:
        data = h.download_pdf(year, court, bench, name)
        doc = fitz.open(stream=data, filetype='pdf')
    except Exception:
        return None
    pages = doc.page_count
    if pages == 0 or pages > 60:
        return None
    chars = sum(len(p.get_text().strip()) for p in doc)
    # A scan is a page that is one big picture. Many HC scans carry an upstream
    # OCR text layer on top, so text length alone would wrongly call them digital.
    scan_pages = sum(_image_coverage(p) >= MIN_IMAGE_COVERAGE for p in doc)
    if scan_pages < max(1, pages // 2):
        return None
    stem = name[:-4]
    with open(os.path.join(out_dir, 'pdf', name), 'wb') as f:
        f.write(data)
    previews = []
    for i in range(min(PREVIEW_PAGES, pages)):
        pix = doc[i].get_pixmap(dpi=PREVIEW_DPI)
        p = os.path.join(out_dir, 'preview', f'{stem}_p{i + 1}.jpg')
        pix.save(p, jpg_quality=70)
        previews.append(os.path.relpath(p, out_dir))
    return {'file': name, 'folder_year': year, 'court': court, 'bench': bench,
            'court_name': h.COURT_NAMES.get(court, court) if hasattr(h, 'COURT_NAMES') else court,
            'pages': pages, 'scan_pages': scan_pages, 'text_chars': chars, 'previews': previews,
            'url': h.pdf_url(year, court, bench, name)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--per-folder', type=int, default=40)
    ap.add_argument('--folders-per-court', type=int, default=6)
    ap.add_argument('--max-year', type=int, default=2016,
                    help='older folders hold more scans')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--workers', type=int, default=24)
    ap.add_argument('--courts', help='comma-separated court keys; default: all in COURTS')
    a = ap.parse_args()
    rnd = random.Random(a.seed)
    os.makedirs(os.path.join(a.out, 'pdf'), exist_ok=True)
    os.makedirs(os.path.join(a.out, 'preview'), exist_ok=True)

    all_folders = folders(h.list_index_files())
    chosen = []
    courts = a.courts.split(',') if a.courts else COURTS
    seen = set()
    cand_path = os.path.join(a.out, 'candidates.jsonl')
    if os.path.exists(cand_path):
        seen = {json.loads(l)['file'] for l in open(cand_path)}
    for court in courts:
        fs = [f for f in all_folders if f[2] == court and f[1] <= a.max_year]
        if court not in COURTS:
            print('note: court not in default list', court)
        rnd.shuffle(fs)
        chosen += fs[:a.folders_per_court]
    print(f'{len(chosen)} folders chosen', flush=True)

    items = []
    for key, year, court, bench in chosen:
        try:
            j = json.loads(h._get(h.BASE_URL + key))
        except Exception as e:
            print('index failed', key, e, flush=True)
            continue
        files = [f for p in j.get('parts', []) for f in p.get('files', []) if f.lower().endswith('.pdf')]
        rnd.shuffle(files)
        items += [(year, court, bench, f) for f in files[:a.per_folder] if f not in seen]
    print(f'{len(items)} PDFs to inspect', flush=True)

    found = 0
    with open(os.path.join(a.out, 'candidates.jsonl'), 'a') as out, \
            cf.ThreadPoolExecutor(a.workers) as ex:
        for n, r in enumerate(ex.map(lambda it: inspect(it, a.out), items), 1):
            if r:
                out.write(json.dumps(r, ensure_ascii=False) + '\n')
                out.flush()
                found += 1
            if n % 200 == 0:
                print(f'{n}/{len(items)} inspected, {found} scans', flush=True)
    print(f'done: {found} scanned PDFs of {len(items)}', flush=True)


if __name__ == '__main__':
    main()
