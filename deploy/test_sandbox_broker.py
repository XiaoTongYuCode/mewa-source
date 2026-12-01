"""Validate the root broker's command boundary without requiring Docker/root."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("broker", Path(__file__).with_name("sandbox-broker.py"))
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)
JOB = "mewa-job-12345678-1234-1234-1234-123456789abc"


class CommandBoundaryTests(unittest.TestCase):
    def test_fixed_runtime_protocol(self):
        self.assertEqual(broker.validate(["create", "--name", JOB] + broker.FLAGS), JOB)
        for prefix in [["start", "--attach", "--interactive"], ["inspect", "--format", "{{json .State}}"], ["rm", "--force", "--volumes"]]:
            self.assertEqual(broker.validate(prefix + [JOB]), JOB)

    def test_cannot_expand_container_privileges(self):
        command = ["create", "--name", JOB] + broker.FLAGS
        for old, new in [("--network=none", "--network=host"), ("--user=65534:65534", "--user=0"), ("--read-only", "--privileged"), (broker.IMAGE, "alpine"), ("--memory=128m", "--memory=8g")]:
            with self.subTest(option=new), self.assertRaises(ValueError):
                broker.validate([new if value == old else value for value in command])
        with self.assertRaises(ValueError):
            broker.validate(command[:3] + ["--volume=/:/host"] + command[3:])

    def test_cannot_control_other_containers_or_run_arbitrary_commands(self):
        for command in [["rm", "--force", "--volumes", "searxng"], ["rm", "--force", "--volumes", JOB + ";id"], ["exec", JOB, "sh"], ["system", "prune", "--force"], ["run", "alpine"], ["info", "--format", "{{json .}}", "--host=tcp://example.test"], None, [123]]:
            with self.subTest(command=command), self.assertRaises(ValueError):
                broker.validate(command)


if __name__ == "__main__":
    unittest.main()
