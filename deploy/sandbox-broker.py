#!/usr/bin/python3
"""Narrow local Docker broker: no Docker socket or general root command for Mewa.

Run as root with /run/mewa-sandbox owned by root:mewa (0750). The application
uses sandbox-client.py as its PATH's `docker`. Only the fixed runtime protocol
below is accepted; Python source travels to a no-network ephemeral container.
"""
import json
import os
import re
import socket
import socketserver
import struct
import subprocess
import pwd
import threading
import tempfile
import resource

SOCKET = "/run/mewa-sandbox/docker.sock"
IMAGE = "python:3.12-alpine"
NAME = re.compile(r"^mewa-job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
ENV = {"PATH": "/usr/bin:/bin", "HOME": "/var/empty", "DOCKER_HOST": "unix:///var/run/docker.sock", "DOCKER_CONFIG": "/var/empty"}
PROXIES = ["--env=" + name + "=" for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY"] for name in [key, key.lower()]]
FLAGS = ["--label", "mewa.agent-job=true", "--pull=never", "--interactive", "--network=none", "--read-only", "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--cpus=0.5", "--memory=128m", "--memory-swap=128m", "--pids-limit=32", "--ulimit=nofile=64:64", "--ulimit=core=0", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777", "--ipc=none", "--log-driver=none", "--no-healthcheck", "--workdir=/tmp", "--env=HOME=/tmp"] + PROXIES + ["--entrypoint=python", IMAGE, "-I", "-B", "-"]
gate = threading.Lock()

def validate(args):
    if not isinstance(args, list) or not all(isinstance(v, str) for v in args):
        raise ValueError("invalid command")
    if args in [["info", "--format", "{{json .}}"], ["image", "inspect", IMAGE]]:
        return None
    if len(args) == len(FLAGS) + 3 and args[:2] == ["create", "--name"] and NAME.fullmatch(args[2]) and args[3:] == FLAGS:
        return args[2]
    for prefix in [["start", "--attach", "--interactive"], ["inspect", "--format", "{{json .State}}"], ["rm", "--force", "--volumes"]]:
        if len(args) == len(prefix) + 1 and args[:-1] == prefix and NAME.fullmatch(args[-1]):
            return args[-1]
    raise ValueError("command denied")

def invoke(args, source="", timeout=5):
    def limits():
        resource.setrlimit(resource.RLIMIT_FSIZE, (262144, 262144))
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        result = subprocess.run(["/usr/bin/docker"] + args, input=source.encode("utf8"), stdout=stdout, stderr=stderr, env=ENV, timeout=timeout, preexec_fn=limits)
        stdout.seek(0); stderr.seek(0)
        result.stdout = stdout.read(262144).decode("utf8", "replace")
        result.stderr = stderr.read(262144).decode("utf8", "replace")
        return result

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            _, uid, _ = struct.unpack("3i", self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != pwd.getpwnam("mewa").pw_uid:
                raise ValueError("caller denied")
            raw = self.rfile.readline(150000)
            if not raw.endswith(b"\n"):
                raise ValueError("oversize request")
            data = json.loads(raw.decode("utf8"))
            args = data.get("args")
            name = validate(args)
            source = data.get("input", "")
            if not isinstance(source, str) or len(source.encode("utf8")) > 65536 or (source and args[0] != "start"):
                raise ValueError("invalid input")
            if name and args[0] not in ["create", "rm"]:
                label = invoke(["inspect", "--format", '{{index .Config.Labels "mewa.agent-job"}}', name])
                if label.returncode or label.stdout.strip() != "true":
                    raise ValueError("container denied")
            if args[0] == "create":
                # Bound jobs even if a compromised client races multiple requests.
                with gate:
                    active = invoke(["ps", "-aq", "--filter", "label=mewa.agent-job=true"])
                    if active.returncode or active.stdout.strip():
                        raise ValueError("sandbox busy")
                    result = invoke(args)
            else:
                result = invoke(args, source, None if args[0] == "start" else 5)
            reply = {"stdout": result.stdout[:262144], "stderr": result.stderr[:262144], "exitCode": result.returncode}
        except subprocess.TimeoutExpired:
            if name and args[0] == "start":
                invoke(["rm", "--force", "--volumes", name])
            reply = {"stdout": "", "stderr": "sandbox timed out", "exitCode": 124}
        except Exception:
            reply = {"stdout": "", "stderr": "sandbox request denied", "exitCode": 1}
        try:
            self.wfile.write((json.dumps(reply) + "\n").encode("utf8"))
        except (BrokenPipeError, ConnectionResetError):
            pass

class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

if __name__ == "__main__":
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chown(SOCKET, 0, pwd.getpwnam("mewa").pw_gid)
        os.chmod(SOCKET, 0o660)
        server.serve_forever()
