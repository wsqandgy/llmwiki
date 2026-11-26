"""Build the optional-to-regenerate, bundled Chinese retrieval vocabulary. See packages/server/models/README.md."""
import argparse
import hashlib
import json
import re
import struct
from pathlib import Path

import numpy as np
import onnxruntime as ort

INPUTS = {
    "model.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
    "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
    "jieba.txt": "7197c3211ddd98962b036cdf40324d1ea2bfaa12bd028e68faa70111a88e12a8",
}
DIMS = 96


def vocabulary(dictionary, tokens):
    frequencies = {}
    for line in dictionary.splitlines():
        word, frequency, tag = line.rsplit(" ", 2)
        if tag in {"nr", "nrfg", "nrt", "ns", "nt"} or not re.fullmatch(r"[\u3400-\u9fff]{1,6}", word):
            continue
        if all(c in tokens for c in word):
            frequencies[word] = max(frequencies.get(word, 0), int(frequency))
    return sorted(frequencies, key=lambda w: (-frequencies[w], w))[:48000]


def word_vectors(words, tokens, model_path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(model_path), options, providers=["CPUExecutionProvider"])
    rows = []
    for start in range(0, len(words), 96):
        batch = words[start:start + 96]
        width = max(map(len, batch))
        ids = np.array([[101, *[tokens[c] for c in w], 102] + [0] * (width - len(w)) for w in batch], dtype=np.int64)
        inputs = {"input_ids": ids, "token_type_ids": np.zeros_like(ids), "attention_mask": (ids != 0).astype(np.int64)}
        rows.append(model.run(None, inputs)[0][:, 0].copy())
    hidden = np.concatenate(rows)
    hidden -= np.mean(hidden, axis=0)
    values, axes = np.linalg.eigh(hidden.T @ hidden)
    reduced = (hidden @ axes[:, -DIMS:]) / values[-DIMS:] ** 0.25
    reduced /= np.linalg.norm(reduced, axis=1, keepdims=True).clip(1e-8)
    return np.rint(reduced * 127).clip(-127, 127).astype(np.int8)


def neighbors(words, vectors):
    normalized = vectors.astype(np.float32)
    normalized /= np.maximum(np.linalg.norm(normalized, axis=1, keepdims=True), 1e-7)
    ids = np.array([i for i, word in enumerate(words) if len(word) > 1 and i > 50])
    lookup = normalized[ids].T.copy()
    table = np.zeros((len(words), 6), dtype="<u2")
    for start in range(0, len(words), 256):
        scores = normalized[start:start + 256] @ lookup
        candidates = np.argpartition(scores, -8, axis=1)[:, -8:]
        for j, row in enumerate(candidates):
            ranked = sorted(((scores[j, k], ids[k]) for k in row if ids[k] != start + j and scores[j, k] >= 0.58), reverse=True)
            for slot, (_, token) in enumerate(ranked[:6]):
                table[start + j, slot] = token + 1
    return table


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    for name, digest in INPUTS.items():
        if hashlib.sha256((args.inputs / name).read_bytes()).hexdigest() != digest:
            raise ValueError(f"Unexpected input digest: {name}")
    tokens = json.loads((args.inputs / "tokenizer.json").read_text())["model"]["vocab"]
    words = vocabulary((args.inputs / "jieba.txt").read_text(), tokens)
    vectors = word_vectors(words, tokens, args.inputs / "model.onnx")
    names = "\n".join(words).encode()
    header = b"LWV1" + struct.pack("<III", len(words), DIMS, len(names))
    args.output.write_bytes(header + names + vectors.tobytes() + neighbors(words, vectors).tobytes())


if __name__ == "__main__":
    main()
