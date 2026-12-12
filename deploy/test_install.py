import json
import subprocess
import sys
import tempfile
from unittest.mock import call, patch
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import install  # noqa: E402


class OriginForm(unittest.TestCase):
    def test_one_form_matches_what_a_browser_sends(self):
        for typed, expected in (("https://localhost:443", "https://localhost"), ("https://LOCALHOST", "https://localhost"), ("https://Baby.Example.org:8443/", "https://baby.example.org:8443"),
                                ("https://localhost/", "https://localhost"), ("https://[::1]:443", "https://[::1]")):
            self.assertEqual(install.normalize_origin(typed), expected, typed)
            self.assertEqual(install.normalize_origin(expected), expected)

    def test_a_bad_address_is_still_refused(self):
        with self.assertRaises(install.AnswerError):
            install.normalize_origin("http://localhost:443")

    def test_invalid_ports_and_hosts_return_an_answer_error(self):
        for address in ("https://localhost:bad", "https://localhost:65536", "https://localhost:0", "https://[::1"):
            with self.subTest(address=address), self.assertRaises(install.AnswerError):
                install.normalize_origin(address)

    def test_the_stored_origin_and_the_host_and_port_come_from_that_one_form(self):
        lines = dict(line.split("=", 1) for line in install.env_text("https://LOCALHOST:443", "UTC", 1, 1).splitlines() if line and not line.startswith("#"))
        self.assertEqual((lines["LITTLE_DAYS_ORIGIN"], lines["LITTLE_DAYS_HOST"], lines["LITTLE_DAYS_HTTPS_PORT"]), ("https://localhost", "localhost", "443"))


class SecretsStayOutOfGit(unittest.TestCase):
    def test_env_file_and_data_folder_are_ignored(self):
        root = Path(__file__).resolve().parent.parent
        if subprocess.run(["git", "rev-parse", "--is-inside-work-tree"], cwd=root, capture_output=True).returncode != 0:
            self.skipTest("not a git checkout")
        for path in (".env", "data/"):
            self.assertEqual(subprocess.run(["git", "check-ignore", "-q", path], cwd=root).returncode, 0, f"{path} is not ignored by git")


class AnswerChecks(unittest.TestCase):
    def test_origin_must_be_https_and_gives_a_host_and_a_port(self):
        self.assertEqual(install.origin_parts("https://localhost"), ("localhost", 443))
        self.assertEqual(install.origin_parts("https://baby.example.org:8443/"), ("baby.example.org", 8443))
        for bad in ("http://localhost", "localhost", "https://", "https://host/path", "https://user@host"):
            with self.assertRaises(install.AnswerError, msg=bad):
                install.origin_parts(bad)

    def test_username_follows_the_baby_buddy_account_rule(self):
        self.assertEqual(install.check_username(" river "), "river")
        for bad in ("", "has space", "x" * 151, "a/b"):
            with self.assertRaises(install.AnswerError, msg=bad):
                install.check_username(bad)

    def test_household_needs_one_owner_and_no_repeated_name(self):
        adults = [{"username": "river", "role": "owner"}, {"username": "wren", "role": "caregiver", "label": "Grandma"}]
        self.assertEqual(json.loads(install.household_text(adults)), {"adults": adults})
        with self.assertRaises(install.AnswerError):
            install.household_text([{"username": "wren", "role": "caregiver"}])
        with self.assertRaises(install.AnswerError):
            install.household_text([{"username": "river", "role": "owner"}, {"username": "river", "role": "owner"}])
        with self.assertRaises(install.AnswerError):
            install.household_text([])

    def test_passcode_uses_the_gateway_length_rule_after_normalizing(self):
        self.assertEqual(install.check_passcode("ten-chars!!"), "ten-chars!!")
        with self.assertRaises(install.AnswerError):
            install.check_passcode("short")
        with self.assertRaises(install.AnswerError):
            install.check_passcode("x" * 257)
        with self.assertRaises(install.AnswerError):
            install.check_passcode("abcdefghi")
        self.assertEqual(install.check_passcode("\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18\uff19\uff10"), "\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18\uff19\uff10")

    def test_role_and_child_name_have_simple_rules(self):
        self.assertEqual(install.check_role("owner"), "owner")
        with self.assertRaises(install.AnswerError):
            install.check_role("admin")
        self.assertEqual(install.check_child_name(" Juniper "), "Juniper")
        with self.assertRaises(install.AnswerError):
            install.check_child_name("  ")

    def test_birth_date_is_a_real_past_or_today_date(self):
        self.assertEqual(install.check_birth_date("2026-09-01"), "2026-09-01")
        for bad in ("2026-13-01", "09/01/2026", "", "2999-01-01"):
            with self.assertRaises(install.AnswerError, msg=bad):
                install.check_birth_date(bad)

    def test_the_computer_zone_is_a_valid_name_or_utc(self):
        self.assertEqual(install.check_zone(install.local_zone()), install.local_zone())

    def test_time_zone_must_be_a_real_name(self):
        self.assertEqual(install.check_zone("America/Chicago"), "America/Chicago")
        with self.assertRaises(install.AnswerError):
            install.check_zone("Mars/Base")


class WrittenFiles(unittest.TestCase):
    def test_env_file_has_the_settings_the_compose_file_reads_and_no_secret(self):
        text = install.env_text("https://baby.example.org:8443", "America/Chicago", 1000, 1001)
        lines = dict(line.split("=", 1) for line in text.splitlines() if line and not line.startswith("#"))
        self.assertEqual(lines["COMPOSE_FILE"], "compose.sqlite.yaml")
        self.assertEqual(lines["LITTLE_DAYS_ORIGIN"], "https://baby.example.org:8443")
        self.assertEqual((lines["LITTLE_DAYS_HOST"], lines["LITTLE_DAYS_HTTPS_PORT"]), ("baby.example.org", "8443"))
        self.assertEqual((lines["TZ"], lines["LITTLE_DAYS_UID"], lines["LITTLE_DAYS_GID"]), ("America/Chicago", "1000", "1001"))
        self.assertEqual(lines["LITTLE_DAYS_BIND"], "127.0.0.1")
        self.assertNotIn("KEY", text.replace("LITTLE_DAYS_ANTHROPIC_API_KEY", ""))

    def test_household_goes_only_to_the_new_database_via_stdin(self):
        adults = [{"username": "river", "role": "owner"}, {"username": "wren", "role": "caregiver"}]
        with patch.object(install, "compose") as compose:
            install.step_create_accounts(adults)
        expected = install.household_text(adults)
        self.assertEqual(compose.call_args_list, [
            call("run", "--rm", "--no-deps", "-T", "gateway", "node", "server/init-local.ts", mode, stdin=expected)
            for mode in ("--dry-run", "--apply")
        ])

    def test_fresh_install_cannot_overwrite_either_generation_of_data(self):
        answers = {"origin": "https://localhost", "zone": "UTC", "adults": [{"username": "river", "role": "owner"}]}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.object(install, "ROOT", root), patch.object(install, "DATA", root / "data"):
                install.prepare_files(answers)
                self.assertEqual(list((root / "data").iterdir()), [root / "data/gateway"])
                self.assertEqual((root / ".env").stat().st_mode & 0o777, 0o600)
                self.assertEqual((root / "data/gateway").stat().st_mode & 0o777, 0o700)
                (root / ".env").rename(root / "saved")
                with self.assertRaises(SystemExit):
                    install.prepare_files(answers)
                self.assertFalse((root / ".env").exists())

    def test_preview_validates_the_compose_file_without_creating_data(self):
        with patch.object(sys, "argv", ["install.py", "--dry-run"]), patch.object(install, "prepare_files") as write, \
                patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
            self.assertEqual(install.main(), 0)
            write.assert_not_called()
            self.assertIn("compose.sqlite.yaml", run.call_args.args[0])
            self.assertIn("config", run.call_args.args[0])

    def test_build_failure_leaves_no_install_to_block_a_retry(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(install, "ROOT", Path(tmp)), \
                patch.object(install, "DATA", Path(tmp) / "data"), \
                patch.object(install, "compose", side_effect=[subprocess.CompletedProcess([], 0, stdout=""), install.StepError("build", "offline")]):
            with self.assertRaises(install.StepError):
                install.build_and_prepare({"origin": "https://localhost", "zone": "UTC"})
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_existing_containers_block_a_second_fresh_install_before_build(self):
        with patch.object(install, "check_new_install"), patch.object(install, "compose") as compose:
            compose.return_value.stdout = "existing-container"
            with self.assertRaisesRegex(SystemExit, "already has containers"):
                install.build_and_prepare({"origin": "https://localhost"})
            compose.assert_called_once_with("ps", "--all", "--quiet", origin="https://localhost")

    def test_migration_does_not_reuse_the_legacy_docker_project(self):
        def project(file):
            lines = (install.ROOT / file).read_text(encoding="utf-8").splitlines()
            return next(line for line in lines if line.startswith("name: "))
        self.assertNotEqual(project("compose.yaml"), project(install.COMPOSE_FILE))


class StepOrder(unittest.TestCase):
    def test_a_failing_step_stops_the_run_and_later_steps_never_start(self):
        ran = []
        steps = [("one", lambda: ran.append("one")), ("two", lambda: (_ for _ in ()).throw(install.StepError("two", "broke"))), ("three", lambda: ran.append("three"))]
        with self.assertRaises(install.StepError):
            install.run_steps(steps)
        self.assertEqual(ran, ["one"])


class SampleData(unittest.TestCase):
    def test_load_sample_never_generates_overlapping_sleeps_or_feeds_across_dst(self):
        import importlib.util
        import random
        from datetime import datetime, timedelta, timezone
        from pathlib import Path
        from zoneinfo import ZoneInfo

        spec = importlib.util.spec_from_file_location("load_sample", Path(__file__).resolve().parents[1] / "sample" / "load_sample.py")
        load_sample = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(load_sample)

        for zone_name in ("America/Chicago", "America/Santiago", "UTC"):
            zone = ZoneInfo(zone_name)
            rng = random.Random(2026)
            for kind in ("sleep", "feed"):
                spans = []
                start_day = datetime(2026, 1, 1, tzinfo=zone)
                for offset in range(366):
                    day = start_day + timedelta(days=offset)
                    for event in load_sample.day_events(day, rng):
                        if event["type"] == kind:
                            s = event["start"].astimezone(timezone.utc)
                            e = event["end"].astimezone(timezone.utc)
                            self.assertLess(s, e, f"{zone_name} {day.date()} {kind} inverted")
                            spans.append((s, e))
                spans.sort()
                for i in range(1, len(spans)):
                    self.assertLessEqual(
                        spans[i - 1][1],
                        spans[i][0],
                        f"{zone_name} {kind} overlap: {spans[i - 1]} vs {spans[i]}",
                    )


if __name__ == "__main__":
    unittest.main()
