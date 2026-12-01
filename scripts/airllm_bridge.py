"""Local stdlib HTTP bridge for Loam's optional AirLLM chat provider."""

from __future__ import annotations

import argparse
import importlib.util
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = ""
MODEL_INSTANCE = None
MODEL_LOCK = threading.Lock()
INFERENCE_LOCK = threading.Lock()


def emit(handler: BaseHTTPRequestHandler, event: dict) -> None:
    handler.wfile.write((json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8"))
    handler.wfile.flush()


def model_label(model: str) -> str:
    return "airllm:" + model.replace("\\", "/").rstrip("/").split("/")[-1]


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def _json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/health":
            required = ("airllm", "torch", "transformers", "accelerate")
            missing = [name for name in required if importlib.util.find_spec(name) is None]
            self._json(200, {"ok": True, "model": MODEL, "airllmAvailable": not missing, "missingModules": missing})
            return
        if self.path == "/models":
            self._json(200, {"models": [{"name": MODEL}]})
            return
        self._json(404, {"error": "Not found."})

    def do_POST(self) -> None:
        if self.path != "/chat":
            self._json(404, {"error": "Not found."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 2_000_000:
                self._json(413, {"error": "Request body must be between 1 byte and 2 MB."})
                return
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict):
                self._json(400, {"error": "Request JSON must be an object."})
                return
            if request.get("model") != model_label(MODEL):
                self._json(400, {"error": "Selected AirLLM model does not match the configured model."})
                return
            messages = request.get("messages")
            if not isinstance(messages, list) or not messages:
                self._json(400, {"error": "At least one chat message is required."})
                return
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            self._json(400, {"error": f"Invalid request: {exc}"})
            return

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            emit(self, {"type": "status", "message": "Loading AirLLM and streaming model layers from disk…"})
            with INFERENCE_LOCK:
                model = get_model()
                from transformers import TextIteratorStreamer

                tokenizer = model.tokenizer
                normalized = [
                    {"role": item["role"], "content": item.get("content", "")}
                    for item in messages
                    if isinstance(item, dict) and item.get("role") in {"system", "user", "assistant"}
                ]
                if not normalized:
                    raise ValueError("No supported chat messages were provided.")
                if hasattr(tokenizer, "apply_chat_template"):
                    prompt = tokenizer.apply_chat_template(normalized, tokenize=False, add_generation_prompt=True)
                else:
                    prompt = "\n".join(f"{item['role']}: {item['content']}" for item in normalized) + "\nassistant:"
                inputs = tokenizer(prompt, return_tensors="pt", truncation=True, max_length=1024)
                input_ids = inputs["input_ids"].to(model.device)
                streamer = TextIteratorStreamer(tokenizer, skip_prompt=True, skip_special_tokens=True)
                failures: list[BaseException] = []

                def generate() -> None:
                    try:
                        model.generate(input_ids, max_new_tokens=256, use_cache=True, streamer=streamer)
                    except BaseException as exc:  # surfaced to the request stream
                        failures.append(exc)
                        streamer.end()

                worker = threading.Thread(target=generate, name="loam-airllm-generation", daemon=True)
                worker.start()
                for text in streamer:
                    if text:
                        emit(self, {"type": "delta", "text": text})
                worker.join()
                if failures:
                    raise RuntimeError(str(failures[0])) from failures[0]
            emit(self, {"type": "done"})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:  # keep inference errors inside the stream protocol
            try:
                emit(self, {"type": "error", "error": str(exc)})
            except (BrokenPipeError, ConnectionResetError):
                pass


def get_model():
    global MODEL_INSTANCE
    with MODEL_LOCK:
        if MODEL_INSTANCE is None:
            try:
                from airllm import AutoModel
            except ImportError as exc:
                raise RuntimeError("AirLLM is not installed. Run: python -m pip install airllm==4.0.1") from exc
            MODEL_INSTANCE = AutoModel.from_pretrained(MODEL)
        return MODEL_INSTANCE


def main() -> int:
    global MODEL
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--model", required=True)
    args = parser.parse_args()
    if args.host != "127.0.0.1":
        raise SystemExit("AirLLM bridge must bind to 127.0.0.1.")
    MODEL = args.model.strip()
    if not MODEL:
        raise SystemExit("A Hugging Face model ID or local model folder is required.")
    server = ThreadingHTTPServer((args.host, args.port), BridgeHandler)
    server.daemon_threads = True
    print(json.dumps({"type": "ready", "port": server.server_address[1]}), flush=True)
    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
