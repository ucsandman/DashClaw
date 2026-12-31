"""Every call that a current document shows for the Python SDK fits the client.

The examples for the Node SDK are checked in __tests__/unit/sdk-types.test.js.
"""
import ast
import inspect
import re
import subprocess
import textwrap
import unittest
from pathlib import Path

from dashclaw import DashClaw

ROOT = Path(__file__).resolve().parents[2]
BLOCK = re.compile(r"^[ \t]*```(?:python|py)\b[^\n]*\n(.*?)^[ \t]*```", re.M | re.S)
# The same current documents as the other document checks. History keeps the calls of its time.
CURRENT = """
import { isProductDoc, listFiles } from './scripts/lib/product-files.mjs';
console.log(listFiles('.').filter(isProductDoc).join('\\n'));
"""


def documented_calls():
    """Yield the place, the method and the call of each `claw.x(...)` and `DashClaw(...)`."""
    listed = subprocess.run(["node", "--input-type=module", "-e", CURRENT], cwd=ROOT, capture_output=True, text=True, check=True)
    for name in listed.stdout.splitlines():
        text = (ROOT / name).read_text(encoding="utf-8")
        for block in BLOCK.finditer(text):
            line = text.count("\n", 0, block.start()) + 1
            # In a function, so that a snippet may show `return` and `await`.
            code = "async def snippet():\n pass\n" + textwrap.indent(textwrap.dedent(block.group(1)), " ")
            try:
                tree = ast.parse(code)
            except SyntaxError:
                if "claw." in code:
                    yield f"{name}:{line}", None, None
                continue
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                at = f"{name}:{line + node.lineno - 2}"
                if isinstance(node.func, ast.Name) and node.func.id == "DashClaw":
                    yield at, "__init__", node
                elif isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id in ("claw", "dc"):
                    yield at, node.func.attr, node


class DocumentedCallsTest(unittest.TestCase):
    def test_each_call_fits_the_client(self):
        wrong, seen = [], 0
        for at, name, call in documented_calls():
            seen += 1
            if call is None:
                wrong.append(f"{at} is not valid Python")
                continue
            method = getattr(DashClaw, name, None)
            if method is None:
                wrong.append(f"{at} DashClaw has no {name}()")
                continue
            # `...` stands for the arguments that the reader already knows.
            args = [arg for arg in call.args if not (isinstance(arg, ast.Constant) and arg.value is ...)]
            signature = inspect.signature(method)
            bind = signature.bind if len(args) == len(call.args) else signature.bind_partial
            try:
                bind(None, *args, **{k.arg: k.value for k in call.keywords})
            except TypeError as err:
                wrong.append(f"{at} {name}(): {err}")
        self.assertGreater(seen, 0)
        self.assertEqual(wrong, [], "correct the document")


if __name__ == "__main__":
    unittest.main()
