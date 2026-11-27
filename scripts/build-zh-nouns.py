"""Build the Chinese noun vocabulary used to recognize explicit subjects in a query."""
import gzip
import hashlib
import re
import sys
from pathlib import Path

data = Path(sys.argv[1]).read_bytes()
if hashlib.sha256(data).hexdigest() != "7197c3211ddd98962b036cdf40324d1ea2bfaa12bd028e68faa70111a88e12a8":
    raise ValueError("Expected the pinned jieba v0.42.1 dictionary")
words = set()
for line in data.decode().splitlines():
    word, _, tag = line.rsplit(" ", 2)
    if tag == "n" and re.fullmatch(r"[\u3400-\u9fff]{2,8}", word):
        words.add(word)
with Path(sys.argv[2]).open("wb") as output:
    with gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0) as compressed:
        compressed.write("\n".join(sorted(words)).encode())
