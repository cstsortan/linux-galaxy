#!/usr/bin/env python3
"""Serve the site locally. Like `python3 -m http.server`, but every response must be revalidated,
so a rebuilt dataset is never mixed with year chunks the browser cached from the previous build."""
import functools
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(ThreadingHTTPServer):
    request_queue_size = 64  # the page asks for every year at once


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8137
    site = Path(__file__).resolve().parent.parent / "site"
    print(f"Linux as a galaxy: http://localhost:{port}  (Ctrl-C to stop)", flush=True)
    try:
        Server(("127.0.0.1", port), functools.partial(Handler, directory=str(site))).serve_forever()
    except KeyboardInterrupt:
        pass
