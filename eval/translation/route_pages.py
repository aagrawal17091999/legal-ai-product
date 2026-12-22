"""Label every page in set.json the way a production router would, to test routing.

For each page: whether the source PDF page has a usable text layer (free to check),
and a Claude Haiku 5.5 look at a small render: how much is handwritten, what kind of
image it is, how legible. Writes eval/translation/data/routes.jsonl.

  python3 -I eval/translation/route_pages.py
"""
import base64, concurrent.futures as cf, io, json, os, re
import fitz
from PIL import Image
import anthropic

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
OUT = os.path.join(HERE, 'data', 'routes.jsonl')
for l in open(os.path.join(ROOT, '.env.local')):
    if l.startswith('ANTHROPIC_API_KEY='):
        os.environ['ANTHROPIC_API_KEY'] = l.split('=', 1)[1].strip().strip('"')
client = anthropic.Anthropic()

PROMPT = """You are routing a document page to a translation model. Look at this small render and answer with ONLY JSON:
{"handwriting": "none" | "annotations" | "partial" | "mostly",
 "image": "digital" | "clean_scan" | "photo" | "degraded",
 "legibility": "good" | "fair" | "poor"}
handwriting: "annotations" = only signatures, stamps, ticks or short margin notes; "partial" = some body text or form entries are handwritten; "mostly" = the body is handwritten.
image: "digital" = rendered from a digital file, perfectly clean; "clean_scan" = flat scan, straight, even light; "photo" = phone photo (perspective, shadows, background, curvature); "degraded" = faint, blurred, stained, very low resolution or skewed."""

def text_layer_ok(pdf, i):
    t = pdf[i].get_text()
    letters = re.findall(r'[\w]', t)
    if len(letters) < 200:
        return False
    # Legacy-font Indic PDFs extract as Latin gibberish; count real words.
    words = re.findall(r'[A-Za-z]{3,}|[\u0900-\u0DFF\u0600-\u06FF]{2,}', t)
    return len(words) > 40

def label(task):
    item, i, png = task
    im = Image.open(png).convert('L'); im.thumbnail((1000, 1000))
    b = io.BytesIO(); im.save(b, 'JPEG', quality=80)
    m = client.messages.create(model='claude-haiku-5-5', max_tokens=1000, output_config={'effort': 'low'},
        messages=[{'role': 'user', 'content': [
            {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/jpeg', 'data': base64.b64encode(b.getvalue()).decode()}},
            {'type': 'text', 'text': PROMPT}]}])
    t = ''.join(x.text for x in m.content if x.type == 'text')
    j = json.loads(t[t.find('{'):t.rfind('}') + 1])
    pdf = fitz.open(os.path.join(HERE, 'data', 'items', item['id'], item['source']))
    j.update(id=item['id'], category=item['category'], page=i + 1,
             text_layer=text_layer_ok(pdf, i) if i < len(pdf) else False,
             usage=[m.usage.input_tokens, m.usage.output_tokens])
    return j

def main():
    s = json.load(open(os.path.join(HERE, 'set.json')))
    items = s['items'] if isinstance(s, dict) else s
    tasks = []
    for it in items:
        d = os.path.join(HERE, 'data', 'items', it['id'])
        for i in range(it['pages']):
            p = os.path.join(d, f'p{i + 1}.png')
            if os.path.exists(p):
                tasks.append((it, i, p))
    with cf.ThreadPoolExecutor(8) as ex, open(OUT, 'w') as f:
        for r in ex.map(label, tasks):
            f.write(json.dumps(r, ensure_ascii=False) + '\n')
    print(len(tasks), 'pages ->', OUT)

if __name__ == '__main__':
    main()
