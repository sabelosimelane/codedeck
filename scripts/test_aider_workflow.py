"""Offline regression tests for the opt-in Aider workflow adapter."""
import importlib.util
from pathlib import Path
import unittest
import subprocess
import tempfile
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location(
    "aider_workflow", Path(__file__).with_name("aider-workflow.py")
)
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class FakeNativeFileMentions:
    def check_for_file_mentions(self, content):
        return None


class WorkflowTests(unittest.TestCase):
    def test_exact_deepseek_bash_call(self):
        raw = '<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="bash"> <｜｜DSML｜｜ parameter name="command" string="true">printf hello</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>'
        self.assertEqual(adapter.decode_shell_calls(raw), ["printf hello"])
        self.assertEqual(adapter.decode_shell_calls("example: " + raw), [])
        self.assertEqual(adapter.decode_shell_calls(raw.replace('name="bash"', 'name="other"')), [])
        self.assertEqual(adapter.decode_shell_calls(raw.replace("printf hello", "<｜｜DSML｜｜ invalid>")), [])

    def test_shell_feedback_and_no_duplicates_on_reflection(self):
        commands = []
        coder = SimpleNamespace(
            shell_commands=["printf hello", "printf hello"],
            partial_response_content="",
            root="/workspace",
            io=SimpleNamespace(tool_output=lambda *a: None, tool_error=lambda *a: None,
                               add_to_input_history=lambda *a: None),
            reflected_message=None,
        )
        def run(command, **kwargs):
            commands.append((command, kwargs["cwd"]))
            return 0, "hello"
        adapter.execute_shell_commands(coder, run)
        self.assertEqual(commands, [("printf hello", "/workspace")])
        self.assertIn("exit 0", coder.reflected_message)
        self.assertIn("hello", coder.reflected_message)
        self.assertEqual(coder.shell_commands, [])

    def test_shell_batch_validates_all_native_dsml_before_execution(self):
        invocation = '<｜｜DSML｜｜ invoke name="bash"> <｜｜DSML｜｜ parameter name="command" string="true">{command}</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke>'
        envelope = (
            '<｜｜DSML｜｜ calls> '
            + invocation.format(command="printf one")
            + " "
            + invocation.format(command="printf two")
            + ' </｜｜DSML｜｜ calls>'
        )
        commands = []

        def run(command, **kwargs):
            commands.append(command)
            return 0, ""

        def coder_for(native, raw):
            return SimpleNamespace(
                shell_commands=native,
                partial_response_content=raw,
                root="/workspace",
                io=SimpleNamespace(tool_output=lambda *a: None, tool_error=lambda *a: None,
                                   add_to_input_history=lambda *a: None),
                reflected_message=None,
            )

        coder = coder_for([envelope], "```bash\n" + envelope + "\n```")
        adapter.execute_shell_commands(coder, run)
        self.assertEqual(commands, ["printf one", "printf two"])
        self.assertIn("exit 0", coder.reflected_message)

        malformed = (
            "ls; sed file</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke>",
            "printf 'quoted " + envelope + "'",
            envelope.replace('name="bash"', 'name="other"', 1),
            envelope + " ; echo trailing",
            envelope.replace("｜", "|"),
        )
        for command in malformed:
            commands.clear()
            coder = coder_for(["printf before", command], "```bash\n" + command + "\n```")
            adapter.execute_shell_commands(coder, run)
            self.assertEqual(commands, [])
            self.assertEqual(coder.shell_commands, [])
            self.assertIn("markup was rejected", coder.reflected_message)

        # A quoted DSML example outside a bash fence cannot authorize the
        # otherwise valid commands in the same response.
        commands.clear()
        coder = coder_for(["printf before"], "Example: " + envelope + "\n```bash\nprintf before\n```")
        adapter.execute_shell_commands(coder, run)
        self.assertEqual(commands, [])
        self.assertIn("markup was rejected", coder.reflected_message)

    def test_failed_empty_output_is_feedback(self):
        coder = SimpleNamespace(
            shell_commands=["false"], partial_response_content="", root="/workspace",
            io=SimpleNamespace(tool_output=lambda *a: None, tool_error=lambda *a: None,
                               add_to_input_history=lambda *a: None),
            reflected_message=None,
        )
        adapter.execute_shell_commands(coder, lambda *args, **kw: (1, ""))
        self.assertIn("exit 1", coder.reflected_message)

    def test_completion_belongs_to_current_iteration(self):
        self.assertTrue(adapter.has_signal("first\n[[CDW:50739112-1:CONTINUE]]", "50739112-1"))
        self.assertFalse(adapter.has_signal("[[CDW:50739112-2:CONTINUE]]", "50739112-1"))
        self.assertFalse(adapter.has_signal("[[CDW:50739112-1:QUESTIONS]]", "50739112-1"))
        self.assertFalse(adapter.has_signal("Example: [[CDW:50739112-1:CONTINUE]]", "50739112-1"))
        self.assertFalse(adapter.has_signal("[[CDW:50739112-1:READY]]", "50739112-1"))

    def test_reflection_runs_real_shell_then_finishes_and_reset_is_native(self):
        class FakeCoder(FakeNativeFileMentions):
            max_reflections = 3
            reflected_message = None
            root = None
            partial_response_content = ""
            def __init__(self):
                self.messages = []
                self.errors = []
                self.shell_commands = []
                self.io = SimpleNamespace(tool_output=lambda *a: None,
                    tool_error=self.errors.append, add_to_input_history=lambda *a: None)
            def run_one(self, message, preproc):
                if message == "/clear":
                    self.messages.append(message)
                    return
                for _ in range(self.max_reflections):
                    self.reflected_message = None
                    list(self.send_message(message))
                    if not self.reflected_message:
                        break
                    message = self.reflected_message
            def send_message(self, message):
                self.messages.append(message)
                if len(self.messages) == 1:
                    self.partial_response_content = "Checking the shell.\n[[CDW:50739112-1:COMPLETE]]"
                    self.shell_commands = ["printf hello"]
                    self.run_shell_commands()
                else:
                    self.partial_response_content = "[[CDW:50739112-1:COMPLETE]]"
                yield self.partial_response_content
            def run_shell_commands(self):
                raise AssertionError("workflow must use adapter shell")

        def run(command, **kwargs):
            result = subprocess.run(command, cwd=kwargs["cwd"], shell=True,
                                    text=True, capture_output=True)
            return result.returncode, result.stdout

        adapter.install_adapter(FakeCoder, run)
        with tempfile.TemporaryDirectory() as directory:
            coder = FakeCoder()
            coder.root = directory
            coder.run_one("Iteration identifier: 50739112-1", True)
            self.assertEqual(len(coder.messages), 2)
            self.assertIn("exit 0", coder.messages[1])
            self.assertIn("hello", coder.messages[1])
            self.assertEqual(coder.errors, [])
            self.assertEqual(coder.max_reflections, 3)
            coder.run_one("/clear", True)
            self.assertEqual(coder.messages[-1], "/clear")

    def test_final_marker_is_only_published_after_shell_and_final_response(self):
        signal = "[[CDW:50739112-1:COMPLETE]]"
        output = []

        class FakeCoder(FakeNativeFileMentions):
            max_reflections = 3
            reflected_message = None
            root = "/workspace"
            stream = True
            verbose = True
            partial_response_content = ""
            def __init__(self):
                self.calls = 0
                self.shell_commands = []
                self.io = SimpleNamespace(assistant_output=lambda value, **kw: output.append(value),
                    tool_output=lambda *values, **kw: output.extend(values),
                    tool_error=lambda *values, **kw: output.extend(values),
                    add_to_input_history=lambda *a: None)
            def run_one(self, message, preproc):
                for _ in range(2):
                    self.reflected_message = None
                    list(self.send_message(message))
                    if not self.reflected_message:
                        break
            def send_message(self, message):
                self.calls += 1
                self.partial_response_content = signal
                self.io.assistant_output(signal)
                if self.calls == 1:
                    self.shell_commands = ["echo " + signal]
                    self.run_shell_commands()
                yield self.partial_response_content
            def run_shell_commands(self):
                raise AssertionError("workflow must use adapter shell")

        def run(command, **kwargs):
            self.assertFalse(any(signal in value for value in output))
            output.append("shell executed")
            return 0, signal

        adapter.install_adapter(FakeCoder, run)
        coder = FakeCoder()
        coder.run_one("Iteration identifier: 50739112-1", True)
        self.assertEqual(output[-1], signal)
        self.assertEqual(sum(signal in value for value in output), 1)
        self.assertLess(output.index("shell executed"), output.index(signal))
        self.assertTrue(coder.stream)
        self.assertTrue(coder.verbose)

    def test_suppress_rendered_final_markers_preserves_questions(self):
        question = "[[CDW:50739112-1:QUESTIONS]]"
        for marker in ("[[CDW:50739112-1:COMPLETE]]",
                       "[CDW:50739112-1:COMPLETE]",
                       "[ [ C D W : 50739112-1 : CONTINUE ] ]",
                       "[[CDW:50739112-1:NEEDS_INPUT]]"):
            self.assertEqual(adapter.hide_final_signals(marker + "\n" + question).splitlines()[-1], question)
            self.assertNotIn(marker, adapter.hide_final_signals(marker))

    def test_missing_signal_reports_bounded_failure(self):
        class FakeCoder(FakeNativeFileMentions):
            max_reflections = 3
            partial_response_content = ""
            reflected_message = None
            def __init__(self):
                self.calls = 0
                self.errors = []
                self.io = SimpleNamespace(tool_error=self.errors.append)
            def run_one(self, message, preproc):
                for _ in range(self.max_reflections + 1):
                    self.reflected_message = None
                    list(self.send_message(message))
                    if not self.reflected_message:
                        break
            def send_message(self, message):
                self.calls += 1
                self.partial_response_content = "still working"
                yield self.partial_response_content
            def run_shell_commands(self):
                return ""

        adapter.install_adapter(FakeCoder, lambda *a, **kw: (0, ""))
        coder = FakeCoder()
        coder.run_one("Iteration identifier: 50739112-1", True)
        self.assertEqual(coder.calls, 65)
        self.assertEqual(coder.max_reflections, 3)
        self.assertIn("without a final iteration signal", coder.errors[0])
        self.assertIsNone(coder.codedeck_iteration)

    def test_model_shell_mentions_do_not_preempt_shell_execution(self):
        raw = '<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="bash"> <｜｜DSML｜｜ parameter name="command" string="true">cat shell-only.txt</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>'

        class FakeCoder:
            codedeck_iteration = "50739112-1"
            reflected_message = None
            partial_response_content = ""
            def __init__(self):
                self.checked = []
                self.executions = []
            def run_one(self, message, preproc):
                pass
            def check_for_file_mentions(self, content):
                self.checked.append(content)
                if "shell-only.txt" in content:
                    return "Added unwanted file"
            def send_message(self, message):
                self.partial_response_content = message
                self.reflected_message = self.check_for_file_mentions(message)
                if not self.reflected_message:
                    self.executions.append(message)
                yield message
            def run_shell_commands(self):
                pass

        adapter.install_adapter(FakeCoder, lambda *a, **kw: (0, ""))
        for response in (raw, "```bash\ncat shell-only.txt\n```"):
            coder = FakeCoder()
            list(coder.send_message(response))
            self.assertEqual(len(coder.executions), 1)
            self.assertNotIn("shell-only.txt", coder.checked[-1])
            # A file explicitly requested by the user still goes through Aider.
            coder.check_for_file_mentions("Please add shell-only.txt")
            self.assertEqual(coder.checked[-1], "Please add shell-only.txt")

        coder = FakeCoder()
        mixed = (
            "Edit wanted.txt.\n"
            "script.sh\n```bash\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```\n"
            "```bash\ncat shell-only.txt\n```\n"
            "Review prose.txt."
        )
        list(coder.send_message(mixed))
        self.assertIn("wanted.txt", coder.checked[-1])
        self.assertIn("script.sh", coder.checked[-1])
        self.assertIn("<<<<<<< SEARCH", coder.checked[-1])
        self.assertIn("prose.txt", coder.checked[-1])
        self.assertNotIn("shell-only.txt", coder.checked[-1])

        coder = FakeCoder()
        coder.codedeck_iteration = None
        list(coder.send_message(raw))
        self.assertIn("shell-only.txt", coder.checked[-1])
        self.assertEqual(coder.executions, [])

    def test_reset_passes_through_without_autonomy(self):
        self.assertIsNone(adapter.iteration_identifier("/clear"))
        self.assertEqual(adapter.iteration_identifier("Iteration identifier: 50739112-1"), "50739112-1")
        corrections = (
            "Fix the note. Then emit your final signal again using the iteration identifier 50739112-1. Construct it by joining these parts without spaces:",
            "CodeDeck: the signal identifier you emitted did not match the current iteration. Do not redo any work — emit your final signal again using the exact iteration identifier 50739112-1. Construct the signal by joining these parts without spaces:",
            "yes\n\nCodeDeck: from here on in this pass, use the iteration identifier 50739112-1 in your signal and your questions marker, in place of the earlier one.",
        )
        for correction in corrections:
            self.assertEqual(adapter.iteration_identifier(correction), "50739112-1")
        self.assertIsNone(adapter.iteration_identifier("using the iteration identifier 50739112-1"))


if __name__ == "__main__":
    unittest.main()
