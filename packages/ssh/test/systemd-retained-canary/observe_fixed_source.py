"""Read a fixed synthetic journal through caller-held descriptors.

The fixture must independently supply the original identity and a freshly
corroborated current descriptor, keeping both live throughout the read. The
observer cannot find the current name or authenticate either the supplier or
the writer. The frame is test data only, not a P2 report or transport format.
"""

from dataclasses import dataclass, field
import os
import re
import stat


MAX_BYTES = 16_384
MAX_RECORDS = 64
MAX_SAFE = (1 << 53) - 1
ATTEMPT = re.compile(r"[a-z0-9-]{1,64}", re.ASCII)
DECIMAL = re.compile(rb"0|[1-9][0-9]{0,15}")


@dataclass(frozen=True, slots=True)
class Anchor:
    attempt: str
    generation: int
    device: int
    inode: int


@dataclass(frozen=True, slots=True)
class Fact:
    position: int
    sequence: int
    kind: str
    code: int | None


@dataclass(frozen=True, slots=True)
class Snapshot:
    anchor: Anchor = field(repr=False)
    cursor: int
    _prefix: bytes = field(repr=False)

    @property
    def cut(self):
        return len(self._prefix)


@dataclass(frozen=True, slots=True)
class Reading:
    status: str
    snapshot: Snapshot | None
    facts: tuple[Fact, ...] = ()
    from_cut: int | None = None
    reason: str | None = None

    @property
    def continuity_break(self):
        return self.status == "unknown"


class _Uncertain(Exception):
    pass


def _integer(raw, lower, upper):
    if not DECIMAL.fullmatch(raw):
        raise _Uncertain("malformed")
    value = int(raw)
    if not lower <= value <= upper:
        raise _Uncertain("malformed")
    return value


def _anchored(anchor, held_fd, current_fd):
    return (
        isinstance(anchor, Anchor)
        and type(anchor.attempt) is str
        and ATTEMPT.fullmatch(anchor.attempt) is not None
        and type(anchor.generation) is int
        and 1 <= anchor.generation <= MAX_SAFE
        and type(anchor.device) is int
        and anchor.device >= 0
        and type(anchor.inode) is int
        and anchor.inode > 0
        and type(held_fd) is int
        and held_fd >= 0
        and type(current_fd) is int
        and current_fd >= 0
        and current_fd != held_fd
    )


def _stamp(anchor, fd):
    info = os.fstat(fd)
    if (
        not stat.S_ISREG(info.st_mode)
        or (info.st_dev, info.st_ino) != (anchor.device, anchor.inode)
        or info.st_nlink == 0
    ):
        raise _Uncertain("identity")
    return (info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink)


def _read_cut(anchor, held_fd, current_fd):
    if not hasattr(os, "pread"):
        raise _Uncertain("unavailable")
    start = _stamp(anchor, held_fd)
    size = start[0]
    if not 0 <= size <= MAX_BYTES:
        raise _Uncertain("limit")
    if _stamp(anchor, current_fd) != start:
        raise _Uncertain("unstable")
    prefix = os.pread(held_fd, size, 0)
    if len(prefix) != size or os.pread(current_fd, size, 0) != prefix:
        raise _Uncertain("unstable")
    if _stamp(anchor, held_fd) != start or _stamp(anchor, current_fd) != start:
        raise _Uncertain("unstable")
    return prefix


def _facts(anchor, prefix, prior_cursor):
    header, separator, body = prefix.partition(b"\n")
    if not separator or (body and not body.endswith(b"\n")):
        raise _Uncertain("malformed")
    expected = f"A1OBS1\t{anchor.attempt}\t{anchor.generation}".encode("ascii")
    if header != expected:
        raise _Uncertain("identity")
    rows = body[:-1].split(b"\n") if body else []
    if len(rows) > MAX_RECORDS:
        raise _Uncertain("limit")

    seen = {}
    parent_code = None
    fresh = []
    for position, row in enumerate(rows):
        parts = row.split(b"\t")
        if len(parts) != 4 or _integer(parts[0], 0, MAX_RECORDS - 1) != position:
            raise _Uncertain("malformed")
        sequence = _integer(parts[1], 1, MAX_SAFE)
        if parts[2:] == [b"note", b"-"]:
            value = ("note", None)
        elif parts[2] == b"parent-exit":
            code = _integer(parts[3], 0, 255)
            if parent_code is not None and parent_code != code:
                raise _Uncertain("conflict")
            parent_code = code
            value = ("parent-exit", code)
        else:
            raise _Uncertain("malformed")

        if sequence in seen:
            if seen[sequence] != value:
                raise _Uncertain("conflict")
            continue
        seen[sequence] = value
        if position >= prior_cursor:
            fresh.append(Fact(position, sequence, *value))
    return len(rows), tuple(fresh)


def observe(anchor, held_fd, current_fd, prior=None):
    """Return a stable cut, its exact replay, a later append, or a continuity break.

    ``prior`` is the caller's trusted in-memory snapshot from this observer.
    No returned fact is inferred from absence. An append is reported only by
    a subsequent stable read with the same preceding bytes; a race during a
    sample gives no positive. This is not a lock or a guarantee against a
    concurrent writer able to change and restore state between observations.
    """
    try:
        if not _anchored(anchor, held_fd, current_fd):
            raise _Uncertain("unanchored")
        if prior is not None and prior.anchor != anchor:
            raise _Uncertain("identity")
        prefix = _read_cut(anchor, held_fd, current_fd)
        if prior is not None and not prefix.startswith(prior._prefix):
            raise _Uncertain("prefix-changed")
        if prior is not None and prefix == prior._prefix:
            return Reading("replay", prior, from_cut=prior.cut)
        cursor, facts = _facts(anchor, prefix, 0 if prior is None else prior.cursor)
        snapshot = Snapshot(anchor, cursor, prefix)
        if prior is None:
            return Reading("snapshot", snapshot, facts)
        return Reading("append", snapshot, facts, from_cut=prior.cut)
    except _Uncertain as error:
        return Reading("unknown", prior, reason=error.args[0])
    except (OSError, OverflowError):
        return Reading("unknown", prior, reason="unavailable")
