# `qiandu-local-ocr` Sidecar

Minimal CPU-only native ONNX Runtime CLI sidecar for Qiandu's local PP-OCRv6 engine.

- License: `Apache-2.0` (depends on pinned `oar-ocr` `=0.12.0` under `Apache-2.0`, linking ONNX Runtime under `MIT`).
- Zero Python, zero VLM (`oar-ocr-vl`) dependencies.
- Required Rust toolchain: `>= 1.95` (edition `2024`).

## CLI Contract

```text
qiandu-local-ocr --version
qiandu-local-ocr --det <det.onnx> --rec <rec.onnx> --dict <ppocrv6_dict.txt> --image <page.png> --threads <n> --format json
```

Outputs a single JSON object on stdout:

```json
{
  "width": 1240,
  "height": 1754,
  "lines": [
    {
      "text": "示例文字",
      "score": 0.99,
      "box": [
        [10.0, 20.0],
        [200.0, 20.0],
        [200.0, 50.0],
        [10.0, 50.0]
      ]
    }
  ]
}
```
