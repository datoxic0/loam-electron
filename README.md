# Loam

Loam is a local-first desktop agent workspace for local and cloud models. It is a fresh Electron implementation with a dedicated main/preload/renderer boundary and SQLite persistence.

## Related project

[LocalPalace](https://github.com/datoxic0/localpalace) is Loam's companion local service. Loam connects to its loopback API by default for streamed chats saved in LocalPalace; see the LocalPalace repository for its own setup and service documentation.

## Requirements

- Windows 10 or 11 (the current build target)
- Node.js 24.22 or newer for development and test scripts
- Ollama running on this machine or a private network address, with at least one model installed, for local inference
- Optional AirLLM provider: Python plus the AirLLM dependencies described below
- Optional cloud-only use: your own provider API key (Ollama is not required when using a cloud provider)

## Run

```powershell
npm install
npm start
```

Open **Connection settings** to change the default `http://127.0.0.1:11434` address. Choose a workspace before allowing file or command tools. Every model-requested workspace operation prompts in a system dialog and runs only after a one-time approval.

### AirLLM and small laptops

Loam includes an optional AirLLM chat provider. It launches a loopback-only
Python bridge from the Electron main process, streams generated text into the
Loam chat, and keeps the loaded model in that sidecar until Loam exits. In
**Connection settings**, choose **AirLLM**, set the Python command, and enter a
Hugging Face model ID or a local model folder. A Hugging Face ID can download
weights on first use; use a local model folder to stay offline. The optional
dependencies can be installed with:

```powershell
python -m pip install airllm==4.0.1
```

AirLLM streams layer weights from disk to reduce **GPU VRAM** use. It does not
shrink the model file, and disk streaming can make generation slower. Its
"4 GB" use cases refer to GPU VRAM and still require host RAM, disk space, and
a working Python/PyTorch stack. On a laptop with **4 GB total system RAM**, use
a small quantized Ollama model (around 1B parameters) instead; Loam keeps
LocalPalace and Ollama available for that path. On systems with at most 4.5 GB
of total RAM, Loam recommends the smallest installed chat model that fits its
rough estimate. AirLLM currently supports plain chat only; Ollama or LocalPalace
is required for workspace tool calling.

### Cloud model providers

Choose **Cloud API** in Connection settings to use OpenRouter, NVIDIA NIM,
TokenRouter, Google Gemini API, or Groq. Loam lists models where the provider
offers model discovery and lets you specify a preferred model ID for catalogs
that do not. Model IDs and free-tier availability change, so Loam does not ship
a stale hard-coded cloud catalog or promise fixed quotas. OpenRouter provides
the `openrouter/free` auto-router. TokenRouter is a gateway: its free gateway
plan does not make upstream model inference free; upstream provider keys and
charges can apply.

Cloud keys are encrypted using Electron's operating-system credential store
and stored under the app's user-data directory. The app never returns a key to
the renderer after saving it. When Cloud API is selected, the conversation
history, enabled tool schemas, approved tool requests, and tool results are
sent to that provider. A local check blocks messages that look like they
contain API credentials or private keys. Loam never silently fails over to a
different provider; switch back to LocalPalace or Ollama for private content.
Free access and rate limits vary by provider, model, region, and account, so
check that provider's current terms and dashboard.

## Data and privacy

Session data is stored in `loam.sqlite` under Electron's per-user application data folder. The memory fit notice is a rough estimate based on Ollama's reported model size and current free system memory. Cloud use is opt-in by selecting Cloud API; the provider receives the conversation contents described above.

## Checks

```powershell
npm test
npm run self-check
npm run audit-parity
npm run clean-room-audit
npm run refresh-receipts
npm run verify-receipts
```

`self-check` starts a disposable local Ollama-compatible test endpoint, launches the real Electron app, drives its settings and chat UI, verifies the tool-result follow-up, streamed reply, memory warning, and SQLite persistence. It makes no external network request. AirLLM's model-loading and generation path needs the optional Python dependencies and actual model weights, so it is not exercised by the mock self-check.

## Scope

Loam connects directly to LocalPalace by default for streamed chats saved into its memory palace; direct Ollama remains selectable. It also offers bounded answer-review passes and an experimental adaptive byte codec. The review passes are extra model calls, not a looped Transformer; the codec is a small lossless file prototype, not a TuPaZip implementation or GGUF weight compressor. See `SPEC.md` and `FEATURES.md` for exact boundaries.
