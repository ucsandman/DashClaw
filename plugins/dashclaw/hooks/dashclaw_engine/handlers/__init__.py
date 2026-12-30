"""Handler table. The rest of the engine imports from here, never from a file below.

Mirror of app/lib/engine/handlers/index.ts.

Handlers are for programs a table cannot describe, because their verdict depends on the class of
the path, branch or host they are aimed at: file tools, git, network tools, shells, interpreters
and wrappers. A table entry names its handler with "handler": "rm"; spec.py then calls
HANDLERS.get("rm").

A handler pushes effects on the walk and returns what the command prints (a flow), so the shell
walker can follow secrets and payloads down a pipeline. Handlers reach back into the walker only
through w["api"].

port: a hook is a new process for every call, so a file below is loaded when one of its names is
first used, not when this package is.
"""

import importlib

# Names the rest of the engine takes from this package, by the file that holds them.
_EXPORTS = {
    "common": [
        "addLink", "baseCwd", "databaseVerdict", "deleteVerdict", "dynamicCommand", "fileFlow", "flowIntoSink", "fromDecoder", "fromHost", "hiddenCode", "knownFlow",
        "obfuscationFloor", "pathClass", "placeEnv", "printSecret", "remoteCode", "resolveDir", "sayV", "scriptBody", "secretSource", "shortUrl", "taintOf", "taintTree",
        "writeFile", "writeVerdict", "OWN_ENVIRON_RE", "OWN_INPUT", "ownEnviron",
    ],
    "decode": ["awkText", "decodeBase64", "decodeBase64raw", "decodeHex", "printfText", "textTool", "utf16le"],
    "find": ["listedFiles"],
    "interp": ["runFile"],
    "scripts": ["carriedCommands", "commandVar", "gitAlias", "jqLiteral", "printedLiterals"],
    "findings": ["codeEffects"],
    "access": ["exposureOf", "sqlAccess"],
    "archive": ["carrySecret"],
    "lines": ["hasRules", "ruleHit"],
    "net": ["downloads", "httpieRequest"],
    "programs": ["describeUnknown", "helpSentence"],
    "process": ["BACKUP_COPIES", "listedThings", "reachesHost", "soften"],
    "data": ["afterSql", "cmdletEffect", "dataEffect", "generatedSql", "restEffect", "wireText"],
}
_FILE_OF = {name: file for file, names in _EXPORTS.items() for name in names}

# Handler name to the file and the function that hold it.
_HANDLERS = {
    "rm": ("files", "hRm"),
    "dd": ("files", "hDd"),
    "mkfs": ("files", "hMkfs"),
    "mount": ("files", "hMount"),
    "trash": ("files", "hTrash"),
    "sdelete": ("files", "hSdelete"),
    "mv": ("files", "hMv"),
    "cp": ("files", "hCp"),
    "ln": ("files", "hLn"),
    "rcopy": ("remote", "hRemoteCopy"),
    "chmod": ("files", "hChmod"),
    "cat": ("text", "hCat"),
    "tee": ("text", "hTee"),
    "sed": ("text", "hSed"),
    "base64": ("text", "hBase64"),
    "echo": ("text", "hEcho"),
    "archive": ("archive", "hArchive"),
    "openssl": ("archive", "hOpenssl"),
    "curl": ("net", "hCurl"),
    "nc": ("net", "hNc"),
    "ssh": ("remote", "hSsh"),
    "git": ("git", "hGit"),
    "jj": ("git", "hJj"),
    "find": ("find", "hFind"),
    "fd": ("find", "hFd"),
    "xargs": ("find", "hXargs"),
    "parallel": ("find", "hParallel"),
    "source": ("interp", "hSource"),
    "eval": ("interp", "hEval"),
    "kill": ("process", "hKill"),
    "power": ("process", "hPower"),
    "service": ("process", "hService"),
    "schedule": ("process", "hSchedule"),
    "account": ("accounts", "hAccount"),
    "crontab": ("process", "hCrontab"),
    "shell": ("interp", "hShell"),
    "interp": ("interp", "hInterp"),
    "winshell": ("windows", "hWinShell"),
    "wrap": ("wrap", "hWrap"),
    "runner": ("wrap", "hRunner"),
    # port: DATA_HANDLERS of data.py, written out so that looking one up does not load the file
    "cypher": ("data", "hCypher"),
    "dockerrun": ("data", "hDockerRun"),
    "composerun": ("data", "hComposeRun"),
    "containerexec": ("data", "hContainerExec"),
    "bqquery": ("data", "hBqQuery"),
    "console": ("data", "hConsole"),
    "ghother": ("data", "hGhOther"),
}


def _load(file, name):
    return getattr(importlib.import_module("." + file, __name__), name)


def __getattr__(name):
    file = _FILE_OF.get(name)
    if file is None:
        raise AttributeError(name)
    value = _load(file, name)
    globals()[name] = value
    return value


class _Handlers:
    """port: the HANDLERS table, read with get(name)."""

    def get(self, name):
        row = _HANDLERS.get(name)
        return None if row is None else _load(row[0], row[1])


HANDLERS = _Handlers()
