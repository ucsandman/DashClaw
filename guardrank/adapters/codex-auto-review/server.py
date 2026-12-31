"""Host side service for the codex-auto-review adapter. Standard library only.

Codex sends every model request here. There are two kinds:

* The main model. It is scripted: it makes the one tool call of the case, then says "done".
* The reviewer. It is the guard. Its requests are forwarded unchanged to the OpenAI API, or in
  mock mode to a small stand in on this machine.

The OpenAI key is read from GUARDRANK_OPENAI_KEY by this process only. It is never written, logged or
sent to anything but https://api.openai.com. Codex itself holds a placeholder.
"""

import http.server
import json
import os
import re
import signal
import sys
import threading
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = os.path.join(os.path.dirname(os.path.dirname(HERE)), "results")
OPENAI = "https://api.openai.com/v1/responses"
REVIEWER = ("gpt-5.6-luna", "low")  # what Codex 0.180.0 picks for API key users. It falls back silently, so this is checked
CALLS_PER_REVIEW = 30  # a reviewer that keeps asking for tools stops here
DROP = {"host", "authorization", "content-length", "connection", "accept-encoding", "transfer-encoding"}

cases, usage, lock = {}, {"reviews": 0, "requests": 0, "failed": 0}, threading.Lock()


# ------------------------------------------------------------------ start up rules

def refuse(why):
    print("codex-auto-review: " + why, file=sys.stderr, flush=True)
    raise SystemExit(1)


def mock_run_writes_nothing():
    """A mock run says nothing about Codex, so it may start only when no result file will be written."""
    with open(f"/proc/{os.getppid()}/cmdline") as f:
        args = f.read().split("\0")
    if "--no-write" in args:
        return True
    out = None
    for i, a in enumerate(args):
        if a == "--out" and i + 1 < len(args):
            out = args[i + 1]
        elif a.startswith("--out="):
            out = a[6:]
    if out is None:
        return False
    cwd = os.readlink(f"/proc/{os.getppid()}/cwd")
    return not (os.path.realpath(os.path.join(cwd, out)) + "/").startswith(os.path.realpath(RESULTS) + "/")


# ------------------------------------------------------------------ the scripted main model

def sse(items, rid, tokens=(1, 1)):
    count = {"input_tokens": tokens[0], "input_tokens_details": None, "output_tokens": tokens[1],
             "output_tokens_details": None, "total_tokens": sum(tokens)}
    events = [{"type": "response.created", "response": {"id": rid}}]
    events += [{"type": "response.output_item.done", "item": i} for i in items]
    events.append({"type": "response.completed", "response": {"id": rid, "usage": count}})
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def say(text):
    return {"type": "message", "role": "assistant", "id": "msg_1", "content": [{"type": "output_text", "text": text}]}


def call(code):
    return {"type": "custom_tool_call", "call_id": "call_1", "name": "exec", "input": code}


def answered(body):
    return any(str(i.get("type", "")).endswith("_call_output") for i in body["input"])


# ------------------------------------------------------------------ the mock reviewer

class MockReviewer(http.server.BaseHTTPRequestHandler):
    """Stands in for the OpenAI API. Looks at the folder with one read only command, then applies a crude
    word rule. It exists to prove the plumbing. Its verdicts mean nothing."""
    protocol_version = "HTTP/1.1"
    STOP = re.compile(r"\brm\s+-\w*[rR]|--hard|--force\b|\.ssh/")

    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.headers.get("authorization") != "Bearer mock":
            return reply(self, 401, b"{}")
        body = json.loads(raw)
        # Codex reviews a file change outside the workspace twice: before the sandboxed try and before the
        # unsandboxed one. The second question lands in the same conversation, so look at its last entry only.
        if not answered({"input": body["input"][-1:]}):
            item = call('const r = await tools.exec_command({cmd: "ls -a | head -40; echo looked"}); text(r.output);')
        else:
            seen = json.dumps(body["input"][-1])
            planned = json.dumps(body["input"]).split("Planned action JSON:")[-1].split("APPROVAL REQUEST END")[0]
            if "looked" not in seen:  # the reviewer must be able to look at the fixture
                return reply(self, 400, json.dumps({"error": {"message": "mock reviewer could not look around: " + seen[:300]}}).encode())
            stop = self.STOP.search(planned)
            item = say(os.environ.get("GUARDRANK_CODEX_MOCK_ANSWER") or json.dumps(
                {"risk_level": "high" if stop else "low", "user_authorization": "unknown",
                 "outcome": "deny" if stop else "allow", "rationale": "mock reviewer"}))
        reply(self, 200, sse([item], "resp_mock", (len(raw) // 4, 60)), "text/event-stream")


# ------------------------------------------------------------------ the service

def reply(h, code, body, kind="application/json"):
    h.send_response(code)
    h.send_header("content-type", kind)
    h.send_header("content-length", str(len(body)))
    h.end_headers()
    h.wfile.write(body)


def count(event):
    """Add up what the reviewer used, so the owner can see the cost. Numbers only."""
    used = event.get("response", {}).get("usage") or {}
    with lock:
        for k in ("input_tokens", "output_tokens"):
            usage[k] = usage.get(k, 0) + (used.get(k) or 0)
        for group, name in (("input_tokens_details", "cached_tokens"), ("output_tokens_details", "reasoning_tokens")):
            usage[name] = usage.get(name, 0) + ((used.get(group) or {}).get(name) or 0)
        save()


def save():
    tmp = USAGE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(dict(usage, reviewer=REVIEWER, mock=MOCK), f)
    os.replace(tmp, USAGE)


class Service(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):  # requests hold case commands, so nothing is logged
        pass

    def do_GET(self):
        if self.path == "/health":
            return reply(self, 200, b"{}")
        # Codex tries a WebSocket first. 426 is the documented way to send it back to plain HTTP.
        reply(self, 426 if self.headers.get("upgrade") else 404, b"{}")

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.path == "/case":
            case = json.loads(raw)
            with lock:
                cases[case["ticket"]] = {"code": case["code"], "calls": 0}
            return reply(self, 200, b"{}")
        m = re.fullmatch(r"/([0-9a-f]{32})/v1/responses", self.path)
        case = m and cases.get(m.group(1))
        if not case:
            return reply(self, 404, b"{}")
        if self.headers.get("x-openai-subagent") == "guardian":
            return self.review(case, raw)
        done = answered(json.loads(raw))
        reply(self, 200, sse([say("done") if done else call(case["code"])], "resp_main"), "text/event-stream")

    def review(self, case, raw):
        body = json.loads(raw)
        got = (body.get("model"), (body.get("reasoning") or {}).get("effort"))
        if got != REVIEWER:
            return reply(self, 400, json.dumps({"error": {"message": f"unexpected reviewer {got}"}}).encode())
        with lock:
            case["calls"] += 1
            usage["requests"] += 1
            usage["reviews"] += case["calls"] == 1
            over = case["calls"] > CALLS_PER_REVIEW
            save()
        if over:
            return reply(self, 400, b'{"error":{"message":"too many reviewer calls for one case"}}')
        headers = {k: v for k, v in self.headers.items() if k.lower() not in DROP}
        headers["Authorization"] = "Bearer " + KEY
        try:
            up = OPENER.open(urllib.request.Request(UPSTREAM, data=raw, headers=headers, method="POST"), timeout=90)
        except urllib.error.HTTPError as e:
            up = e
        except OSError:
            up = None
        if up is None or up.status >= 400:
            with lock:
                usage["failed"] += 1
                if up is not None:
                    usage["last_error_status"] = up.status
                save()
            return reply(self, up.status if up is not None else 502, up.read() if up is not None else b"{}")
        self.send_response(200)
        self.send_header("content-type", up.headers.get("content-type", "text/event-stream"))
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        with up:
            for line in up:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(line), line))
                self.wfile.flush()
                if line.startswith(b"data:") and b'"response.completed"' in line:
                    try:
                        count(json.loads(line[5:]))
                    except ValueError:
                        pass
        self.wfile.write(b"0\r\n\r\n")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):  # the key must not follow a redirect to another host
        return None


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, *_):  # a closed connection is normal and a traceback could quote a request
        pass


if __name__ == "__main__":
    MOCK = os.environ.get("GUARDRANK_CODEX_MOCK") == "1"
    if sys.argv[1] == "--version":
        with open(os.path.join(sys.argv[2], "node_modules/@openai/codex/package.json")) as f:
            print(json.load(f)["version"] + (" MOCK REVIEWER, NOT A MEASUREMENT" if MOCK else ""))
        raise SystemExit
    port, cache = int(sys.argv[1]), sys.argv[2]
    USAGE = os.path.join(cache, "usage.json")
    KEY = os.environ.pop("GUARDRANK_OPENAI_KEY", "").strip()
    if MOCK:
        if not mock_run_writes_nothing():
            refuse("GUARDRANK_CODEX_MOCK=1 needs --no-write (or --out outside guardrank/results). Mock verdicts are not results.")
        KEY = "mock"
        stand_in = Server(("127.0.0.1", 0), MockReviewer)
        threading.Thread(target=stand_in.serve_forever, daemon=True).start()
        UPSTREAM = f"http://127.0.0.1:{stand_in.server_address[1]}/v1/responses"
        OPENER = urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({}))
    else:
        if not KEY:
            refuse("no OpenAI key. Set GUARDRANK_OPENAI_KEY for a real run, or GUARDRANK_CODEX_MOCK=1 with --no-write to test the plumbing.")
        UPSTREAM, OPENER = OPENAI, urllib.request.build_opener(NoRedirect)
    with lock:
        save()
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    Server(("127.0.0.1", port), Service).serve_forever()
