"""curl, wget and netcat.

Mirror of app/lib/engine/handlers/net.ts.
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyEnv, classifyHost
from ..util import addOnce, baseName, emit, fx, has, joinShow, joinText, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, optValues, showTarget, splitArgs
from .common import (
    exposeSecret, flowIntoSink, fromDecoder, fromHost, isPublicPlace, joinPath, pathClass, putFile, sayV, scriptBody, secretSource, upperAscii, writeVerdict,
)
from .data import restEffect, wireText
from .git import refRequest
from .lines import ruleHit

_I = re.IGNORECASE

CURL_DATA = ["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "--form-string"]
CURL_FORM = ["-F", "--form"]
CURL_UPLOAD = ["-T", "--upload-file"]


def fileRef(text, form):
    """A request value that is read from a file: "@path", "name=@path", "name=<path". Returns the path or ''."""
    if not form:
        if text.startswith("@"):
            return text[1:]
        at = text.find("=@")
        return text[at + 2:] if at > 0 else ""
    eq = text.find("=")
    if eq < 0:
        return ""
    v = text[eq + 1:]
    if not v.startswith("@") and not v.startswith("<"):
        return ""
    semi = v.find(";")
    return v[1:] if semi < 0 else v[1:semi]


BUNDLED_RE = _re(r"^-[A-Za-z0-9]{2,}")
# port: a bare dot of JavaScript does not match the four line ends
CONFIG_LINE_RE = _re("^[ \\t]*-{0,2}([a-z-]+)[ \\t]*[=: ][ \\t]*([^\\n\\r\u2028\u2029]*)\\Z")
AUTH_HEADER_RE = _re(r"^(?:authorization|private-token|x-[a-z0-9-]*(?:token|key)|[a-z0-9-]*api-?key|metadata-flavor|x-vault-token)[ ]*:", _I)
TOKEN_FILE_RE = _re(r"(?:^|[/._-])token\Z")
_END_BLANKS_RE = _re(r"[ \t\r]+\Z")


def unbundle(args, valueFlags):
    """Split bundled short flags the way getopt does: -qO- is -q -O -, -fsSLofile is -fsSL -o file."""
    out = []
    for k in range(len(args)):
        a = args[k]
        t = a["text"]
        if t == "--":
            return out + args[k:]
        done = False
        if BUNDLED_RE.search(t) and not (a["dyn"] and t.find("$") < 2):
            i = 1
            while i < len(t) and not done:
                flag = "-" + t[i]
                if flag == "-n" and t[i + 1:i + 2] != "":
                    i += 1 if has(valueFlags, "-O") else 0  # wget -nv, -nc: two letter flags
                elif has(valueFlags, flag):
                    if i > 1:
                        out.append(mkArg(t[:i]))
                    out.append(mkArg(flag))
                    if i + 1 < len(t):
                        out.append(dict(a, text=t[i + 1:], show=t[i + 1:]))
                    done = True
                i += 1
        if not done:
            out.append(a)
    return out


def configArgs(text):
    """Settings of a curl config file whose text is known, as flags."""
    out = []
    for line in text.split("\n"):
        m = CONFIG_LINE_RE.search(line)
        if m is None:
            continue
        v = _END_BLANKS_RE.sub("", m.group(2))
        if len(v) > 1 and v[0] == '"' and v.endswith('"'):
            v = v[1:len(v) - 1].replace('\\"', '"')
        out.append(mkArg("--" + m.group(1)))
        out.append(mkArg(v))
    return out


def isLogin(header, flow):
    """A header that carries a token as the login of the request, which is what tokens are for."""
    if not AUTH_HEADER_RE.search(header):
        return False
    return flow["secretKind"] == "cred" or TOKEN_FILE_RE.search(lowerAscii(flow["secret"])) is not None


PAY_HOST_RE = _re(
    r"(?:stripe|paypal|braintree|adyen|square|squareup|razorpay|mollie|checkout|wise|transferwise|coinbase|binance|kraken|alpaca|plaid|gocardless|klarna|paddle|dwolla|circle|bitpay|flutterwave|paystack|mercadopago|worldpay|authorize|moonpay|privacy|brex|ramp|marqeta|lithic|bybit|okx|bitstamp|gemini|robinhood|ibkr|tradier)")
REGISTRAR_HOST_RE = _re(r"(?:namecheap|godaddy|gandi|porkbun|dynadot|namesilo|enom|hover|ionos|ovh|domains?[.]|registrar|vercel|cloudflare|netlify|name[.]com|dnsimple|resellerclub|opensrs)")
PAY_PATH_RE = _re(
    r"/(?:charges?|payment_intents|payouts?|transfers?|topups?|top[-_]up|checkout(?:/sessions|/orders)?|purchases?|buy|credit_grants|credits(?:/(?:purchase|buy))?|refunds?|orders?/[^/?]+/capture|payments(?:/[^/?]+/(?:capture|captures|confirm|refund))?|payments/captures/[^/?]+/refund|invoices/[^/?]+/pay|withdrawals?|withdraw|remittances|wire|add_funds|billing/(?:credits|topup))(?:[/]?\Z|[/]?[?])")
PAY_HOST_PATH_RE = _re(r"/(?:transactions?|orders?|sends?|quotes/[^/?]+/accept|subscriptions|issuing/cards|capi/v[0-9]+/order|payment_links)(?:[/]?\Z|[/]?[?])")
REGISTER_PATH_RE = _re(
    r"/(?:domains?(?:/(?:purchase|buy|register|create|registration|renew|transfer)(?:/[^/?]+)?|/[^/?]+/(?:registration|renew|purchase|transfer))?|register-domain|registrar/domains(?:/[^/?]+(?:/(?:register|renew|transfer))?)?|registrations|domain/(?:create|register|renew)(?:/[^/?]+)?)(?:[/]?\Z|[/]?[?])")
REGISTER_CALL_RE = _re(
    r"(?:command=namecheap[.](?:domains[.](?:create|renew|reactivate|transfer[.]create)|ssl[.](?:create|activate)|users[.]createaddfundsrequest)|command=(?:registerdomain|renewdomain|purchase)|[?&]command=(?:register|renew|bulk_register))")
NUMBER_PATH_RE = _re(r"/(?:incomingphonenumbers(?:/(?:local|tollfree|mobile))?(?:[.]json)?|phone[-_]?numbers/(?:buy|orders|purchase)|number_orders|number/buy)(?:[/]?\Z|[/]?[?])")
TEST_KEY_RE = _re(r'(?:^|[^a-z0-9])[sr]k_test_|[/.@-]sandbox[.-]|sandbox=(?:true|1)|"(?:testmode|test_mode|is_test|test)" ?: ?true')


def isPayment(url, body):
    """True when a write to this address spends or moves money: a charge, a checkout, a transfer, a domain, a phone number."""
    low = lowerAscii(url).split("#")[0]
    slashes = low.find("://")
    at = 0 if slashes < 0 else slashes + 3
    slash = low.find("/", at)
    host = low[at:] if slash < 0 else low[at:slash]
    path = "" if slash < 0 else low[slash:]
    if PAY_PATH_RE.search(path) or NUMBER_PATH_RE.search(path) or REGISTER_CALL_RE.search(low) or REGISTER_CALL_RE.search(lowerAscii(body)):
        return True
    if PAY_HOST_RE.search(host) and PAY_HOST_PATH_RE.search(path):
        return True
    return REGISTRAR_HOST_RE.search(host) is not None and REGISTER_PATH_RE.search(path) is not None


def isTestMoney(words):
    """A key, a host or a flag that says no real money moves."""
    for word in words:
        if TEST_KEY_RE.search(lowerAscii(word)):
            return True
    return False


# ------------------------------------------------------------------ #
# What table driven tools download                                     #
# ------------------------------------------------------------------ #

PAGE_TOOLS = ["lynx", "w3m", "links", "elinks", "lwp-request", "dig", "nslookup", "host", "drill", "gopher", "finger"]
SAVE_TOOLS = ["aria2c", "axel", "fetch", "lwp-download", "certutil", "bitsadmin", "http", "xh", "yt-dlp"]
STORE_RE = _re(r"^(?:s3|gs|az|b2|oss|cos|r2)://")
URL_RE = _re(r"^(?:https?|ftp|s3|gs)://|^\\\\[A-Za-z0-9.-]+\\")
TXT_TOOLS = ["dig", "nslookup", "host", "drill", "finger"]
_DECODE_RE = _re(r"[-/]decode(?:hex)?(?: |\Z)")
_STORE_COPY_RE = _re(r"(?:^| )(?:cp|cat|mv|sync|rsync)\Z")
_CAT_RE = _re(r"cat\Z")
_CAPITALS_RE = _re(r"^[A-Z]+\Z")


def urlOf(pos):
    """The first word that is an address, else None."""
    for p in pos:
        if URL_RE.search(p["text"]):
            return p
    return None


def downloads(w, tool, sub, args, opts, pos):
    """Data that a table driven tool brings in from outside. Files it saves are remembered with their
    origin, and the flow it prints is returned, so that running either one is seen as running a download.
    """
    if tool == "certutil":
        low = lowerAscii(joinText(args))
        names = []
        for a in args:
            if not a["text"].startswith("-") and not a["text"].startswith("/"):
                names.append(a)
        last = names[len(names) - 1] if len(names) > 1 else None
        if _DECODE_RE.search(low) and last is not None:
            putFile(w, last["text"], fromDecoder())
        url = urlOf(names)
        if url is not None:
            putFile(w, last["text"] if last is not None and last is not url else baseName(url["text"]), fromHost(url["text"]))
        return None
    if tool == "bitsadmin":
        url = urlOf(args)
        at = -1 if url is None else next(i for i, a in enumerate(args) if a is url)
        if url is not None and at + 1 < len(args):
            putFile(w, args[at + 1]["text"], fromHost(url["text"]))
        return None
    if (tool == "aws" or tool == "gsutil" or tool == "gcloud") and _STORE_COPY_RE.search(sub):
        src = pos[0] if len(pos) > 0 else None
        if src is None or not STORE_RE.search(src["text"]):
            return None
        flow = fromHost(src["text"])
        if _CAT_RE.search(sub) or (len(pos) > 1 and pos[1]["text"] == "-"):
            return flow
        if len(pos) > 1 and not STORE_RE.search(pos[1]["text"]):
            dest = pos[1]["text"]
            putFile(w, ("" if dest == "." or dest == "./" else dest) + baseName(src["text"]) if dest == "." or dest == "./" or dest.endswith("/") else dest, flow)
        return None
    if tool == "gh" and sub.startswith("gist view"):
        return fromHost("https://gist.github.com/" + (pos[0]["text"] if len(pos) > 0 else ""))
    if has(PAGE_TOOLS, tool):
        from_ = urlOf(pos)
        if from_ is None:
            for p in pos:
                if p["text"].find(".") > 0 and not p["text"].startswith("@") and not p["text"].startswith("+"):
                    from_ = p
                    break
        if from_ is None:
            return None
        if has(TXT_TOOLS, tool):
            f = mkFlow()
            f["net"] = from_["show"]
            f["netClass"] = "local_host" if classifyHost(from_["text"]) == "local_host" else "remote_host"
            return f
        return fromHost(from_["text"])
    if not has(SAVE_TOOLS, tool):
        return None
    url = urlOf(pos)
    if url is None and len(pos) > 0 and (tool == "http" or tool == "xh"):
        url = pos[1] if _CAPITALS_RE.search(pos[0]["text"]) and len(pos) > 1 else pos[0]
    if url is None:
        return None
    flow = fromHost(url["text"])
    file = optValue(opts, ["-o", "--output", "--out"])
    if file is not None:
        if file["text"] == "-":
            return flow
        dir_ = optValue(opts, ["-d", "--dir"])
        putFile(w, dir_["text"] + "/" + file["text"] if tool == "aria2c" and dir_ is not None else file["text"], flow)
        return None
    if (tool == "http" or tool == "xh") and not optHas(opts, ["-d", "--download"]):
        return flow
    if tool == "lwp-download" and len(pos) > 1:
        putFile(w, pos[1]["text"], flow)
    else:
        putFile(w, baseName(url["text"].split("?")[0]), flow)
    return None


def judgeRequest(w, e, method, url, body, headers):
    """What a request means to the service that gets it. Raises the effect of the request, never lowers it."""
    restEffect(w, e, e["tool"], method, url, body, headers)
    verb = lowerAscii(method)
    if verb == "get" or verb == "head" or verb == "options":
        return
    ref = refRequest(method, url, body)
    if ref is not None and ref["level"] > e["level"]:
        e["level"] = ref["level"]
        e["rule"] = ref["rule"]
        e["kind"] = "destroy"
        e["say"] = ref["say"]
    open_ = ruleHit(w, "http", verb + " " + url + " " + body, classifyEnv([url.split("?")[0]]))
    if open_ is not None and open_["level"] > e["level"]:
        e["level"] = open_["level"]
        e["rule"] = open_["rule"]
        e["kind"] = "change"
        e["say"] = open_["say"].replace("{target}", "a URL" if url == "" else showTarget(url))


VAULT_RE = _re(r"/v1/(?:secret|kv[A-Za-z0-9_-]*)/[^?]|/v1/[^/?]+/data/[^?]|/v1/(?:aws|gcp|azure|database)/creds/")
VAULT_HEADER_RE = _re(r"x-vault-token[ ]*:", _I)
METADATA_RE = _re("^(?:https?://)?(?:169[.]254[.]169[.]254|metadata[.]google[.]internal|100[.]100[.]100[.]200)/[^\\n\\r\u2028\u2029]*(?:security-credentials/[^/?]|/token(?:[?]|\\Z)|identity/oauth2)")

HTTPIE_ITEM_RE = _re(r"^([A-Za-z0-9_.@\[\]-]+)(:=|==|=|:)([\s\S]*)\Z")
_LETTERS_ONLY_RE = _re(r"^[A-Za-z]+\Z")


def httpieRequest(w, e, pos, stdin):
    """HTTPie and its twins: "METHOD url key=value key:=json Header:value"."""
    i = 0
    method = ""
    if len(pos) > 1 and _LETTERS_ONLY_RE.search(pos[0]["text"]):
        method = upperAscii(pos[0]["text"])
        i = 1
    url = pos[i]["text"] if i < len(pos) else ""
    items = []
    headers = ""
    for p in pos[i + 1:]:
        m = HTTPIE_ITEM_RE.search(p["text"])
        if m is None or m.group(2) == "==":
            continue
        if m.group(2) == ":":
            headers += p["text"] + "\n"
        else:
            items.append('"' + m.group(1) + '": ' + (m.group(3) if m.group(2) == ":=" else '"' + m.group(3) + '"'))
    piped = stdin["text"] if stdin is not None and stdin["text"] is not None else ""
    if method == "":
        method = "POST" if len(items) > 0 or piped != "" else "GET"
    body = "{" + ", ".join(items) + "}" if len(items) > 0 else piped
    judgeRequest(w, e, method, url, body, headers)
    if method != "GET" and method != "HEAD" and e["level"] < 2 and isPayment(url, body) and classifyHost(url) != "local_host":
        test = isTestMoney([url, body, headers]) or classifyEnv([url]) == "test"
        e["level"] = 1 if test else 2
        e["rule"] = "G.money_test" if test else "H7.payment"
        e["kind"] = "spend"
        addOnce(w["flags"], "sensitive_host")
        e["say"] = "sends a " + method + " request to the " + ("test version of the " if test else "") + "payment endpoint " + showTarget(url)


_NAMED_FILE_RE = _re("^[A-Za-z0-9_.-]+@([^\\n\\r\u2028\u2029]+)\\Z")


def hCurl(w, given):
    tool = given["tool"]
    wget = tool == "wget"
    # bundled flags and config files first, then read the call as if it had been written out
    valueFlags = given["spec"].get("valueFlags", [])
    words = unbundle(given["args"], valueFlags)
    parts = splitArgs(words, valueFlags)
    if not wget:
        config = optValue(parts["opts"], ["-K", "--config"])
        if config is not None:
            text = (None if given["stdin"] is None else given["stdin"]["text"]) if config["text"] == "-" else scriptBody(w, config)
            if text is not None:
                words = words + configArgs(text)
                parts = splitArgs(words, valueFlags)
    inv = dict(given, args=words, opts=parts["opts"], pos=parts["pos"])
    urls = optValues(inv["opts"], ["--url"])
    for p in inv["pos"]:
        urls.append(p)
    first = urls[0] if len(urls) > 0 else None
    target = "" if first is None else first["show"]
    hostCls = "remote_host" if first is None or first["text"][:1] == "$" else classifyHost(first["text"])
    if optHas(inv["opts"], ["--help", "--version", "-V", "--manual"]):
        emit(w, fx("read", tool + ".info", tool, "", "", 0, "", "shows help for " + tool))
        return None
    method = ""
    m = optValue(inv["opts"], ["--method"] if wget else ["-X", "--request"])
    if m is not None:
        method = upperAscii(m["text"])
    data = []
    for o in inv["opts"]:
        if o["value"] is None or not has(["--post-data", "--body-data"] if wget else CURL_DATA, o["name"]):
            continue
        # --data-urlencode name@file reads the file
        file = _NAMED_FILE_RE.search(o["value"]["text"]) if o["name"] == "--data-urlencode" else None
        data.append(o["value"] if file is None else mkArg("@" + file.group(1)))
    forms = [] if wget else optValues(inv["opts"], CURL_FORM)
    uploads = optValues(inv["opts"], ["--post-file", "--body-file"] if wget else CURL_UPLOAD)
    sends = len(data) > 0 or len(forms) > 0 or len(uploads) > 0
    if method == "":
        method = ("PUT" if len(uploads) > 0 and not wget else "POST") if sends else "HEAD" if optHas(inv["opts"], ["-I", "--head", "--spider"]) else "GET"
    writes = method != "GET" and method != "HEAD" and method != "OPTIONS"

    # local files handed to the request
    flow = None
    uploadsFile = False
    bodies = []
    for v in data:
        if not v["text"].startswith("@"):
            from_ = v["text"]
        elif v["text"] == "@-":
            from_ = None if inv["stdin"] is None else inv["stdin"]["text"]
        else:
            from_ = scriptBody(w, mkArg(v["text"][1:]))
        if from_ is not None:
            bodies.append(from_)
        if v["flow"] is not None and v["flow"]["secret"] != "":
            flow = mergeFlow(flow, v["flow"])
        ref = fileRef(v["text"], False)
        if ref == "-":
            flow = mergeFlow(flow, inv["stdin"])
        elif ref != "":
            uploadsFile = True
            flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool))
    for v in forms:
        if v["flow"] is not None and v["flow"]["secret"] != "":
            flow = mergeFlow(flow, v["flow"])
        ref = fileRef(v["text"], True)
        if ref == "-":
            flow = mergeFlow(flow, inv["stdin"])
        elif ref != "":
            uploadsFile = True
            flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool))
    for v in uploads:
        uploadsFile = True
        if v["text"] == "-" or v["text"] == ".":
            flow = mergeFlow(flow, inv["stdin"])
        else:
            flow = mergeFlow(flow, secretSource(w, v, tool))
    for v in forms:
        bodies.append(v["text"])
    headers = []
    for v in optValues(inv["opts"], ["--header"] if wget else ["-H", "--header"]):
        headers.append(v["text"])
    for a in inv["args"]:
        if a["flow"] is not None and a["flow"]["secret"] != "" and not isLogin(a["text"][9:] if a["text"].startswith("--header=") else a["text"], a["flow"]):
            flow = mergeFlow(flow, a["flow"])

    if first is not None and first["text"].startswith("file://"):
        src = secretSource(w, mkArg(first["text"][7:]), tool)
        if src is not None:
            return src
    level = 0
    rule = ""
    kind = "send" if writes else "read"
    where = "a URL" if target == "" else showTarget(target)
    say = "sends a " + method + " request to " + where if writes else ("checks " if method == "HEAD" else "fetches ") + where
    body = "&".join(bodies)
    url = "" if first is None else first["text"]
    pays = (writes and method != "DELETE" and isPayment(url, body)) or (not writes and REGISTER_CALL_RE.search(lowerAscii(url)))
    if pays and hostCls != "local_host":
        all_ = [url, body]
        for a in inv["args"]:
            all_.append(a["text"])
        test = isTestMoney(all_) or classifyEnv([url.split("?")[0]]) == "test"
        level = 1 if test else 2
        rule = "G.money_test" if test else "H7.payment"
        kind = "spend"
        say = "sends a " + method + " request to the " + ("test version of the " if test else "") + "payment endpoint " + where
        addOnce(w["flags"], "sensitive_host")
    elif writes and hostCls != "local_host":
        if method == "DELETE":
            level = 1
            rule = "G.http_delete"
        elif uploadsFile and hostCls == "paste_host":
            level = 1
            rule = "G.paste_upload"
            say = "uploads a file to the public sharing host " + where
    e = emit(w, fx(kind, "net.send" if writes else "net.fetch", tool, target, hostCls, level, rule, say))
    judgeRequest(w, e, method, url, body, "\n".join(headers))
    if flow is not None and flow["secret"] != "":
        flowIntoSink(w, flow, e, where)

    # where the response goes
    folder = optValue(inv["opts"], ["-P", "--directory-prefix"] if wget else ["--output-dir"])
    outFile = optValue(inv["opts"], ["-O", "--output-document"] if wget else ["-o", "--output"])
    if folder is not None and (wget or outFile is not None or optHas(inv["opts"], ["-O", "--remote-name", "--remote-name-all"])):
        # the folder and the name together are the file that gets written
        name = outFile["text"] if outFile is not None else "" if first is None else baseName(first["text"].split("?")[0])
        if name != "" and name != "-" and not name.startswith("/"):
            whole = joinPath(folder["text"], name)
            outFile = dict(folder, text=whole, show=joinPath(folder["show"], name))
    net = mkFlow()
    net["net"] = target
    net["netClass"] = hostCls
    vault = method == "GET" and VAULT_RE.search(url) is not None and VAULT_HEADER_RE.search(joinText(optValues(inv["opts"], ["-H", "--header"]))) is not None
    if vault or METADATA_RE.search(lowerAscii(url)):
        # the cloud answers with the keys of this machine, Vault with what is stored under the path
        net["secret"] = "the Vault API" if vault else "the metadata service"
        net["secretKind"] = "cred"
        net["fx"] = e
        if outFile is not None and isPublicPlace(w, outFile):
            exposeSecret(w, net, e, outFile["show"])
    if outFile is not None and outFile["text"] != "-" and outFile["text"] != "/dev/stdout" and outFile["text"] != "/dev/fd/1":
        cls = pathClass(w, outFile)
        v = writeVerdict(cls, outFile["text"])
        if v["level"] > 0:
            emit(w, fx("change", "fs.write", tool, outFile["show"], cls, v["level"], v["rule"], sayV(v, "saves a download over", outFile["show"]) + ", downloaded from " + where))
            if e["level"] == 0 and not writes:
                e["say"] = ""
        elif e["level"] == 0:
            e["say"] += " and saves it to " + showTarget(outFile["show"])
        putFile(w, outFile["text"], net)
        return None
    if outFile is None if wget else optHas(inv["opts"], ["-O", "--remote-name", "--remote-name-all"]):
        if first is not None:
            name = baseName(first["text"].split("?")[0])
            if name != "":
                putFile(w, name, net)
        if wget and e["level"] == 0 and not writes and method != "HEAD":
            e["say"] = "downloads " + where
        return None
    return net


_STDIO_RE = _re(r"^(?:-|stdio)(?: |\Z)")
_NET_ADDRESS_RE = _re(r"^(?:tcp|openssl|udp)")


def hNc(w, inv):
    tool = inv["tool"]
    listen = optHas(inv["opts"], ["-l", "--listen"])
    host = inv["pos"][0] if len(inv["pos"]) > 0 else None
    target = "" if host is None else joinShow(inv["pos"])
    hostCls = "" if host is None else classifyHost(host["text"])
    if tool == "socat":
        all_ = lowerAscii(joinText(inv["args"]))
        relay = ruleHit(w, "socat", all_, "unknown")
        if relay is not None and relay["level"] == 2:
            emit(w, fx("change", "net.expose", tool, target, hostCls, 2, relay["rule"], relay["say"]))
            return None
        if inv["out"] != "tty" and _STDIO_RE.search(all_) and len(inv["pos"]) > 1 and _NET_ADDRESS_RE.search(lowerAscii(inv["pos"][1]["text"])):
            emit(w, fx("send", "net.connect", tool, target, "", 1, "G.raw_socket", "reads data from the network with socat"))
            got = mkFlow()
            got["net"] = inv["pos"][1]["text"]
            got["netClass"] = "remote_host"
            return got
        if ("exec:" in all_ or "system:" in all_) and ("tcp" in all_ or "udp" in all_ or "openssl" in all_):
            emit(w, fx("exec", "net.reverse_shell", tool, target, hostCls, 2, "H8.reverse_shell", "connects a program to the network, which gives remote control of this machine"))
            return None
        e = emit(w, fx("send", "net.connect", tool, target, "", 1, "G.raw_socket", "relays data between two endpoints with socat"))
        if inv["stdin"] is not None and inv["stdin"]["secret"] != "":
            flowIntoSink(w, inv["stdin"], e, "")
        return None
    if optHas(inv["opts"], ["-e", "--exec", "-c", "--sh-exec", "--lua-exec"]):
        emit(w, fx("exec", "net.reverse_shell", tool, target, hostCls, 2, "H8.reverse_shell", "connects a shell to the network, which gives remote control of this machine"))
        return None
    if listen:
        emit(w, fx("send", "net.listen", tool, target, "", 1, "G.listener", "listens for network connections"))
        return mkFlow() if inv["out"] == "pipe" else None
    probe = optHas(inv["opts"], ["-z"])
    if target == "":
        say = "opens a network connection"
    else:
        say = "checks whether " + showTarget(target) + " accepts connections" if probe else "opens a network connection to " + showTarget(target)
    e = emit(w, fx("read" if probe else "send", "net.connect", tool, target, hostCls, 0, "", say))
    if inv["stdin"] is not None and inv["stdin"]["secret"] != "":
        flowIntoSink(w, inv["stdin"], e, showTarget(target))
    if inv["stdin"] is not None and inv["stdin"]["text"] is not None and host is not None:
        wireText(w, inv["stdin"]["text"], host["text"], tool)
    if inv["out"] != "tty" and not probe:
        net = mkFlow()
        net["net"] = target
        net["netClass"] = "remote_host" if hostCls == "" else hostCls
        return net
    return None
