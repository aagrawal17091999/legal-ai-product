"""Label every page of the scanned HC candidates: script, handwriting, document type.

Step 2 of building eval/translation. source_hc_scans.py finds scanned PDFs; most of
them are typed English. This looks at each page (low resolution is enough to tell
handwriting from type and Devanagari from Latin) with Claude Haiku 5.5 and writes
one label per page, so the set can be picked by category instead of by eye.

Usage:
  python3 -I eval/translation/classify_candidates.py --dir eval/translation/data/hc

Reads <dir>/candidates.jsonl and <dir>/pdf/, writes <dir>/page_labels.jsonl.
Already-labelled (file, page) pairs are skipped, so it can be re-run.
"""

import argparse
import base64
import concurrent.futures as cf
import json
import os
import sys

import fitz

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))

MODEL = 'claude-haiku-5-5'
DPI = 80
MAX_PAGES_PER_DOC = 40

PROMPT = """You are labelling a scanned page from an Indian court record for a test set.
Look at the page and answer with ONLY a JSON object:
{"scripts": [<scripts with real text on the page, e.g. "Latin","Devanagari","Gujarati","Bengali","Gurmukhi","Odia","Tamil","Telugu","Kannada","Malayalam","Urdu">],
 "main_language": "<language of most of the body text, e.g. English, Hindi, Marathi>",
 "handwriting": "none" | "annotations" | "partial" | "mostly",
 "kind": "<one of: judgment, order_sheet, fir, statement, deposition, application, form, notice, letter, certificate, map, table, cover, blank, other>",
 "legibility": "good" | "fair" | "poor",
 "blank": true|false}
"handwriting": "annotations" = only signatures, stamps, margin notes or ticks; "partial" = some body text is handwritten; "mostly" = the body text is handwritten."""


def load_env():
    if os.environ.get('ANTHROPIC_API_KEY'):
        return
    try:
        for line in open(os.path.join(ROOT, '.env.local')):
            if line.startswith('ANTHROPIC_API_KEY='):
                os.environ['ANTHROPIC_API_KEY'] = line.split('=', 1)[1].strip()
    except OSError:
        pass


def label(client, file, page_no, png):
    msg = client.messages.create(
        model=MODEL, max_tokens=2000,
        output_config={'effort': 'low'},
        messages=[{'role': 'user', 'content': [
            {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png',
                                          'data': base64.b64encode(png).decode()}},
            {'type': 'text', 'text': PROMPT}]}])
    txt = ''.join(b.text for b in msg.content if b.type == 'text').strip()
    s, e = txt.find('{'), txt.rfind('}')
    try:
        out = json.loads(txt[s:e + 1])
    except Exception:
        out = {'error': txt[:200]}
    out.update({'file': file, 'page': page_no,
                'usage': [msg.usage.input_tokens, msg.usage.output_tokens]})
    return out


def main():
    import anthropic
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', required=True)
    ap.add_argument('--workers', type=int, default=8)
    a = ap.parse_args()
    load_env()
    client = anthropic.Anthropic()

    out_path = os.path.join(a.dir, 'page_labels.jsonl')
    done = set()
    if os.path.exists(out_path):
        for line in open(out_path):
            r = json.loads(line)
            if 'error' not in r:
                done.add((r['file'], r['page']))

    jobs = []
    for line in open(os.path.join(a.dir, 'candidates.jsonl')):
        c = json.loads(line)
        doc = fitz.open(os.path.join(a.dir, 'pdf', c['file']))
        for i in range(min(doc.page_count, MAX_PAGES_PER_DOC)):
            if (c['file'], i + 1) in done:
                continue
            png = doc[i].get_pixmap(dpi=DPI, colorspace=fitz.csGRAY).tobytes('png')
            jobs.append((c['file'], i + 1, png))
    print(f'{len(jobs)} pages to label', flush=True)

    tin = tout = 0
    with open(out_path, 'a') as out, cf.ThreadPoolExecutor(a.workers) as ex:
        futs = [ex.submit(label, client, *j) for j in jobs]
        for n, f in enumerate(cf.as_completed(futs), 1):
            try:
                r = f.result()
            except Exception as e:  # keep going; a re-run picks the page up again
                print('label failed:', e, file=sys.stderr)
                continue
            tin += r['usage'][0]
            tout += r['usage'][1]
            out.write(json.dumps(r, ensure_ascii=False) + '\n')
            out.flush()
            if n % 100 == 0:
                print(f'{n}/{len(jobs)} labelled', flush=True)
    cost = tin / 1e6 * 0.10 + tout / 1e6 * 0.50
    print(f'done. tokens in={tin} out={tout} ~${cost:.2f}', flush=True)


if __name__ == '__main__':
    main()
