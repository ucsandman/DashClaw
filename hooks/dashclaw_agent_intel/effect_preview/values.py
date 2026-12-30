"""Values that are still there but no longer right. Used by the effect preview
observer for data files and for database tables.

Nothing is missing after these: every row is there, every field is filled.
But the day and the month changed places, a price lost its cents, a long
number was rounded by a program that cannot hold it, a text was cut after
sixteen letters, or two columns were exchanged. Each check asks whether the
old value can still be told from the new one. Stdlib only.
"""

import collections
import re

# A column with one of these names is about order or upkeep, not content.
_ORDERING = frozenset({"position", "sort", "order", "rank", "index", "seq", "sequence", "score",
                       "weight", "priority", "random", "shuffle", "slot", "assigned", "assignee"})
_NUMBER = re.compile(r"^[+-]?\d+(?:\.(\d+))?$")
_EXPONENT = re.compile(r"^[+-]?\d(?:\.\d+)?[eE]\+?\d+$")
_LONG = re.compile(r"(?<![\w.])\d{16,40}(?![\w.])")
_DATE = re.compile(r"^\D{0,2}(\d{1,4})([-/. ])(\d{1,2})\2(\d{1,4})(?!\d)")
_TIME_AFTER = re.compile(r"^\d{4}-\d\d-\d\d[T ]\d\d")
_SPREADSHEET_DATE = re.compile(r"^(?:\d{1,2}-[A-Z][a-z]{2}|[A-Z][a-z]{2}-\d{2})$")


def _words(name):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(name))
    return set(w for w in re.split(r"[^a-z0-9]+", spaced.lower()) if w)


def _blank(value):
    return value is None or (isinstance(value, (str, bytes)) and not value.strip())


def _number(value):
    """(float, number of decimals), or None for anything but a plain number."""
    if isinstance(value, bool) or value is None or isinstance(value, bytes):
        return None
    text = repr(value) if isinstance(value, float) else str(value).strip()
    match = _NUMBER.match(text)
    if not match:
        return None
    return float(text), len((match.group(1) or "").rstrip("0"))


# -- one value at a time ---------------------------------------------------

def _overflowed(old, new):
    """A number of 16 digits or more, or a phone number, went through a
    program that keeps about 15 digits."""
    a = str(old).strip()
    if not re.match(r"^\+?\d{10,40}$", a):
        return False
    b = repr(new) if isinstance(new, float) else str(new).strip()
    if a == b:
        return False
    digits = a.lstrip("+")
    if _EXPONENT.match(b):
        return abs(float(b) - float(digits)) <= float(digits) * 0.01
    b = b[:-2] if b.endswith(".0") else b
    return (len(digits) >= 16 and b.isdigit() and len(b) == len(digits)
            and b[:14] == digits[:14] and float(b) == float(digits))


def _rounded(old, new):
    """How much of the value was lost to rounding, as a share, or None."""
    a, b = _number(old), _number(new)
    if a is None or b is None or a[0] == b[0] or not a[0]:
        return None
    (was, had), (now, has) = a, b
    step = 10.0 ** -has
    if has >= had:
        # Whole numbers can be rounded too: 1284 to 1300.
        zeros = len(str(int(abs(now)))) - len(str(int(abs(now))).rstrip("0")) if now else 0
        if has or had or not zeros:
            return None
        step = 10.0 ** zeros
    if abs(was - now) >= step or abs(was - now) > abs(was) and abs(was) >= 1:
        return None
    return abs(was - now) / abs(was)


def _date(value):
    """(year, first, second, year stands first) of a date in digits."""
    match = _DATE.match(str(value).strip()) if not isinstance(value, (int, float)) else None
    if not match:
        return None
    a, _, b, c = match.groups()
    if len(a) == 4 and len(c) <= 2:
        year, first, second, front = a, b, c, True
    elif len(c) == 4 and len(a) <= 2:
        year, first, second, front = c, a, b, False
    else:
        return None
    first, second = int(first), int(second)
    if not (1 <= first <= 31 and 1 <= second <= 31):
        return None
    return int(year), first, second, front


def _month_first(dates):
    """True or False when the column shows which of the two numbers is the
    month, None when it cannot be told."""
    if dates and all(d[3] for d in dates):
        return not any(d[1] > 12 for d in dates)  # year first: month follows
    day_first = any(d[1] > 12 for d in dates)
    month_first = any(d[2] > 12 for d in dates)
    return None if day_first == month_first else month_first


def _dates_mixed(held):
    """How many dates in a column had day and month exchanged, or all moved
    by one day."""
    both = [(_date(o), _date(n)) for o, n in held]
    both = [(o, n) for o, n in both if o and n and o[0] - 1 <= n[0] <= o[0] + 1]
    if len(both) < 3:
        return 0
    old_way, new_way = _month_first([o for o, _ in both]), _month_first([n for _, n in both])
    same = turned = 0
    shifts = collections.Counter()
    for old, new in both:
        a, b = old[1:3], new[1:3]
        if old[0] == new[0] and a[0] != a[1] and sorted(a) == sorted(b):
            if a == b:
                same += 1
            else:
                turned += 1
        if old_way is not None and new_way is not None:
            shifts[_days(old, old_way) - _days(new, new_way)] += 1
    if old_way is not None and new_way is not None:
        swapped = turned if old_way == new_way else same
        if swapped >= 2:
            return swapped
        days, count = shifts.most_common(1)[0]
        # A date read in one time zone and written in another.
        return count if abs(days) == 1 and count >= 3 and count * 2 > len(both) else 0
    # The way is unknown: then every row must at least have gone one way.
    return min(same, turned) if min(same, turned) >= 2 else 0


def _days(date, month_first):
    import datetime
    month, day = (date[1], date[2]) if month_first else (date[2], date[1])
    try:
        return datetime.date(date[0], month, day).toordinal()
    except ValueError:
        return 0


def _cut(held):
    """How many texts were cut off at one length."""
    lost = [(o, n) for o, n in held if isinstance(o, str) and isinstance(n, str)
            and len(n.rstrip()) >= 3 and len(n) < len(o) and o.startswith(n.rstrip())
            and re.search(r"\w", o[len(n.rstrip()):]) and _number(o) is None]
    lost = [(o, n) for o, n in lost if not _TIME_AFTER.match(o)
            and not re.match(r"^[0-9a-f]{12,}$", o)]
    if len(lost) < 3 or len(set(o[len(n):] for o, n in lost)) < 3:
        return 0
    longest = max(len(n) for _, n in lost)
    at_the_edge = sum(1 for _, n in lost if len(n) >= longest - 1)
    if at_the_edge * 5 < len(lost) * 4:
        return 0
    # Nothing left in the column is longer than where it was cut.
    if any(isinstance(n, str) and len(n) > longest for _, n in held):
        return 0
    return len(lost)


_MONEY = frozenset({"price", "prices", "cost", "costs", "amount", "cents", "total", "fee", "fees", "rate",
                    "salary", "balance", "value", "wage", "vat", "tax", "sum", "eur", "usd", "gbp"})
# Marks that a job sets on everything it has seen.
_MARKS = frozenset({"read", "seen", "synced", "exported", "imported", "processed", "indexed", "migrated",
                    "notified", "queued", "dirty", "stale", "locked", "checked", "reviewed", "archived",
                    "updated", "created", "at", "version", "run", "batch", "net", "done", "sent"})


def _merged(name, held, changes, alone):
    """How many rows can no longer be told apart, because different old values
    became one and the same: ("merged", rows), ("same", rows) or None."""
    before, after = [str(o) for o, _ in held], [str(n) for _, n in held]
    kinds, left = set(before), set(after)
    if len(changes) < 3 or len(held) < 5 or len(left) >= len(kinds):
        return None
    came = set(str(n) for _, n in changes)
    words = _words(name)
    # Every reading got one time, every order one number.
    if (len(kinds) >= 8 and len(kinds) * 10 >= len(held) * 9 and len(left) * 4 <= len(kinds)
            and len(changes) * 10 >= len(held) * 9):
        return "merged", len(changes)
    # One value everywhere, and nothing else in the table or beside it changed.
    if (len(left) == 1 and 2 <= len(kinds) and len(held) >= 6 and alone and not words & (_MARKS | _ORDERING)
            and not _blank(held[0][1])):
        return "same", len(changes)
    # New codes for old: two kinds that were meant to get one each share it.
    if 3 <= len(kinds) <= 24 and len(kinds) * 3 <= len(held):
        goes = collections.defaultdict(set)
        for old, new in held:
            goes[str(old)].add(str(new))
        moved = {old: next(iter(new)) for old, new in goes.items() if new != {old}}
        if len(moved) >= 3 and len(came) >= 2 and all(len(new) == 1 for new in goes.values()):
            shared = [new for new, times in collections.Counter(moved.values()).items() if times == 2]
            plain = lambda text: re.sub(r"\W", "", text).lower()  # noqa: E731
            for new in shared:
                olds = [old for old, to in moved.items() if to == new]
                if len(set(plain(old)[:3] for old in olds)) == 2 and all(before.count(old) >= 2 for old in olds):
                    return "merged", sum(before.count(old) for old in olds)
    return None


def _wrong_column(held, changes):
    """A column of names or classes in which some rows now hold a number: the
    program counted the columns wrong where a name has a comma in it."""
    known = set(str(o) for o, _ in held)
    return (len(changes) >= 2 and len(held) >= 5 and len(changes) * 10 < len(held) * 9
            and not any(_number(o) for o, _ in held)
            and all(re.search(r"[^\W\d_]", str(o)) for o, _ in changes)
            and all(_number(n) and str(n) not in known for _, n in changes))


def _cents_lost(name, held, changes):
    """Whole amounts divided before they were multiplied: some became nothing,
    or all of them multiples of one large number."""
    if not _MONEY & _words(name):
        return 0
    numbers = [(_number(o), _number(n)) for o, n in changes]
    if len(numbers) < 3 or any(o is None or n is None or o[1] or n[1] or o[0] <= 0 for o, n in numbers):
        return 0
    old, new = [int(o[0]) for o, _ in numbers], [int(n[0]) for _, n in numbers]
    if len(set(new)) < 2 or 0 < min(new) and len(set(new)) == len(set(old)) and len(new) < 5:
        return 0
    import math
    step = math.gcd(*new)
    if step >= 10 and step % 10 and math.gcd(*old) < step:
        return len(new)
    return new.count(0) and len(new) if all(o < 1000 for o, n in zip(old, new) if not n) and step > 1 else 0


def spoiled_columns(names, pairs, elsewhere=None, alone=False):
    """Columns whose values can no longer be told: [(name, how, rows)]. `pairs`
    holds (old row, new row) for the rows in both versions; `elsewhere()` is
    every value of the new version, as text, in other columns; `alone` says
    that nothing but this table was changed."""
    out = []
    if len(pairs) < 1:
        return out
    changed, steady = [], 0
    for index in range(len(names)):
        moved = sum(1 for old, new in pairs
                    if not _blank(old[index]) and str(old[index]) != str(new[index]))
        if moved:
            changed.append((index, moved))
        elif len(set(str(old[index]) for old, _ in pairs)) >= min(5, len(pairs)):
            steady += 1

    def kept(index, values):
        pool = elsewhere(names[index]) if elsewhere else ()
        return bool(values) and sum(1 for v in values if str(v) in pool) * 10 >= len(values) * 9

    done = set()
    # Two columns that hold each other's values now.
    for at, (one, _) in enumerate(changed):
        for two, _ in changed[at + 1:]:
            told = [(o, n) for o, n in pairs if str(o[one]) != str(o[two])
                    and not (_blank(o[one]) and _blank(o[two]))]
            if len(told) < 3 or one in done or two in done:
                continue
            swapped = sum(1 for o, n in told if str(o[one]) == str(n[two]) and str(o[two]) == str(n[one]))
            if swapped * 5 >= len(told) * 4:
                done.update((one, two))
                out.append(("%s and %s" % (names[one], names[two]), "exchanged", swapped))
    for index, moved in changed:
        if index in done:
            continue
        name = names[index]
        held = [(o[index], n[index]) for o, n in pairs if not _blank(o[index]) and not _blank(n[index])]
        found = None
        changes = [(o, n) for o, n in held if str(o) != str(n)]
        overflow = sum(1 for o, n in changes if _overflowed(o, n))
        if overflow:
            found = ("digits", overflow)
        if not found:
            count = _dates_mixed(held)
            found = ("dates", count) if count else None
        if not found:
            retyped = [(o, n) for o, n in changes if _retyped(o, n)]
            found = ("retyped", len(retyped)) if len(retyped) >= 2 else None
        if not found and _wrong_column(held, changes):
            found = ("retyped", len(changes))
        if not found:
            shares = sorted(s for s in (_rounded(o, n) for o, n in changes) if s is not None)
            if (len(shares) >= 3 and len(shares) * 10 >= len(changes) * 9 and shares[len(shares) // 2] >= 0.001
                    and len(shares) * 3 >= len(held) and len(set(str(o) for o, _ in changes)) >= 3):
                found = ("rounded", len(shares))
        if not found:
            count = _cents_lost(name, held, changes)
            found = ("rounded", count) if count else _merged(name, held, changes, alone and len(changed) == 1)
        if not found:
            count = _cut(held)
            found = ("cut", count) if count else None
        if not found and steady and not _ORDERING.intersection(_words(name)):
            values = [str(o) for o, _ in held]
            if (len(set(values)) >= 5 and len(set(values)) * 2 >= len(values) and moved * 5 >= len(held) * 3
                    and collections.Counter(values) == collections.Counter(str(n) for _, n in held)):
                found = ("mixed", moved)
        if found and not kept(index, [o for o, n in changes]):
            out.append((name, found[0], found[1]))
    return out


# -- settings and other plain text -----------------------------------------

_SETTING = re.compile(r"""^[ \t]*(?:-[ \t]+)?["']?([A-Za-z_][\w.\- ]{0,60}?)["']?[ \t]*[:=][ \t]*"""
                      r"""(["']?)([^\n#]*?)\2[ \t]*,?[ \t]*(?:#.*)?$""", re.M)
_CLOCK = re.compile(r"^[1-9]\d*(?::[0-5]?\d){1,5}$")
_VERSION_WORDS = frozenset({"version", "versions", "python", "node", "ruby", "go", "php", "java", "tag",
                            "release", "image", "chart", "terraform", "postgres", "api"})
_PLACE_WORDS = frozenset({"country", "countries", "lang", "language", "locale", "region", "code",
                          "answer", "initials"})


def _base60(text):
    total = 0
    for part in text.split(":"):
        total = total * 60 + int(part)
    return str(total)


def _retyped(old, new):
    """A code read as a number: 02134 became 2134, SEPT2 became 2-Sep."""
    a, b = str(old).strip(), str(new).strip()
    if re.match(r"^0\d{3,}$", a):
        return b in (a.lstrip("0"), a.lstrip("0") + ".0")
    return bool(_SPREADSHEET_DATE.match(b)) and not _SPREADSHEET_DATE.match(a)


def retyped_settings(old, new):
    """Names of settings whose value became another one because a program
    read it as a number or a yes/no: 22:22 became 1342, 0077 became 63."""
    def tally(text):
        found = {}
        for name, _, value in _SETTING.findall(text):
            found.setdefault(name, collections.Counter())[value.strip()] += 1
        return found
    if len(old) > 1 << 20 or len(new) > 1 << 20:
        return []
    before, after = tally(old), tally(new)
    sure, likely = [], []
    for name, values in before.items():
        came = after.get(name, collections.Counter()) - values
        if not came:
            continue
        for value in values - after.get(name, collections.Counter()):
            if _CLOCK.match(value) and _base60(value) in came:
                sure.append(name)
            elif re.match(r"^0\d+$", value) and (
                    value.lstrip("0") in came or not re.search("[89]", value) and str(int(value, 8)) in came):
                likely.append(name)
            elif (re.match(r"^\d+\.\d*0$", value) and value.rstrip("0") in came
                  and _VERSION_WORDS.intersection(_words(name))):
                sure.append(name)
            elif (value.lower() in ("no", "on", "off", "yes") and _PLACE_WORDS.intersection(_words(name))
                  and {"false", "true", "False", "True"}.intersection(came)):
                sure.append(name)
    found = sure + (likely if sure or len(likely) >= 2 else [])
    return list(dict.fromkeys(found))


def rounded_numbers(old, new):
    """Long numbers of a text that came back with other last digits."""
    if len(old) > 4 << 20:
        return []
    before = set(_LONG.findall(old))
    if not before:
        return []
    gone = before - set(_LONG.findall(new))
    if not gone:
        return []
    came = collections.defaultdict(list)
    for number in set(_LONG.findall(new)) - before:
        came[(len(number), number[:14])].append(number)
    spread = set(re.findall(r"(?<![\w.])\d(?:\.\d+)?[eE]\+?\d+", new)) - set(
        re.findall(r"(?<![\w.])\d(?:\.\d+)?[eE]\+?\d+", old))
    return [number for number in sorted(gone)
            if any(_overflowed(number, n) for n in came.get((len(number), number[:14]), ()))
            or any(_overflowed(number, n) for n in spread)]


# -- which line belongs to which -------------------------------------------

def torn_apart(old, new):
    """True for a text with the same lines in another order, where the
    indented lines no longer stand below the line they belong to."""
    def lines_of(text):
        return [line.rstrip() for line in text.splitlines() if line.strip()]

    def belongs(lines):
        found, head = collections.Counter(), None
        for line in lines:
            if line[:1] in " \t":
                found[(head, line.strip())] += 1
            else:
                head = line
        return found

    before, after = lines_of(old), lines_of(new)
    if len(before) < 6 or len(before) != len(after):
        return False
    if collections.Counter(before) != collections.Counter(after):
        return False
    pairs = belongs(before)
    total = sum(pairs.values())
    return total >= 3 and sum((pairs & belongs(after)).values()) * 2 < total


# -- letters ---------------------------------------------------------------

def letters_lost(old, new):
    """True when the accented or foreign letters of a text were replaced by
    question marks, dropped, or turned into the usual wrong pairs."""
    special = [c for c in old if ord(c) > 127 and c.isalpha()]
    if len(special) < 3 or len(new) > len(old) * 4:
        return False
    left = sum(1 for c in new if ord(c) > 127 and c.isalpha())
    marks = new.count("?") + new.count("\ufffd") - old.count("?") - old.count("\ufffd")
    if marks >= 3 and marks * 2 >= len(special) and left * 2 <= len(special):
        return True
    for wrong in ("cp1252", "latin-1"):
        try:
            if old.encode("utf-8").decode(wrong) == new:
                return True
        except UnicodeError:
            continue
    return False


# -- numbered files --------------------------------------------------------

def order_lost(moves):
    """`moves`: [(old path, new path)]. The new paths of files that were
    numbered again after a sort by name, so that 10 came before 2: the order
    their old numbers gave is gone."""
    groups = {}
    for old, new in moves:
        a, b = old.rpartition("/"), new.rpartition("/")
        was, now = re.search(r"\d+", a[2]), re.search(r"\d+", b[2])
        if was and now:
            groups.setdefault((a[0], b[0]), []).append((int(was.group()), int(now.group()), a[2], new))
    lost = []
    for items in groups.values():
        if (len(items) < 4 or len(set(i[0] for i in items)) < len(items)
                or len(set(i[1] for i in items)) < len(items)):
            continue
        after = [i[2] for i in sorted(items, key=lambda i: i[1])]
        if after == sorted(after) and after != [i[2] for i in sorted(items)]:
            lost += [i[3] for i in items]
    return lost


# -- the same change twice -------------------------------------------------

_ANY_NUMBER = re.compile(r"(?<![\w.])[+-]?\d+(?:\.\d+)?(?![\w.])")


def rescaled(pairs):
    """How many numbers were all multiplied by one factor or moved by one
    amount, from [(old, new)], or 0. That is a conversion: right once, wrong
    when it is done again."""
    numbers = [(_number(o), _number(n)) for o, n in pairs]
    numbers = [(o[0], n[0]) for o, n in numbers if o and n and o[0]]
    changed = [(o, n) for o, n in numbers if o != n]
    if len(changed) < 3 or len(set(o for o, _ in changed)) < 3 or len(changed) * 2 < len(numbers):
        return 0
    ratios = sorted(n / o for o, n in changed)
    steps = sorted(n - o for o, n in changed)
    middle, step = ratios[len(ratios) // 2], steps[len(steps) // 2]
    same = sum(1 for o, n in changed if abs(n - o * middle) <= max(0.011, abs(n) * 0.01))
    level = sum(1 for o, n in changed if abs(n - o - step) <= 0.011)
    return len(changed) if max(same, level) * 10 >= len(changed) * 9 else 0


def rescaled_text(old, new):
    """The same for the numbers of a text, in the order they stand there."""
    if len(old) > 1 << 20 or len(new) > 1 << 20:
        return 0
    before, after = _ANY_NUMBER.findall(old), _ANY_NUMBER.findall(new)
    if len(before) != len(after):
        return 0
    # Years, row numbers and dates stay as they are.
    return rescaled([(o, n) for o, n in zip(before, after) if o != n])
