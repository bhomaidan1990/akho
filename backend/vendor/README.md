# Vendored node_modules

- transformers.js: to avoid the sharp dependency, which isn't used and has native dependencies
- Local patch: node executionProviders is cpu only (onnxruntime-node has no wasm backend, requesting it printed a removal notice per session); browser keeps wasm, wasm fallback retry is browser only.
