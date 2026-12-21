"""Drive helper/host.py the way the browser does. Usage: host_client.py '<json>' [cancel_after_seconds]"""
import json, struct, subprocess, sys, threading, time
from pathlib import Path

run = Path(__file__).resolve().parent.parent / "helper" / "run"
host = subprocess.Popen([str(run)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
body = sys.argv[1].encode()
host.stdin.write(struct.pack("=I", len(body)) + body)
host.stdin.flush()
if len(sys.argv) > 2:
    threading.Timer(float(sys.argv[2]), host.stdin.close).start()
last = None
while header := host.stdout.read(4):
    message = json.loads(host.stdout.read(struct.unpack("=I", header)[0]))
    shown = (message["type"], int((message.get("percent") or 0) // 20))
    if message["type"] != "progress" or shown != last:
        print(message, flush=True)
    last = shown
    if message["type"] in ("done", "error", "pong", "revealed"):
        host.stdin.close()
print("host exit", host.wait(10))
