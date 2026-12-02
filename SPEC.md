# Loam implementation contract — first Electron milestone

This contract defines only the features implemented in this fresh Electron build. The previous Python implementation is not reused. OpenCode material is used as requirements evidence only; no source, bundle, icon, or brand asset is copied.

| Feature | Observable requirement | Acceptance test |
|---|---|---|
| FEAT-001 | Electron opens a local window with context isolation, renderer sandboxing, Node integration disabled, restrictive CSP, and denied navigation/window creation. | TEST-001 |
| FEAT-002 | SQLite persists sessions, messages, settings, and ordered session events across store reopen. | TEST-002 |
| FEAT-003 | Ollama uses a configurable loopback/private HTTP endpoint and discovers installed models with metadata. | TEST-003 |
| FEAT-004 | Model metadata includes size, parameter size, quantization, and family where Ollama supplies them. | TEST-003 |
| FEAT-005 | Sessions use `ses_` IDs, persist selected model and messages, and appear in the recent-session list. | TEST-005 |
| FEAT-006 | User can edit an agent name and system prompt and enable a specific set of workspace tools; disabled tools are rejected in the main process. | TEST-006 |
| FEAT-007 | Workspace file tools and command execution are gated by per-call approval; file paths remain within the chosen workspace, file and output size are bounded, and commands time out. | TEST-007 |
| FEAT-008 | Assistant output streams incrementally from Ollama NDJSON and the completed response is persisted. | TEST-008 |
| FEAT-009 | Ollama tool calls are parsed, run one at a time after approval, and their results are returned to the model for a follow-up response. | TEST-009 |
| FEAT-011 | Renderer actions use named preload IPC methods, and main-process handlers reject untrusted frames. | TEST-001 |
| FEAT-012 | The Ollama base URL is configurable and the default keeps prompts on the local machine. Public hosts are refused. | TEST-003 |
| FEAT-013 | Desktop UI supports connection status, model selection, sessions, chat, workspace selection, RAM status, and a rough model-memory warning. | TEST-001 |
| FEAT-014 | User can select a GGUF file and inspect validated header metadata, quantization, context length, and a qualified rough memory-fit estimate without loading tensor data. | TEST-014 |
| FEAT-021 | LocalPalace mode connects only to its loopback FastAPI/WebSocket API, authenticates with its existing token, streams chat, and persists a mapped LocalPalace conversation alongside Loam's session. | TEST-028 |
| FEAT-022 | User can request one to three bounded text-level review passes; each pass is surfaced and the final answer is streamed and persisted. | TEST-029 |
| FEAT-023 | Compression Lab losslessly encodes/decodes files with an online previous-byte frequency model, arithmetic coding, a size cap, and checksum validation. | TEST-030 |
| FEAT-024 | Optional AirLLM provider launches a loopback-only Python bridge, lists the configured model, streams plain chat into Loam, rejects tool calls, and shuts the bridge down with the app. | TEST-031 |
| FEAT-025 | Ollama model listing recommends a small chat model on hosts with at most 4.5 GB RAM, based on free-memory fit estimates, while excluding embedding-only models. | TEST-032 |
| FEAT-026 | User can explicitly choose OpenRouter, NVIDIA NIM, TokenRouter, Google Gemini, or Groq; model discovery is provider-backed where available and model IDs can be entered for NVIDIA catalogs that do not expose the listing endpoint. Cloud chat streams OpenAI-compatible SSE text and tool calls into the existing Loam approval loop. | TEST-033 |
| FEAT-027 | Cloud API keys are encrypted using Electron safeStorage in the app's per-user data directory, are never returned to the renderer, and provider keys are kept separate. | TEST-001, TEST-033 |
| FEAT-028 | Cloud mode displays an outbound-data warning, never silently switches provider, caps a request at three minutes, and blocks prompts/tool results matching credential and private-key patterns before network transmission. | TEST-033 |

## Deliberate boundaries in this milestone

MCP server configuration, provider quota/cost enforcement, and a neural Transformer compressor are not implemented. Cloud mode is explicit and privacy guarded, but it does not provide automatic privacy-based routing or guarantee that a provider's free tier will be available. Model/provider failures surface to the user; there is no paid fallback. FEAT-022 is prompt-level iterative review, not an internal looped Transformer: it makes additional model calls and does not change model weights or reduce parameter memory. FEAT-023 is an adaptive byte-frequency prototype; it does not reproduce TuPaZip or compress model weights. FEAT-024 is an optional local dependency path; AirLLM reduces GPU VRAM use by disk-streaming layers, not the on-disk model size, and remains unsuitable as a promise for machines with only 4 GB total RAM.
