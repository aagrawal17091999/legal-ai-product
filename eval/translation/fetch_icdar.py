"""List or pull a few members from a remote zip with HTTP range requests."""
import io, sys, urllib.request, zipfile, random, os

class HttpFile(io.RawIOBase):
    def __init__(self, url):
        self.url = url; self.pos = 0
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req) as r:
            self.size = int(r.headers["Content-Length"]); self.url = r.url
    def seekable(self): return True
    def readable(self): return True
    def tell(self): return self.pos
    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos
    def read(self, n=-1):
        if n is None or n < 0: n = self.size - self.pos
        if n == 0 or self.pos >= self.size: return b""
        end = min(self.pos + n, self.size) - 1
        req = urllib.request.Request(self.url, headers={"Range": f"bytes={self.pos}-{end}"})
        with urllib.request.urlopen(req) as r: data = r.read()
        self.pos += len(data); return data
    def readinto(self, b):
        d = self.read(len(b)); b[:len(d)] = d; return len(d)

url, out, count = sys.argv[1], sys.argv[2], int(sys.argv[3])
z = zipfile.ZipFile(io.BufferedReader(HttpFile(url), buffer_size=1 << 20))
names = z.namelist()
txts = sorted(n for n in names if n.endswith(".txt"))
imgs = {os.path.splitext(n)[0]: n for n in names if n.lower().endswith((".jpg", ".jpeg", ".png", ".tif"))}
pairs = [(t, imgs[os.path.splitext(t)[0].replace("/gt/", "/images/")] if os.path.splitext(t)[0].replace("/gt/", "/images/") in imgs else None) for t in txts]
print(len(names), "members;", len(txts), "txt;", len(imgs), "images; sample:", names[:6])
pairs = [p for p in pairs if p[1]]
if not pairs:
    # match by basename
    byb = {os.path.basename(os.path.splitext(n)[0]): n for n in imgs.values()}
    pairs = [(t, byb.get(os.path.basename(os.path.splitext(t)[0]))) for t in txts]
    pairs = [p for p in pairs if p[1]]
random.Random(7).shuffle(pairs)
os.makedirs(out, exist_ok=True)
for t, i in pairs[:count]:
    for n in (t, i):
        with open(os.path.join(out, os.path.basename(n)), "wb") as f: f.write(z.read(n))
    print("pulled", os.path.basename(i))
