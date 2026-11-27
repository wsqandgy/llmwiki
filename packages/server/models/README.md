# Chinese passage retrieval

The server reads `zh-words.bin` locally. It contains 48,000 general Chinese words, a signed 96-dimensional byte vector per word, and up to six nearest multi-character words per row. The vocabulary comes from jieba word frequencies. BGE encodes each word in isolation before centering, reducing dimensions, normalizing and quantizing. The generator only reads the three public inputs below. The fixed evaluation and knowledge-base contents are separate from model preparation.

For a Chinese query, the server combines word vectors and ranks actual Markdown passages, preserving citations and displaying the original text. It keeps the leading literal entries and avoids removing a source's only citation from the first five. Space and tag filters apply before scoring. Small scopes (up to 96 documents and 2 MiB per channel) support full vocabulary comparison. Larger scopes use two bounded FTS candidate lists, including related words. The semantic channel considers up to 384 passages per candidate and documents of up to 256 KiB. Literal search also covers larger documents and code blocks.

## Regeneration

Download the following files into an input directory, using the local names in the first column. The generator checks their SHA-256 hashes.

| Local name | Upstream |
| --- | --- |
| model.onnx | [Quantized BGE-small-zh-v1.5 ONNX](https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/onnx/model_quantized.onnx) |
| tokenizer.json | [Tokenizer at the same revision](https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/tokenizer.json) |
| jieba.txt | [jieba v0.42.1 dictionary](https://raw.githubusercontent.com/fxsjy/jieba/v0.42.1/jieba/dict.txt) |

Use Python with NumPy 2.3.5 and ONNX Runtime 1.22.0. Run from the repository root.

```sh
python scripts/build-zh-vectors.py /path/to/inputs /tmp/zh-words.bin
```

Bundled SHA-256 is `eac5ecba2bf04f51e87408ba2fcafe71988c8e149641cd5805931f43ed8c15e8`. Numerical libraries and hardware may change the byte representation of PCA vectors. Server installation and queries only require the bundled artifact. Upstream MIT notices are included in this directory. [BAAI model card](https://huggingface.co/BAAI/bge-small-zh-v1.5)

The companion `zh-nouns.gz` contains general noun forms (jieba tag `n`, two to eight Han characters) from the same pinned dictionary. It helps identify explicit subjects in Chinese questions and rejoin compounds split by ICU. Generate it with `python scripts/build-zh-nouns.py /path/to/jieba.txt /tmp/zh-nouns.gz`. Runtime lookup also considers close vector neighbours and checks evidence inside the requested space and tag scope.
