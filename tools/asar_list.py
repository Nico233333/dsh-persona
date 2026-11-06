import json, re, struct, sys

path = r"D:\ds\resources\app.asar"
with open(path, "rb") as f:
    data = f.read(16)
    size_field = struct.unpack("<I", data[0:4])[0]
    header_size = struct.unpack("<I", data[4:8])[0]
    print("size_field", size_field, "header_size", header_size)
    f.seek(8)
    raw = f.read(header_size)
text = raw.decode("utf-8", "replace")
start = text.find("{")
if start > 0:
    text = text[start:]
end = text.rfind("}")
text = text[: end + 1]
try:
    header = json.loads(text)
except Exception as exc:
    print("parse error", type(exc).__name__, exc)
    print(text[:300])
    sys.exit(1)

print("keys", list(header.keys()))
files = []

def walk(node, prefix):
    for name, value in node.get("files", {}).items():
        p = prefix + "/" + name
        if "files" in value:
            walk(value, p)
        else:
            files.append((p, value.get("size", 0)))

walk(header, "")
print("total files", len(files))
pat = re.compile(sys.argv[1], re.I) if len(sys.argv) > 1 else None
hits = [p for p in files if pat is None or pat.search(p[0])]
print("matched", len(hits))
for p, s in hits[:200]:
    print(str(s).rjust(9), p)
