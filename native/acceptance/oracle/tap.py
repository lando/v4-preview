#!/usr/bin/env python3
"""Recording unix-socket tap: tap.py LISTEN TARGET OUTDIR. Records raw request/response bytes per connection."""
import os, socket, sys, threading, time
listen, target, out = sys.argv[1:4]
os.makedirs(out, exist_ok=True)
s = socket.socket(socket.AF_UNIX); s.bind(listen); os.chmod(listen, 0o600); s.listen(256)
n = 0
def pump(a, b, path):
    with open(path, 'wb', buffering=0) as f:
        try:
            while True:
                d = a.recv(65536)
                if not d: break
                f.write(d); b.sendall(d)
        except OSError: pass
    try: b.shutdown(socket.SHUT_WR)
    except OSError: pass
while True:
    c, _ = s.accept(); n += 1
    u = socket.socket(socket.AF_UNIX); u.connect(target)
    base = f'{out}/{n:05d}'
    threading.Thread(target=pump, args=(c, u, base + '.req'), daemon=True).start()
    threading.Thread(target=pump, args=(u, c, base + '.res'), daemon=True).start()
