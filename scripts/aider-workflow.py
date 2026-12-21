#!/usr/bin/env python3
"""Opt-in CodeDeck workflow mode for an existing Aider installation.

Normal Aider prompts, edits and slash commands remain in Aider's CLI. This
adapter grants autonomous execution of explicit model shell requests and
continues the workflow after each completed turn until its own signal.
"""

import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

DSML = "｜｜DSML｜｜"
DSML_MARKUP = re.compile(r"[|｜]{2}DSML[|｜]{2}|</?\s*DSML(?:\s|>)", re.I)
CALLS = re.compile(r"<" + DSML + r"\s+calls>\s*(.*?)\s*</" + DSML + r"\s+calls>", re.S)
BASH_CALL = re.compile(
    r"<" + DSML + r'\s+invoke\s+name="bash">\s*'
    r"<" + DSML + r'\s+parameter\s+name="command"\s+string="true">(.*?)</'
    + DSML + r"\s+parameter>\s*</" + DSML + r"\s+invoke>\s*", re.S
)
GUIDANCE = (
    "You are running in Aider autonomous workflow mode. Use Aider's normal "
    "SEARCH/REPLACE edits. For a shell command you need to execute, emit only "
    "complete commands in a fenced bash block, one command per line. Do not "
    "use tool-call markup or invent tool APIs. The runtime executes explicit "
    "shell commands and returns their output and exit status. Continue the "
    "workflow using that evidence. Use targeted source reads and do not add files "
    "merely to inspect them. Start actionable changes and tests once you have "
    "enough evidence; avoid dumping unrelated files into the context. "
    "Follow the worktree and permission limits "
    "in the workflow instructions. Print the requested final iteration signal "
    "only after all work and validation for that status are finished."
)


def decode_shell_calls(content):
    """Accept a complete, standalone bash-only DSML envelope, never snippets."""
    envelope = CALLS.fullmatch(content.strip())
    if envelope is None:
        return []
    payload = envelope.group(1)
    commands = []
    position = 0
    while position < len(payload):
        match = BASH_CALL.match(payload, position)
        if match is None:
            return []
        command = match.group(1).strip()
        if not command or DSML_MARKUP.search(command):
            return []
        commands.append(command)
        position = match.end()
    return commands


# Keep the recognition rules aligned with Aider's editblock parser. Shell
# fences immediately followed by SEARCH are file edits, not shell requests.
SHELL_FENCES = tuple("```" + language for language in (
    "bash", "sh", "shell", "cmd", "batch", "powershell", "ps1", "zsh",
    "fish", "ksh", "csh", "tcsh",
))
SEARCH = re.compile(r"^<{5,9} SEARCH>?\s*$")
REPLACE = re.compile(r"^>{5,9} REPLACE\s*$")


def without_shell_requests(content):
    """Remove executable shell requests only from Aider's file-mention scan."""
    if decode_shell_calls(content):
        return ""
    lines = content.splitlines(keepends=True)
    kept = []
    index = 0
    in_edit = False
    while index < len(lines):
        line = lines[index].strip()
        next_is_edit = any(SEARCH.match(following.strip())
                           for following in lines[index + 1:index + 3])
        if not in_edit and line.startswith(SHELL_FENCES) and not next_is_edit:
            index += 1
            while index < len(lines) and not lines[index].strip().startswith("```"):
                index += 1
            index += 1
            continue
        if SEARCH.match(line):
            in_edit = True
        elif REPLACE.match(line):
            in_edit = False
        kept.append(lines[index])
        index += 1
    return "".join(kept)


def iteration_identifier(message):
    patterns = (
        r"(?m)^Iteration identifier: ([A-Za-z0-9_-]+)\s*$",
        r"Then emit your final signal again using the iteration identifier ([A-Za-z0-9_-]+)\. Construct it by joining these parts without spaces:",
        r"(?m)^CodeDeck: the signal identifier you emitted did not match the current iteration\. Do not redo any work — emit your final signal again using the exact iteration identifier ([A-Za-z0-9_-]+)\. Construct the signal by joining these parts without spaces:",
        r"(?m)^CodeDeck: from here on in this pass, use the iteration identifier ([A-Za-z0-9_-]+) in your signal and your questions marker, in place of the earlier one\.\s*$",
    )
    for pattern in patterns:
        match = re.search(pattern, message or "")
        if match:
            return match.group(1)
    return None


def final_signal(content, identifier):
    match = re.search(
        r"(?:^|\n)\s*(\[\[CDW:" + re.escape(identifier)
        + r":(?:CONTINUE|COMPLETE|NEEDS_INPUT)\]\])\s*$", content or "",
    )
    return match.group(1) if match else None


def has_signal(content, identifier):
    return final_signal(content, identifier) is not None


def spaced(token):
    return r"\s*".join(map(re.escape, token))


# CodeDeck collapses whitespace and accepts both raw and Markdown-rendered
# bracket forms. Suppress both, including markers echoed in shell output.
FINAL_MARKERS = re.compile(
    r"\[\s*(?:\[\s*)?" + spaced("CDW:") + r"\s*(?:[\w-]\s*)+:\s*(?:"
    + "|".join(map(spaced, ("CONTINUE", "COMPLETE", "NEEDS_INPUT")))
    + r")\s*\]\s*(?:\])?"
)


def hide_final_signals(text):
    return FINAL_MARKERS.sub("", text)


def guard_io(io):
    originals = {}
    for name in ("assistant_output", "tool_output", "tool_error", "tool_warning",
                 "ai_output", "user_input"):
        method = getattr(io, name, None)
        if not callable(method):
            continue
        originals[name] = method

        def filtered(*args, original=method, **kwargs):
            return original(
                *(hide_final_signals(value) if isinstance(value, str) else value for value in args),
                **{key: hide_final_signals(value) if isinstance(value, str) else value
                   for key, value in kwargs.items()}
            )

        setattr(io, name, filtered)
    return originals


def run_workflow_command(command, *, error_print, cwd):
    """Capture shell output before rendering so it cannot publish a signal."""
    try:
        result = subprocess.run(command, shell=True, cwd=cwd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, errors="replace")
        return result.returncode, result.stdout
    except OSError as error:
        return 1, str(error)


def normalize_shell_commands(native, raw):
    """Validate the entire shell batch before executing any command.

    Aider may put raw tool markup into its parsed shell command list. Only a
    complete, bash-only DSML envelope is an executable request; fragments,
    quotations, and mixed content have no shell interpretation.
    """
    commands = []
    native_envelopes = 0
    for command in native:
        if not DSML_MARKUP.search(command):
            commands.append(command)
            continue
        decoded = decode_shell_calls(command)
        if not decoded:
            return None
        native_envelopes += 1
        commands.extend(decoded)

    raw_calls = decode_shell_calls(raw)
    if raw_calls:
        commands.extend(raw_calls)
    elif DSML_MARKUP.search(raw):
        if not native_envelopes or DSML_MARKUP.search(without_shell_requests(raw)):
            return None

    return commands


def execute_shell_commands(coder, run):
    native = list(coder.shell_commands)
    coder.shell_commands.clear()
    raw = coder.partial_response_content or ""
    commands = normalize_shell_commands(native, raw)
    if commands is None:
        coder.reflected_message = "Shell tool markup was rejected. Use the Aider fenced bash command format."
        return ""
    if not commands:
        return ""
    results = []
    for command in dict.fromkeys(commands):
        command = command.strip()
        if not command or command.startswith("#"):
            continue
        coder.io.tool_output(f"Running {command}")
        coder.io.add_to_input_history(f"/run {command}")
        status, output = run(command, error_print=coder.io.tool_error, cwd=coder.root)
        if output:
            coder.io.tool_output(output)
        results.append(f"Command: {command}\nexit {status}\n{output or '(no output)'}")
    if results:
        coder.reflected_message = (
            "\n\n".join(results)
            + "\nContinue the current workflow using this actual command evidence. "
            "Only emit the requested iteration signal when its conditions are met."
        )
    # Aider's native send_message appends a returned command result as history
    # but stops the turn. A reflected message puts that same evidence into the
    # next model request automatically.
    return ""


def install_adapter(coder_class, run):
    original_run_one = coder_class.run_one
    original_send = coder_class.send_message
    original_shell = coder_class.run_shell_commands
    original_mentions = coder_class.check_for_file_mentions

    def run_one(self, user_message, preproc):
        identifier = iteration_identifier(user_message)
        if not identifier:
            return original_run_one(self, user_message, preproc)
        self.codedeck_iteration = identifier
        limit = self.max_reflections
        self.max_reflections = 64
        # Aider's pretty streaming renderer writes directly to a Markdown
        # display. Buffer model responses instead and suppress markers at the
        # IO boundary while all actions and reflections are still underway.
        original_options = {name: getattr(self, name) for name in ("stream", "verbose")
                            if hasattr(self, name)}
        for name in original_options:
            setattr(self, name, False)
        original_io = guard_io(self.io)
        signal = None
        try:
            result = original_run_one(self, user_message + "\n\n" + GUIDANCE, preproc)
            if not self.reflected_message:
                signal = final_signal(self.partial_response_content, identifier)
            if not signal:
                self.io.tool_error(
                    "CodeDeck Aider: workflow ended without a final iteration signal "
                    "after the bounded autonomous continuation limit."
                )
        finally:
            self.codedeck_iteration = None
            self.max_reflections = limit
            for name, value in original_options.items():
                setattr(self, name, value)
            for name, method in original_io.items():
                setattr(self.io, name, method)
        if signal:
            self.io.tool_output(signal)
        return result

    def send_message(self, message):
        identifier = getattr(self, "codedeck_iteration", None)
        previous = getattr(self, "codedeck_model_response", False)
        self.codedeck_model_response = bool(identifier)
        try:
            yield from original_send(self, message)
        finally:
            self.codedeck_model_response = previous
        if (identifier and not self.reflected_message
                and not has_signal(self.partial_response_content, identifier)):
            self.reflected_message = (
                "Continue the current workflow. Request the necessary file edits "
                "and shell commands in Aider's supported formats. If finished or "
                "genuinely blocked, emit the required iteration signal now."
            )

    def check_for_file_mentions(self, content):
        if getattr(self, "codedeck_model_response", False):
            content = without_shell_requests(content)
        return original_mentions(self, content)

    def run_shell_commands(self):
        if not getattr(self, "codedeck_iteration", None):
            return original_shell(self)
        if getattr(self, "dry_run", False) or not getattr(self, "suggest_shell_commands", True):
            raise RuntimeError("CodeDeck Aider workflow shell execution conflicts with the launch options")
        return execute_shell_commands(self, run)

    coder_class.run_one = run_one
    coder_class.send_message = send_message
    coder_class.run_shell_commands = run_shell_commands
    coder_class.check_for_file_mentions = check_for_file_mentions


def aider_interpreter():
    executable = shutil.which("aider")
    if not executable:
        raise RuntimeError("Aider executable was not found on PATH")
    with open(executable, "rb") as launcher:
        first_line = launcher.readline()
    if not first_line.startswith(b"#!"):
        raise RuntimeError("Aider executable is not a Python console script")
    command = shlex.split(first_line[2:].decode().strip())
    if command[:1] == ["/usr/bin/env"]:
        command = command[1:]
    if not command or not Path(command[0]).name.startswith("python"):
        raise RuntimeError("Aider executable does not identify a Python interpreter")
    return command


def main():
    if "--yes-always" not in sys.argv[1:]:
        raise SystemExit("CodeDeck autonomous Aider requires the explicit --yes-always flag.")
    if os.environ.get("CODEDECK_AIDER_BOOTSTRAP") != "1":
        interpreter = aider_interpreter()
        environment = {**os.environ, "CODEDECK_AIDER_BOOTSTRAP": "1"}
        os.execvpe(interpreter[0], [*interpreter, str(Path(__file__).resolve()), *sys.argv[1:]], environment)

    from aider.coders.base_coder import Coder
    from aider.main import main as aider_main
    install_adapter(Coder, run_workflow_command)
    return aider_main(sys.argv[1:])


if __name__ == "__main__":
    sys.exit(main())
