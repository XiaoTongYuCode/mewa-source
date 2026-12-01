#!/usr/bin/env python3
"""Create new private Redis ACL/environment files without emitting credentials."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import secrets
from urllib.parse import urlsplit, urlunsplit


def configure(acl_file: Path, env_file: Path, namespace: str, endpoint: str) -> None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9:_-]{0,95}", namespace):
        raise ValueError("Invalid Redis namespace")
    target = urlsplit(endpoint)
    if (target.scheme not in ("redis", "rediss") or not target.hostname
            or target.username is not None or target.password is not None
            or target.port is None or not 1 <= target.port <= 65535
            or target.path not in ("", "/0") or target.query or target.fragment
            or not re.fullmatch(r"[A-Za-z0-9.\-:\[\]]+", target.netloc)):
        raise ValueError("Endpoint must be a Redis URL without credentials, using database 0")
    if acl_file.resolve() == env_file.resolve() or any(os.path.lexists(path) for path in (acl_file, env_file)):
        raise ValueError("Refusing to replace an existing Redis configuration file")
    password = secrets.token_urlsafe(32)
    digest = hashlib.sha256(password.encode()).hexdigest()
    commands = "+hello +auth +ping +quit +client|setname +client|setinfo +eval +get +set +hget +hmget +hset +pexpire +publish +subscribe +unsubscribe"
    acl = f"user default off\nuser mewa on #{digest} ~{namespace}:* &{namespace}:* -@all {commands}\n"
    connection = urlunsplit((target.scheme, f"mewa:{password}@{target.netloc}", "/0", "", ""))
    environment = f"MEWA_REDIS_URL={connection}\nMEWA_REDIS_NAMESPACE={namespace}\n"
    created = []
    try:
        for path, content in ((acl_file, acl), (env_file, environment)):
            descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            created.append(path)
            with os.fdopen(descriptor, "w") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
    except BaseException:
        for path in created:
            path.unlink(missing_ok=True)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--acl-file", type=Path, required=True)
    parser.add_argument("--env-file", type=Path, required=True)
    parser.add_argument("--namespace", default="mewa:production:v1")
    parser.add_argument("--endpoint", default="redis://127.0.0.1:6381/0")
    args = parser.parse_args()
    try:
        configure(args.acl_file, args.env_file, args.namespace, args.endpoint)
    except (OSError, ValueError):
        parser.exit(1, "Redis configuration was not created; check new paths and endpoint settings.\n")
    print("Redis ACL and runtime environment created; credentials were not printed.")


if __name__ == "__main__":
    main()
