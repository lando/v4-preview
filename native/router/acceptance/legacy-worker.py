"""A host-proxy worker with a chosen protocol version. ENDPOINT is a socket path or http://127.0.0.1:PORT.
MODE: ready | deaf (accepts shutdown, keeps running) | stubborn (also ignores SIGTERM) | impostor (another pid)."""
import http.server, json, os, signal, socketserver, sys, threading
endpoint, app, version, control, mode, log = sys.argv[1:7]
pid = os.getpid()
def note(text):
    with open(log, "a") as out: out.write(text + "\n")
if mode == "stubborn": signal.signal(signal.SIGTERM, lambda *_: note("TERM"))
elif mode == "deaf": signal.signal(signal.SIGTERM, lambda *_: (note("TERM"), os._exit(0)))
class Handler(http.server.BaseHTTPRequestHandler):
    def address_string(self): return "local"
    def log_message(self, *_): pass
    def answer(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code); self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def proven(self):
        if self.headers.get("x-lando-host-proxy-control") == control: return True
        self.answer(401, {}); return False
    def do_GET(self):
        if not self.proven(): return
        note("identify")
        self.answer(200, {"appId": app, "sessionId": "old", "pid": 4 if mode == "impostor" else pid, "protocolVersion": int(version),
            "transport": "tcp-host-gateway" if endpoint.startswith("http") else "unix-socket"})
    def do_POST(self):
        if not self.proven(): return
        note("shutdown"); self.answer(202, {})
        if mode == "ready": threading.Timer(0.1, lambda: os._exit(0)).start()
if endpoint.startswith("http"):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", int(endpoint.rsplit(":", 1)[1])), Handler)
else:
    class Unix(socketserver.ThreadingMixIn, socketserver.UnixStreamServer): daemon_threads = True
    server = Unix(endpoint, Handler)
note(f"pid {pid}")
server.serve_forever()
