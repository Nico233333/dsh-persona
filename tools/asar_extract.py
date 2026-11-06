import json, os, struct, sys

ASAR = r"D:\ds\resources\app.asar"


def load_header():
    with open(ASAR, "rb") as f:
        head = f.read(8)
        header_size = struct.unpack("<I", head[4:8])[0]
        raw = f.read(header_size)
    text = raw.decode("utf-8", "replace")
    start = text.find("{")
    end = text.rfind("}")
    return json.loads(text[start : end + 1]), header_size


def find(header, path):
    node = header
    for part in [p for p in path.split("/") if p]:
        node = node["files"][part]
    return node


def main():
    want = sys.argv[1]
    out = sys.argv[2]
    header, header_size = load_header()
    node = find(header, want)
    offset = int(node["offset"])
    size = node["size"]
    base = 8 + header_size
    with open(ASAR, "rb") as f:
        f.seek(base + offset)
        data = f.read(size)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "wb") as f:
        f.write(data)
    print("wrote", out, size)


main()
