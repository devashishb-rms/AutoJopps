"""Answer memory and question answering shared by the extension API."""
import re

from .ai import draft_answer
from .db import AnswerMemory


def normalize_q(q: str) -> str:
    return re.sub(r"[^a-z0-9 ]", "", (q or "").lower()).strip()


def lookup_answer(db, user_id: int, question: str):
    nq = normalize_q(question)
    best, score = None, 0.0
    for r in db.query(AnswerMemory).filter_by(user_id=user_id).all():
        a, b = set(nq.split()), set(r.normalized.split())
        s = len(a & b) / max(1, len(a | b))
        if s > score:
            best, score = r, s
    if best and score >= 0.6 and best.confirmed:
        best.uses += 1
        return best.answer, score
    return None, score


def remember(db, user_id: int, question: str, answer: str, source: str = "user"):
    nq = normalize_q(question)
    row = db.query(AnswerMemory).filter_by(user_id=user_id, normalized=nq).first()
    if row:
        row.answer, row.source, row.confirmed = answer, source, True
        return row
    row = AnswerMemory(user_id=user_id, question=question, normalized=nq, answer=answer, source=source, confirmed=True)
    db.add(row)
    return row


def answer_question(db, user_id: int, question: str, options, profile: dict, prefs: dict):
    """Memory first, then profile rules / model. Returns dict(answer, source, confident)."""
    ans, sc = lookup_answer(db, user_id, question)
    if ans is not None:
        return {"answer": _fit_option(ans, options), "source": "memory", "confident": True}
    ans, source, confident = draft_answer(question, profile, prefs)
    if options and ans:
        fitted = _fit_option(ans, options)
        confident = confident and fitted in options
        ans = fitted
    return {"answer": ans, "source": source, "confident": bool(confident and ans)}


def _fit_option(answer: str, options):
    """Maps a free-text answer onto one of the offered options (yes/no, numeric bands) when possible."""
    if not options:
        return answer
    a = (answer or "").strip().lower()
    for o in options:
        if o.strip().lower() == a:
            return o
    yes = {"yes", "y", "true", "willing", "open"}
    no = {"no", "n", "false", "not"}
    for o in options:
        ol = o.strip().lower()
        if a in yes and ol.startswith("y"):
            return o
        if a in no and ol.startswith("n"):
            return o
    m = re.search(r"\d+(?:\.\d+)?", a)
    if m:
        v = float(m.group(0))
        parsed = [(o, [float(x) for x in re.findall(r"\d+(?:\.\d+)?", o)]) for o in options]

        def band(strict):
            for o, nums in parsed:
                if len(nums) == 2 and ((nums[0] <= v < nums[1]) if strict else (nums[0] <= v <= nums[1])):
                    return o

        def open_ended():
            for o, nums in parsed:
                low = o.lower()
                if len(nums) == 1 and (("+" in o or "above" in low or "more" in low or "over" in low) and v >= nums[0]):
                    return o
                if len(nums) == 1 and (("less" in low or "below" in low or "under" in low) and v < nums[0]):
                    return o

        hit = band(True) or open_ended() or band(False)   # 40 -> '40-80'; 80 -> '80+'; otherwise inclusive
        if hit:
            return hit
    return answer
