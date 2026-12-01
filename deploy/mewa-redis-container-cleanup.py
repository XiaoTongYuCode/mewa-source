#!/usr/bin/env python3
"""Bounded stop/removal of only the full CID recorded by this service start."""
import argparse
from pathlib import Path
import re
import subprocess
import sys

DOCKER = "/usr/bin/docker"
SOCKET = "unix:///var/run/docker.sock"


class CleanupError(Exception):
    pass


def docker_command(arguments, cid, timeout):
    try:
        result = subprocess.run(
            [DOCKER, "--host", SOCKET] + arguments + [cid],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
            universal_newlines=True, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise CleanupError("Redis container cleanup could not reach Docker within its deadline") from None
    if result.returncode == 0:
        return
    missing = r"(?:Error response from daemon: |Error: )?No such container: " + re.escape(cid)
    if re.fullmatch(missing, result.stderr.strip()):
        return
    # Do not print arbitrary Docker stderr or accept a daemon failure as absence.
    raise CleanupError("Redis container cleanup failed; the recorded CID was preserved")


def cleanup(mode, cid_file):
    try:
        with cid_file.open() as handle:
            cid = handle.read(129).strip()
    except FileNotFoundError:
        return
    except OSError:
        raise CleanupError("Redis container CID could not be read") from None
    if cid and not re.fullmatch(r"[0-9a-f]{64}", cid):
        raise CleanupError("Redis container CID must be a complete Docker ID")
    if cid:
        docker_command(["stop", "--time", "10"], cid, 15)
        if mode == "post-stop":
            # Also remove a successfully created container that never started.
            docker_command(["rm", "--force"], cid, 5)
    if mode == "post-stop":
        # Preserve on any Docker failure so a later retry still has ownership proof.
        try:
            cid_file.unlink()
        except FileNotFoundError:
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("stop", "post-stop"))
    parser.add_argument("cid_file", type=Path)
    args = parser.parse_args()
    try:
        cleanup(args.mode, args.cid_file)
    except (CleanupError, OSError) as error:
        print(str(error) if isinstance(error, CleanupError) else "Redis container CID cleanup failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
