"""Checks that each workspace copy hashes, as prepare hashes a workspace's loaded files, to what its prepared home records.
Usage: python3 -I check_hashes.py <workspaces dir> <homes dir>"""
import hashlib, json, os, re, sys

ws, homes = sys.argv[1], sys.argv[2]
bad = 0
for name in sorted(os.listdir(ws)):
    h = hashlib.sha256()
    for f in sorted(x for x in os.listdir(os.path.join(ws, name)) if re.search(r"\.jsonl$|^workspace\.json$", x)):
        h.update(f"{f}\n".encode())
        h.update(open(os.path.join(ws, name, f), "rb").read())
    want = json.load(open(os.path.join(homes, name, "prepared.json")))["workspaceHash"]
    ok = h.hexdigest() == want
    bad += not ok
    print(name, "ok" if ok else "MISMATCH")
print("mismatches", bad)
