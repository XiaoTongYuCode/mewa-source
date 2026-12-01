#!/usr/bin/python3
import json
import socket
import sys

with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(None if sys.argv[1:2] == ["start"] else 20)
    client.connect("/run/mewa-sandbox/docker.sock")
    source = sys.stdin.read(65537) if sys.argv[1:2] == ["start"] else ""
    client.sendall((json.dumps({"args": sys.argv[1:], "input": source}) + "\n").encode("utf8"))
    reply = json.loads(client.makefile("rb").readline(2100000).decode("utf8"))
    sys.stdout.write(reply["stdout"])
    sys.stderr.write(reply["stderr"])
    sys.exit(reply["exitCode"])
