"""The hub's fonts only cover ASCII, so text sent to it is folded down."""
import unicodedata

_REPLACE = {
    "‘": "'", "’": "'", "“": '"', "”": '"',
    "–": "-", "—": "-", "…": "...", "·": "-", "•": "-",
}


def table(cfg: dict, name: str) -> dict:
    """A [section] of config.toml; empty when it's missing or isn't a table."""
    t = cfg.get(name)
    return t if isinstance(t, dict) else {}


def ascii_fold(s: str | None, limit: int = 120) -> str:
    if not s:
        return ""
    s = "".join(_REPLACE.get(c, c) for c in s)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii")
    s = " ".join(s.split())
    return s[:limit]
