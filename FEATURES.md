# Feature roadmap

Loam is a clean-room Electron desktop harness for local Ollama models. It has original naming, styling, and implementation. The rebuild starts fresh and uses prior study documents only for behavioral requirements.

| Feature group | Included features | Status |
|---|---|---|
| Electron foundation | FEAT-001 secure shell, FEAT-002 SQLite, FEAT-011 IPC | Implemented in current milestone; see `SPEC.md` |
| Local inference | FEAT-003 model discovery, FEAT-004 metadata, FEAT-008 streaming, FEAT-012 local endpoint | Implemented in current milestone; see `SPEC.md` |
| Session and tools | FEAT-005 sessions, FEAT-006 editable agent profile, FEAT-007 approved workspace tools, FEAT-009 tool round trip | Implemented in current milestone; see `SPEC.md` |
| Desktop workspace | FEAT-013 Electron UI, local memory display, approximate fit warning | Implemented in current milestone; see `SPEC.md` |
| Constrained laptop profile | FEAT-025 smallest fitting Ollama chat model recommended on 4 GB-class system-RAM laptops | Implemented; uses a rough size × 1.25 estimate and current free RAM |
| Extensibility | FEAT-010 MCP client | Planned |
| Model footprint | FEAT-014 GGUF metadata and memory estimate | Implemented in current milestone; header-only estimate is clearly qualified |
| Cloud inference | FEAT-026 OpenRouter, NVIDIA NIM, TokenRouter, Google Gemini, and Groq adapters with SSE tool calling; dynamic model discovery and a manual model ID fallback | Implemented as explicit opt-in; usage limits and free tiers remain provider-controlled |
| Cloud key and privacy handling | FEAT-027 OS-encrypted keys per provider; FEAT-028 outbound warning, credential-pattern block, fixed HTTPS endpoints, no silent provider failover | Implemented; pattern checks cannot identify every sensitive fact |
| Hybrid inference | FEAT-016 automatic privacy-based routing, FEAT-017 cost tracking, FEAT-018 quota enforcement | Planned; cloud telemetry records token usage, but Loam does not locally calculate costs or enforce provider quotas |
| Reasoning depth | FEAT-020 bounded repeat-pass reasoning | Planned |
| Agent profiles | FEAT-006 editable model, instructions, and permission profiles | Implemented in current milestone |
| LocalPalace integration | FEAT-021 streamed LocalPalace chat and memory-persistent conversation mapping | Implemented in current milestone |
| Disk-streamed inference | FEAT-024 optional AirLLM plain-chat provider with a loopback Python sidecar | Implemented; runtime requires optional Python/PyTorch dependencies and model weights |
| Reasoning refinement | FEAT-022 bounded prompt-level review passes | Implemented in current milestone; extra calls increase latency and token use |
| Lossless compression prototype | FEAT-023 online previous-byte model + arithmetic coder | Implemented; exact round trip and checksum tests, 32 MiB cap |
| TuPaZip-scale neural compression | 163M-parameter online Transformer and standalone decoder | Not implemented; the reference run used two B200 GPUs and took about a week each way |

## Hardware note

The UI compares the Ollama model's reported on-disk size with current free system memory using a clearly labeled 1.25× rough estimate. Actual runtime memory depends on model architecture, context length, GPU offload, KV cache, and Ollama settings; the estimate is a warning aid, not a guarantee that a model will fit. AirLLM streams layers from disk to reduce GPU VRAM use but does not compress model weights or eliminate host RAM requirements; Loam warns against AirLLM on 4 GB total-RAM hosts.
