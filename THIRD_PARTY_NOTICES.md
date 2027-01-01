# Third-Party Notices

Memory Portal is licensed under the MIT License (see `LICENSE`). This repository also adapts or bundles the following third-party open-source components:

## Adapted review activity & evidence patterns (MIT)

The score formula, positive/negative intent patterns, and bounded direct-user evidence contract in `packages/dsh-plugin/src/review/activity.mjs` and `packages/dsh-plugin/src/review/evidence.mjs` are adapted from `dsh-mnemon` (`src/host/review-activity.ts`, `src/host/lifecycle.ts`, `src/host/review-evidence.ts`).

```text
MIT License

Copyright (c) 2026 dsh-external contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Local embedding model & tokenizer (Apache-2.0)

- The quantized ONNX export `onnx-community/gte-multilingual-base` (revision `2edbf5e672aab465f9ed4c154a8b61791c082c69`) derives from `Alibaba-NLP/gte-multilingual-base`, published under the Apache License 2.0.
- The tokenizer runtime `@huggingface/tokenizers` 0.2.0 is published under the Apache License 2.0.

See `packages/dsh-plugin/LICENSE-APACHE-2.0.txt` / `packages/team-server/LICENSE-APACHE-2.0.txt`.

## ONNX Runtime Web (MIT)

ONNX Runtime Web 1.22.0 is copyright (c) Microsoft Corporation and distributed under the MIT License. Its upstream third-party notices are reproduced in `packages/dsh-plugin/ONNXRUNTIME-THIRD-PARTY-NOTICES.txt` and `packages/team-server/ONNXRUNTIME-THIRD-PARTY-NOTICES.txt`.

```text
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
