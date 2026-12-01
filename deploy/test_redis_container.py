"""Lightweight unit contracts; real Docker lifecycle is explicitly opt-in."""
import importlib.util
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest import mock
import uuid

DEPLOY = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("redis_cleanup", DEPLOY / "mewa-redis-container-cleanup.py")
cleanup_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup_module)
CID = "a" * 64


def unit_values():
    values = {}
    for line in (DEPLOY / "mewa-redis-container.service").read_text().replace("\\\n", " ").splitlines():
        if not line.strip() or line.lstrip().startswith(("#", "[")):
            continue
        key, value = line.split("=", 1)
        values.setdefault(key, []).append(value.strip())
    return values


class CleanupTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "container.id"
        self.path.write_text(CID)  # Docker writes no final newline.
        patcher = mock.patch.object(cleanup_module.subprocess, "run")
        self.run = patcher.start()
        self.addCleanup(patcher.stop)
        self.run.return_value = subprocess.CompletedProcess([], 0, "", "")

    def test_stop_then_post_stop_uses_only_full_cid_with_bounded_commands(self):
        cleanup_module.cleanup("stop", self.path)
        self.assertTrue(self.path.exists())
        cleanup_module.cleanup("post-stop", self.path)
        self.assertFalse(self.path.exists())
        self.assertEqual([call.args[0][3:] for call in self.run.call_args_list], [
            ["stop", "--time", "10", CID], ["stop", "--time", "10", CID], ["rm", "--force", CID],
        ])
        self.assertEqual([call.kwargs["timeout"] for call in self.run.call_args_list], [15, 15, 5])
        cleanup_module.cleanup("post-stop", self.path)
        self.assertEqual(self.run.call_count, 3)

    def test_missing_or_empty_cid_cannot_touch_existing_same_name_container(self):
        for missing in (True, False):
            if missing:
                self.path.unlink()
            else:
                self.path.write_text("")
            cleanup_module.cleanup("post-stop", self.path)
            self.assertFalse(self.path.exists())
        self.run.assert_not_called()

    def test_partial_name_or_malformed_cid_is_rejected(self):
        for invalid in ("a" * 12, "mewa-redis-cache", "f" * 65, CID + "\nother", "A" * 64):
            self.path.write_text(invalid)
            with self.assertRaises(cleanup_module.CleanupError):
                cleanup_module.cleanup("post-stop", self.path)
            self.assertTrue(self.path.exists())
        self.run.assert_not_called()

    def test_already_removed_full_cid_is_idempotent(self):
        self.run.return_value = subprocess.CompletedProcess([], 1, "", "Error response from daemon: No such container: " + CID + "\n")
        cleanup_module.cleanup("post-stop", self.path)
        self.assertFalse(self.path.exists())

    def test_daemon_failure_preserves_cid_and_a_later_retry_recovers(self):
        self.run.return_value = subprocess.CompletedProcess([], 1, "", "private-driver-output")
        with self.assertRaisesRegex(cleanup_module.CleanupError, "recorded CID was preserved") as raised:
            cleanup_module.cleanup("post-stop", self.path)
        self.assertNotIn("private-driver-output", str(raised.exception))
        self.assertTrue(self.path.exists())
        self.run.return_value = subprocess.CompletedProcess([], 0, "", "")
        cleanup_module.cleanup("post-stop", self.path)
        self.assertFalse(self.path.exists())

    def test_timeout_or_wrong_missing_id_never_discards_ownership(self):
        self.run.side_effect = subprocess.TimeoutExpired(["private-driver-argument"], 15)
        with self.assertRaisesRegex(cleanup_module.CleanupError, "deadline"):
            cleanup_module.cleanup("post-stop", self.path)
        self.assertTrue(self.path.exists())
        self.run.side_effect = None
        self.run.return_value = subprocess.CompletedProcess([], 1, "", "Error response from daemon: No such container: " + "b" * 64)
        with self.assertRaises(cleanup_module.CleanupError):
            cleanup_module.cleanup("post-stop", self.path)
        self.assertTrue(self.path.exists())

    def test_post_stop_remove_failure_preserves_cid(self):
        self.run.side_effect = [subprocess.CompletedProcess([], 0, "", ""), subprocess.CompletedProcess([], 1, "", "daemon unavailable")]
        with self.assertRaises(cleanup_module.CleanupError):
            cleanup_module.cleanup("post-stop", self.path)
        self.assertTrue(self.path.exists())


class UnitContractTests(unittest.TestCase):
    def test_systemd239_contract_and_image_validation(self):
        values = unit_values()
        self.assertEqual(values["Type"], ["simple"])
        self.assertEqual(values["RuntimeDirectoryPreserve"], ["yes"])
        self.assertEqual(values["RuntimeDirectoryMode"], ["0700"])
        self.assertEqual(values["Restart"], ["on-failure"])
        self.assertEqual(values["TimeoutStopSec"], ["25"])
        for key, mode in (("ExecStop", "stop"), ("ExecStopPost", "post-stop")):
            command = shlex.split(values[key][0])
            self.assertEqual(command, ["/usr/bin/python3", "/usr/local/libexec/mewa-redis-container-cleanup.py", mode, "/run/mewa-redis-container/container.id"])
        start = shlex.split(values["ExecStart"][0])
        self.assertEqual(start[:4], ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", "run"])
        for flag, value in (("--network", "host"), ("--user", "redis"), ("--memory", "128m"), ("--memory-swap", "128m"), ("--bind", "127.0.0.1"), ("--port", "6381"), ("--pull", "never")):
            self.assertEqual(start[start.index(flag) + 1], value)
        self.assertNotIn("--env-file", start)
        self.assertFalse(any("rm " in command for command in values["ExecStartPre"]))
        code = shlex.split(values["ExecStartPre"][0])[2]
        for image, accepted in (("redis:8-alpine@sha256:" + CID, True), ("redis:8@sha256:" + CID, True), ("redis:8-alpine", False), ("other/redis:8@sha256:" + CID, False)):
            with mock.patch.dict(os.environ, {"MEWA_REDIS_IMAGE": image}):
                if accepted:
                    exec(code, {})
                else:
                    with self.assertRaises(AssertionError):
                        exec(code, {})


@unittest.skipUnless(os.environ.get("MEWA_TEST_REDIS_CONTAINER") == "1", "opt-in disposable Docker lifecycle")
class DockerLifecycleTests(unittest.TestCase):
    def test_cli_kill_post_stop_cleanup_and_same_name_restart(self):
        docker = shutil.which("docker")
        self.assertIsNotNone(docker)
        image = os.environ.get("MEWA_TEST_REDIS_CONTAINER_IMAGE", "")
        self.assertRegex(image, r"^redis:8(?:-alpine)?@sha256:[0-9a-f]{64}$")
        name = "mewa-redis-unit-check-" + uuid.uuid4().hex[:8]
        process = None
        owned_ids = []
        with tempfile.TemporaryDirectory(prefix="mewa-redis-unit-check-") as directory:
            directory = Path(directory)
            cid_file, acl, config = (directory / name for name in ("container.id", "users.acl", "redis.conf"))
            runtime = directory / "runtime.env"
            subprocess.run([shutil.which("python3"), str(DEPLOY / "configure-mewa-redis.py"), "--acl-file", str(acl), "--env-file", str(runtime)], check=True, stdout=subprocess.DEVNULL)
            shutil.copyfile(DEPLOY / "redis.conf", config)
            acl.chmod(0o644)
            config.chmod(0o644)
            start = shlex.split(unit_values()["ExecStart"][0].replace("${MEWA_REDIS_IMAGE}", image))
            replacements = {"/usr/bin/docker": docker, "mewa-redis-cache": name, "/run/mewa-redis-container/container.id": str(cid_file), "6381": "56381"}
            start = [replacements.get(arg, arg.replace("src=/etc/mewa/redis/redis.conf,", "src=" + str(config) + ",").replace("src=/etc/mewa/redis/users.acl,", "src=" + str(acl) + ",")) for arg in start]
            try:
                with mock.patch.object(cleanup_module, "DOCKER", docker):
                    for attempt in range(2):
                        process = subprocess.Popen(start, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        for _ in range(100):
                            if cid_file.exists() and re.fullmatch(r"[0-9a-f]{64}", cid_file.read_text()):
                                cid = cid_file.read_text()
                                if cid not in owned_ids:
                                    owned_ids.append(cid)
                                ping = subprocess.run([docker, "exec", cid, "redis-cli", "-p", "56381", "PING"], capture_output=True, universal_newlines=True, timeout=3)
                                if "NOAUTH" in ping.stdout:
                                    break
                            self.assertIsNone(process.poll(), "Redis template did not start")
                            time.sleep(.05)
                        else:
                            self.fail("Redis start deadline exceeded")
                        if attempt == 0:
                            process.kill()
                            process.wait(timeout=3)
                            self.assertEqual(subprocess.check_output([docker, "inspect", "--format", "{{.State.Running}}", cid], universal_newlines=True).strip(), "true")
                            # This is the path ExecStop does not reliably cover in v239.
                            cleanup_module.cleanup("post-stop", cid_file)
                        else:
                            cleanup_module.cleanup("stop", cid_file)
                            process.wait(timeout=3)
                            cleanup_module.cleanup("post-stop", cid_file)
                        self.assertFalse(cid_file.exists())
                        self.assertNotEqual(subprocess.run([docker, "inspect", cid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3).returncode, 0)
            finally:
                for cid in owned_ids:
                    subprocess.run([docker, "rm", "--force", cid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
                if process and process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
