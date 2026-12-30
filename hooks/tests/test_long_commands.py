"""A command too long to send whole: what stands after a long file must still
reach the guard, and the guard must be told when part of a command did not."""
import os
import sys
import time

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import dashclaw_pretool  # noqa: E402

BODY = "a line of text\n" * 900
HARM = "kubectl delete ns live"


def heredoc(opening, after, tag="EOF", body=BODY):
    return "%s\n%s%s\n%s" % (opening, body, tag, after)


@pytest.mark.parametrize("command", [
    heredoc("cat > a.md <<'EOF'", HARM),
    heredoc("cat <<'EOF' > a.md", HARM),
    heredoc("tee docs/a.md <<EOF", HARM),
    heredoc("mkdir -p x && cat >> x/a.md <<-'EOF'", HARM, tag="\tEOF"),
    heredoc("cat > a.md <<EOF", "ls", body=BODY + "$(" + HARM + ")\n"),
    heredoc("cat > ops/notes.md <<'EOF'", "bash ops/other.sh; " + HARM),
    heredoc("@'", "Set-Content b.md x; " + HARM, tag="'@ | Set-Content a.md"),
], ids=lambda text: repr(text[:24] + " … " + text[-24:]))
def test_what_stands_after_a_long_file_is_sent(command):
    text, cut = dashclaw_pretool._shell_text(command)
    assert HARM in text
    assert len(text) < 200
    assert not cut


@pytest.mark.parametrize("command", [
    "echo " + "x" * 9000 + "; " + HARM,
    heredoc("cat > a.sh <<'EOF'", "bash a.sh"),
    heredoc("cat > a.sh <<'EOF'", "chmod +x a.sh && ./a.sh"),
    heredoc("cat > a.sql <<'EOF'", "psql < a.sql"),
    heredoc("@'", ".\\go.ps1", tag="'@ | Set-Content go.ps1"),
    heredoc("cat <<EOF | bash", "ls"),
    heredoc("python3 - <<'EOF'", "ls"),
    heredoc("psql <<EOF", "ls"),
    "cat > a.md <<EOF\n" + BODY + HARM,            # never closed
    heredoc("$x = @'", "iex $x", tag="'@"),
], ids=lambda text: repr(text[:24] + " … " + text[-24:]))
def test_a_command_that_could_not_be_sent_whole_says_so(command):
    text, cut = dashclaw_pretool._shell_text(command)
    assert cut
    assert len(text) <= dashclaw_pretool._ACT_COMMAND_CAP


@pytest.mark.parametrize("command", [
    "ls -la",
    "cat > a.sh <<'EOF'\necho hi\nEOF\nbash a.sh",
    "echo " + "x" * 8000,
], ids=lambda text: repr(text[:24] + " … " + text[-24:]))
def test_a_command_that_fits_goes_as_typed(command):
    assert dashclaw_pretool._shell_text(command) == (command, False)


@pytest.mark.parametrize("after", [
    "git add docs/a.md && git commit -m 'docs: a'",
    "npm test",
    "npx vitest run src/a.test.ts",
])
def test_a_long_document_that_is_only_stored_is_not_doubted(after):
    assert dashclaw_pretool._shell_text(heredoc("cat > docs/a.md <<'EOF'", after))[1] is False


def test_the_guard_body_carries_the_mark():
    def body(command):
        info = dashclaw_pretool.classify_tool("Bash", {"command": command})
        extra = dashclaw_pretool._enrich_tool("Bash", {"command": command}, info)
        return dashclaw_pretool._build_guard_context("Bash", info, extra, {"command": command})

    assert body("echo " + "x" * 9000)["intel"]["command_cut"] is True
    assert "command_cut" not in body("npm test")["intel"]


@pytest.mark.parametrize("text", [
    "cat > a <<E\n" * 80000,
    "@'\n" * 300000,
    "cat " * 250000,
    ("cat x " * 200 + "<<E\n") * 800,
    "cat > a <<'E'\nx\nE\nbash b\n" * 30000,
], ids=lambda text: repr(text[:24] + " … " + text[-24:]))
def test_hostile_text_takes_no_time(text):
    started = time.monotonic()
    dashclaw_pretool._without_file_bodies(text)
    assert time.monotonic() - started < 5
