---
name: loam-electron-workflow
description: Verified build and self-check notes for the clean-room Loam Electron harness.
---

# Loam Electron workflow notes

## Verified environment

- The tested runtime is Electron 45.5.0 on Windows x64, with Node.js 26.13.1 for tests and scripts.
- The official Electron archive is `electron-v45.5.0-win32-x64.zip`. Its SHA-256 from the GitHub release metadata was verified as `20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd`.
- If the npm Electron postinstall cannot fetch its binary, the package directory still needs `dist/` from that official archive and `path.txt` containing `electron.exe`. The package can be present while its launcher remains unusable.
- In this Codex shell environment, an ordinary Electron launch exited with Windows status `0x80000003`; launching the self-check with the host permission that permits Chromium's renderer sandbox resolved that launch failure. Do not bake `--no-sandbox` into the product launch command.

## Verified self-check behavior

- Synthetic DOM clicks on a disabled or non-focused control did not reliably model a user action in this host. Measuring the rendered button position and using `webContents.sendInputEvent` after showing/focusing the window produced the actual click and the full tool-response loop.
- The first assistant bubble is intentionally the model's tool-call message and can have no prose. UI assertions must inspect all assistant bubbles or the latest one, rather than only the first.
- The successful self-check ran against a loopback mock Ollama endpoint: model discovery, a `list_files` tool request, tool-result feedback, streamed assistant output, the memory warning, and four persisted messages. No Ollama model or public endpoint was used.

## Clean-room boundary

The rebuild was authored from behavioral requirements. Existing study documents were read as requirements evidence only; implementation files and visual assets were not copied. Keep the IPC allowlist narrow, retain the renderer sandbox and context isolation, and require a per-call approval before workspace operations.

## LocalPalace and model research

- LocalPalace is a separate Python service in the sibling `localpalace` project. Use its loopback HTTP API for health and model discovery and its authenticated WebSocket for conversation streaming so messages remain in its own conversation store. Read its token only in Electron main; never expose it to renderer code or logs.
- A mocked Electron self-check proves UI and IPC wiring, not a real model response. Check available RAM and LocalPalace's model recommendation before a live run; model files can exceed currently free memory and first-token latency can be long. Surface elapsed progress and use a bounded timeout.
- Repeated prompt-level review is not a loop transformer. It makes additional inference calls and adds latency and token use. GLM/Inkling architecture claims concern shared internal transformer blocks and cannot be reproduced by wrapping a normal model API.
- `src/adaptive-codec.cjs` is an experimental adaptive byte predictor plus arithmetic coder. It is lossless for arbitrary files but is not neural, does not reliably shrink model weights, and does not reproduce the TufaZip benchmark system. Never present it as a model-weight compressor.
- Shrinking local model weights should use a verified quantization workflow that writes a separate artifact, preserves the original, checks resulting metadata, and runs a short generation check. Quantization is lossy; report format, actual byte savings, and compatibility limits.

## AirLLM provider and 4 GB laptops (2026-12-01)

- Loam's optional AirLLM provider lives in `src/airllm.cjs` plus `scripts/airllm_bridge.py`. The bridge binds to `127.0.0.1` on a dynamically assigned port, streams NDJSON status/text, caches one loaded model for the app lifetime, and is stopped when Loam exits. Model IDs may download weights from Hugging Face on first inference; a local folder supports offline use.
- The provider accepts plain chat only. Tool permissions are disabled in the UI for AirLLM and the client rejects requests containing tools; use Ollama or LocalPalace for workspace tools.
- AirLLM streams weights from disk to reduce GPU VRAM demand; it does not shrink model files and can make token generation slow. Its low-VRAM examples do not imply that a machine with 4 GB total system RAM can run the Python/PyTorch stack plus the model. For 4 GB-class system RAM, use a small quantized Ollama model; direct Ollama now recommends the smallest chat model that fits the rough `model_size × 1.25 <= free_RAM` estimate and filters embedding models from that choice.
- Reference verification 2026-12-01: `npm test` passed 28/28, Electron `npm run self-check` passed against the loopback mock server, parity and clean-room audits passed, and 34 generated receipts verified. The Python sidecar started and returned health successfully, then correctly reported missing `torch`, `transformers`, and `accelerate`. This machine has no AirLLM runtime stack or model weights; real AirLLM generation and Windows model compatibility remain **unverified**. Do not describe the mocked client test as a real model run.
- The first ordinary Electron self-check launch exited with `0x80000003` before sending requests; rerunning with the host permission required by Chromium's renderer sandbox passed. Do not add `--no-sandbox` to the app.
