"""错题复盘的独立调度状态。

错题本负责“当前是否需要巩固”，复盘文件负责“什么时候再看、看几次后归为已掌握”。
两份数据分开，是为了保持普通刷题连续答对两次移出错题本的原有行为。
"""

import hashlib
import json
import re
import time
import unicodedata
import uuid
from datetime import datetime, timedelta
from pathlib import Path

from ..config import settings


REVIEW_FILE = settings.data_dir / "quiz" / "review_schedule.json"
SYNC_QUEUE_FILE = settings.data_dir / "quiz" / "review_sync_queue.json"
REVIEW_META_FILE = settings.data_dir / "quiz" / "review_meta.json"
REVIEW_STAGES = (1, 3, 7, 15)
ERROR_CAUSES = ("概念不清", "概念混淆", "粗心", "超纲")


class ReviewError(RuntimeError):
    pass


def _normalise_topic_id(topic: str) -> str:
    text = unicodedata.normalize("NFKC", str(topic or "")).strip().casefold()
    return re.sub(r"[\s·•:：,，。；;、/\\|\-—_（）()\[\]【】{}\"'“”‘’!?！？]+", "", text) or "uncategorised"


def _question_id(topic: str, qtype: str, stem: str, correct_answer: list[str]) -> str:
    payload = "\u0000".join(
        [
            _normalise_topic_id(topic),
            str(qtype or "").strip().lower(),
            unicodedata.normalize("NFKC", str(stem or "")).strip(),
            ",".join(sorted(str(key).upper() for key in correct_answer or [])),
        ]
    )
    return "q_" + hashlib.sha1(payload.encode("utf-8")).hexdigest()


def _grade_fingerprint(graded: list[dict], paper: dict) -> str:
    payload = {
        "paper_id": str(paper.get("paper_id") or ""),
        "answers": [
            {
                "topic": str(question.get("topic") or ""),
                "type": str(question.get("type") or ""),
                "stem": str(question.get("stem") or ""),
                "user_answer": list(question.get("user_answer") or []),
                "user_answer_text": str(question.get("user_answer_text") or ""),
                "is_correct": bool(question.get("is_correct")),
            }
            for question in graded
            if isinstance(question, dict)
        ],
    }
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha1(encoded.encode("utf-8")).hexdigest()


def _start_of_next_day(now: int | None = None) -> int:
    now = int(now if now is not None else time.time())
    next_day = datetime.fromtimestamp(now) + timedelta(days=1)
    return int(next_day.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())


def _start_of_today(now: int | None = None) -> int:
    now = int(now if now is not None else time.time())
    today = datetime.fromtimestamp(now)
    return int(today.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())


def _dashboard_task(topic_id: str, topic: str, records: list[dict]) -> dict:
    source_docs: list[str] = []
    public_records: list[dict] = []
    review_ids: list[str] = []
    for record in records:
        review_id = record.get("review_id")
        if review_id:
            review_ids.append(review_id)
        public_records.append(_public_record(record))
        lineage = record.get("source_lineage") if isinstance(record.get("source_lineage"), dict) else {}
        for title in lineage.get("paper_doc_titles") or []:
            if title and title not in source_docs:
                source_docs.append(title)
    return {
        "topic_id": topic_id,
        "topic": topic,
        "due_count": len(records),
        "review_ids": review_ids,
        "source_docs": source_docs,
        "records": public_records,
    }


def _load_state() -> dict:
    if not REVIEW_FILE.exists():
        return {"schema_version": 1, "records": []}
    try:
        state = json.loads(REVIEW_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {"schema_version": 1, "records": []}
    if not isinstance(state, dict) or not isinstance(state.get("records"), list):
        return {"schema_version": 1, "records": []}
    return {
        "schema_version": 1,
        "records": [item for item in state["records"] if isinstance(item, dict)],
    }


def _save_state(state: dict) -> None:
    REVIEW_FILE.parent.mkdir(parents=True, exist_ok=True)
    REVIEW_FILE.write_text(
        json.dumps(state, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _processed_grade_entries(state: dict) -> list[dict]:
    entries = state.get("processed_grades")
    if not isinstance(entries, list):
        entries = []
    entries = [item for item in entries if isinstance(item, dict)]
    state["processed_grades"] = entries
    return entries


def _find_processed_grade(state: dict, fingerprint: str) -> dict | None:
    return next(
        (
            item
            for item in _processed_grade_entries(state)
            if item.get("fingerprint") == fingerprint
        ),
        None,
    )


def _remember_processed_grade(
    state: dict,
    fingerprint: str,
    result: dict,
    now: int,
    completion_key: str = "",
) -> None:
    entries = _processed_grade_entries(state)
    entries.append(
        {
            "fingerprint": fingerprint,
            "result": result,
            "processed_at": now,
            "completion_key": completion_key,
        }
    )
    state["processed_grades"] = entries[-200:]


def _load_json_file(path: Path, default: dict) -> dict:
    if not path.exists():
        return dict(default)
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return dict(default)
    return loaded if isinstance(loaded, dict) else dict(default)


def _save_json_file(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _load_sync_queue() -> dict:
    state = _load_json_file(
        SYNC_QUEUE_FILE,
        {"schema_version": 1, "pending": []},
    )
    if not isinstance(state.get("pending"), list):
        state["pending"] = []
    state["pending"] = [item for item in state["pending"] if isinstance(item, dict)]
    return state


def _save_sync_queue(state: dict) -> None:
    _save_json_file(SYNC_QUEUE_FILE, state)


def enqueue_failed_sync(graded: list[dict], paper: dict, error: Exception) -> None:
    state = _load_sync_queue()
    state["pending"].append(
        {
            "sync_id": "sync_" + uuid.uuid4().hex,
            "graded": graded,
            "paper": paper,
            "error": repr(error),
            "attempts": 0,
            "created_at": int(time.time()),
            "last_attempt_at": 0,
        }
    )
    _save_sync_queue(state)


def retry_pending_syncs() -> dict:
    state = _load_sync_queue()
    remaining: list[dict] = []
    retried = 0
    now = int(time.time())
    for item in state["pending"]:
        try:
            sync_grade(item.get("graded") or [], item.get("paper") or {})
            retried += 1
        except Exception as exc:
            item["attempts"] = int(item.get("attempts") or 0) + 1
            item["last_attempt_at"] = now
            item["last_error"] = repr(exc)
            remaining.append(item)
    state["pending"] = remaining
    _save_sync_queue(state)
    return {
        "retried": retried,
        "pending_count": len(remaining),
    }


def _local_date(now: int) -> str:
    return datetime.fromtimestamp(int(now)).strftime("%Y-%m-%d")


def _load_review_meta() -> dict:
    meta = _load_json_file(
        REVIEW_META_FILE,
        {
            "schema_version": 1,
            "current_streak": 0,
            "longest_streak": 0,
            "last_completion_date": "",
            "total_completed_days": 0,
            "total_passed_sessions": 0,
            "completed_paper_keys": [],
        },
    )
    for key in (
        "current_streak",
        "longest_streak",
        "total_completed_days",
        "total_passed_sessions",
    ):
        meta[key] = max(0, int(meta.get(key) or 0))
    meta["last_completion_date"] = str(meta.get("last_completion_date") or "")
    if not isinstance(meta.get("completed_paper_keys"), list):
        meta["completed_paper_keys"] = []
    meta["completed_paper_keys"] = [
        str(item) for item in meta["completed_paper_keys"] if item
    ]
    return meta


def update_completion_streak(now: int | None = None, completion_key: str = "") -> dict:
    now = int(now if now is not None else time.time())
    completion_date = _local_date(now)
    meta = _load_review_meta()
    completion_key = str(completion_key)
    if completion_key and completion_key in meta["completed_paper_keys"]:
        _save_json_file(REVIEW_META_FILE, meta)
        return meta

    meta["total_passed_sessions"] += 1

    if completion_key:
        meta["completed_paper_keys"].append(completion_key)
    is_new_day = meta["last_completion_date"] != completion_date

    if meta["last_completion_date"] == completion_date:
        pass
    elif meta["last_completion_date"]:
        last_day = datetime.strptime(meta["last_completion_date"], "%Y-%m-%d").date()
        current_day = datetime.strptime(completion_date, "%Y-%m-%d").date()
        meta["current_streak"] = (
            meta["current_streak"] + 1
            if (current_day - last_day).days == 1
            else 1
        )
    else:
        meta["current_streak"] = 1

    meta["last_completion_date"] = completion_date
    if is_new_day:
        meta["total_completed_days"] += 1
    meta["longest_streak"] = max(meta["longest_streak"], meta["current_streak"])
    meta["completed_paper_keys"] = meta["completed_paper_keys"][-500:]
    _save_json_file(REVIEW_META_FILE, meta)
    return meta


def _record_by_question_id(records: list[dict], question_id: str) -> dict | None:
    return next((item for item in records if item.get("question_id") == question_id), None)


def _base_record(question: dict, paper: dict, now: int) -> dict:
    topic = str(question.get("topic") or "未分类")
    qtype = str(question.get("type") or "single")
    correct_answer = list(question.get("correct_answer") or [])
    stem = str(question.get("stem") or "")
    source_doc_id = str(question.get("source_doc_id") or "")
    source_docs = list(question.get("source_docs") or [])
    if not source_doc_id and source_docs:
        source_doc_id = str((source_docs[0] or {}).get("doc_id") or "")
    return {
        "review_id": "rv_" + uuid.uuid4().hex,
        "question_id": _question_id(topic, qtype, stem, correct_answer),
        "question_key": stem[:120],
        "topic": topic,
        "topic_id": _normalise_topic_id(topic),
        "type": qtype,
        "stem": stem,
        "options": list(question.get("options") or []),
        "correct_answer": correct_answer,
        "correct_answer_text": str(question.get("correct_answer_text") or ""),
        "explanation": str(question.get("explanation") or ""),
        "source_title": str(question.get("source_title") or ""),
        "source_lineage": {
            "paper_id": str(paper.get("paper_id") or ""),
            "source_doc_id": source_doc_id,
            "source_docs": source_docs,
            "source_chunk_ids": list(question.get("source_chunk_ids") or []),
            "paper_doc_ids": list(paper.get("doc_ids") or []),
            "paper_doc_titles": list(paper.get("doc_titles") or []),
        },
        "status": "active",
        "review_stage": 0,
        "review_pass_count": 0,
        "next_review_at": _start_of_next_day(now),
        "last_review_at": 0,
        "error_causes_history": [],
        "wrong_count": 1,
        "graduated_count": 0,
        "created_at": now,
        "updated_at": now,
    }


def _record_from_mistake(item: dict, now: int) -> dict:
    paper = {
        "paper_id": str(item.get("paper_id") or ""),
        "doc_ids": list(item.get("paper_doc_ids") or []),
        "doc_titles": list(item.get("paper_doc_titles") or []),
    }
    question = {
        **item,
        "source_doc_id": str(item.get("source_doc_id") or ""),
        "source_docs": list(item.get("source_docs") or []),
        "source_chunk_ids": list(item.get("source_chunk_ids") or []),
        "correct_answer_text": item.get("correct_answer_text", ""),
    }
    record = _base_record(question, paper, now)
    record["wrong_count"] = max(1, int(item.get("wrong_count") or 1))
    record["created_at"] = int(item.get("created_at") or now)
    # 历史错题只补齐调度，不虚构曾经复习过的结果。
    record["next_review_at"] = 0
    return record


def migrate_legacy_mistakes() -> int:
    """把没有复盘记录的历史错题补进调度表；只新增记录，不删除数据。"""
    from . import quiz as quiz_service

    mistakes = quiz_service.list_mistakes(limit=10_000)
    state = _load_state()
    records = state["records"]
    known_ids = {item.get("question_id") for item in records}
    known_keys = {item.get("question_key") for item in records}
    now = int(time.time())
    created = 0
    for item in mistakes:
        if not isinstance(item, dict) or not item.get("key"):
            continue
        topic = str(item.get("topic") or "未分类")
        qid = _question_id(
            topic,
            str(item.get("type") or "single"),
            str(item.get("stem") or ""),
            list(item.get("correct_answer") or []),
        )
        key = str(item.get("key"))
        if qid in known_ids or key in known_keys:
            continue
        record = _record_from_mistake(item, now)
        records.append(record)
        known_ids.add(qid)
        known_keys.add(key)
        created += 1
    if created:
        _save_state(state)
    return created


def sync_wrong_answers(graded: list[dict], paper: dict) -> dict:
    """普通交卷后同步错题；答对只保留现有错题本行为，不推进复盘。"""
    state = _load_state()
    records = state["records"]
    now = int(time.time())
    next_review_at = _start_of_next_day(now)
    synced_wrong = 0

    for question in graded:
        if not isinstance(question, dict) or question.get("is_correct"):
            continue
        qid = _question_id(
            str(question.get("topic") or "未分类"),
            str(question.get("type") or "single"),
            str(question.get("stem") or ""),
            list(question.get("correct_answer") or []),
        )
        record = _record_by_question_id(records, qid)
        if not record:
            record = _base_record(question, paper, now)
            records.append(record)
        else:
            record["wrong_count"] = max(1, int(record.get("wrong_count") or 0) + 1)
            record["status"] = "active"
            record["review_stage"] = 0
            record["review_pass_count"] = 0
            record["created_at"] = int(record.get("created_at") or now)
            for key in ("correct_answer_text", "explanation", "user_answer_text"):
                if question.get(key):
                    record[key] = str(question[key])

        record["next_review_at"] = next_review_at
        record["user_answer_text"] = str(question.get("user_answer_text") or "")
        record["updated_at"] = now
        synced_wrong += 1

    _save_state(state)
    return {"synced_wrong": synced_wrong}


def archive_by_question_key(key: str) -> None:
    """手动移出错题本时保留复盘履历，只标记为已移除。"""
    state = _load_state()
    changed = False
    now = int(time.time())
    for record in state["records"]:
        if record.get("question_key") == key and record.get("status") != "archived":
            record["status"] = "archived"
            record["updated_at"] = now
            changed = True
    if changed:
        _save_state(state)


def complete_review_practice(graded: list[dict], paper: dict) -> dict | None:
    """复盘练习整卷通过才推进；任一题错则回一天。"""
    context = paper.get("generation_context") if isinstance(paper.get("generation_context"), dict) else {}
    if context.get("kind") != "review_practice":
        return None
    review_ids = {str(item) for item in context.get("review_ids") or [] if item}
    if not review_ids:
        return None

    state = _load_state()
    records = [item for item in state["records"] if item.get("review_id") in review_ids]
    if not records:
        return None

    passed = bool(graded) and all(bool(item.get("is_correct")) for item in graded)
    now = int(time.time())
    for record in records:
        record["last_review_at"] = now
        record["updated_at"] = now
        if not passed:
            record["status"] = "active"
            record["review_stage"] = 0
            record["review_pass_count"] = 0
            record["next_review_at"] = _start_of_next_day(now)
            continue

        record["review_pass_count"] = int(record.get("review_pass_count") or 0) + 1
        record["review_stage"] = min(len(REVIEW_STAGES), int(record.get("review_stage") or 0) + 1)
        if record["review_pass_count"] >= len(REVIEW_STAGES):
            record["status"] = "graduated"
            record["graduated_count"] = int(record.get("graduated_count") or 0) + 1
            record["next_review_at"] = 0
        else:
            record["next_review_at"] = now + REVIEW_STAGES[record["review_stage"] - 1] * 86_400
    result = {"passed": passed, "review_count": len(records)}
    completion_key = "paper:" + str(paper.get("paper_id") or "")
    _remember_processed_grade(
        state,
        _grade_fingerprint(graded, paper),
        result,
        now,
        completion_key if passed else "",
    )
    _save_state(state)
    if passed:
        update_completion_streak(now, completion_key)
    return result


def sync_grade(graded: list[dict], paper: dict) -> dict | None:
    fingerprint = _grade_fingerprint(graded, paper)
    state = _load_state()
    processed = _find_processed_grade(state, fingerprint)
    if processed:
        completion_key = str(processed.get("completion_key") or "")
        if completion_key:
            update_completion_streak(
                int(processed.get("processed_at") or time.time()),
                completion_key,
            )
        return processed.get("result")

    context = paper.get("generation_context") if isinstance(paper.get("generation_context"), dict) else {}
    if context.get("kind") == "review_practice":
        return complete_review_practice(graded, paper)
    result = sync_wrong_answers(graded, paper)
    state = _load_state()
    _remember_processed_grade(state, fingerprint, result, int(time.time()), "")
    _save_state(state)
    return result


def update_error_cause(review_id: str, cause: str) -> dict:
    if cause not in ERROR_CAUSES:
        raise ReviewError("错因必须是：概念不清、概念混淆、粗心、超纲。")
    state = _load_state()
    record = next((item for item in state["records"] if item.get("review_id") == review_id), None)
    if not record:
        raise ReviewError("复盘记录不存在。")
    history = [item for item in record.get("error_causes_history") or [] if isinstance(item, dict)]
    history.append({"cause": cause, "marked_at": int(time.time())})
    record["error_causes_history"] = history[-20:]
    record["updated_at"] = int(time.time())
    _save_state(state)
    return _public_record(record)


def _public_record(record: dict) -> dict:
    copied = dict(record)
    copied["error_causes"] = [
        str(item.get("cause") or "")
        for item in (record.get("error_causes_history") or [])
        if isinstance(item, dict) and item.get("cause")
    ]
    return copied


def list_records() -> list[dict]:
    migrate_legacy_mistakes()
    return [_public_record(item) for item in _load_state()["records"]]


def get_record(review_id: str) -> dict:
    """按复盘标识读取单条记录，供表达训练绑定错题来源。"""
    key = str(review_id or "").strip()
    if not key:
        raise ReviewError("缺少复盘记录标识。")
    record = next(
        (
            item
            for item in _load_state()["records"]
            if str(item.get("review_id") or "") == key
        ),
        None,
    )
    if not record:
        raise ReviewError("复盘记录不存在或已被移除。")
    return _public_record(record)


def list_topic_records(topic_id: str) -> list[dict]:
    """读取同一知识点下的全部错题，供表达训练合并成一道问答题。"""
    key = str(topic_id or "").strip()
    if not key:
        return []
    return [
        _public_record(item)
        for item in _load_state()["records"]
        if str(
            item.get("topic_id")
            or _normalise_topic_id(item.get("topic") or "")
        )
        == key
    ]


def get_dashboard() -> dict:
    migrate_legacy_mistakes()
    records = _load_state()["records"]
    meta = _load_review_meta()
    pending_count = len(_load_sync_queue()["pending"])
    now = int(time.time())
    today_start = _start_of_today(now)
    due = [
        item
        for item in records
        if item.get("status") == "active" and int(item.get("next_review_at") or 0) <= now
    ]
    due_ids = {item.get("review_id") for item in due}
    today_new = [
        item
        for item in records
        if item.get("status") == "active"
        and int(item.get("created_at") or 0) >= today_start
        and int(item.get("review_stage") or 0) == 0
        and item.get("review_id") not in due_ids
    ]
    due_groups: dict[str, list[dict]] = {}
    for record in due:
        topic_id = str(record.get("topic_id") or _normalise_topic_id(record.get("topic") or ""))
        due_groups.setdefault(topic_id, []).append(record)

    today_groups: dict[str, list[dict]] = {}
    for record in today_new:
        topic_id = str(record.get("topic_id") or _normalise_topic_id(record.get("topic") or ""))
        today_groups.setdefault(topic_id, []).append(record)

    def sorted_tasks(groups: dict[str, list[dict]]) -> list[dict]:
        tasks = [
            _dashboard_task(
                topic_id,
                grouped_records[0].get("topic") or "未分类",
                grouped_records,
            )
            for topic_id, grouped_records in groups.items()
        ]
        return sorted(tasks, key=lambda item: (-item["due_count"], item["topic"]))

    due_tasks = sorted_tasks(due_groups)
    today_tasks = sorted_tasks(today_groups)
    return {
        "due_count": len(due),
        "today_new_count": len(today_new),
        "active_count": sum(item.get("status") == "active" for item in records),
        "graduated_count": sum(item.get("status") == "graduated" for item in records),
        "archived_count": sum(item.get("status") == "archived" for item in records),
        "sync_pending_count": pending_count,
        "current_streak": meta["current_streak"],
        "longest_streak": meta["longest_streak"],
        "total_completed_days": meta["total_completed_days"],
        "tasks": due_tasks,
        "today_tasks": today_tasks,
        "updated_at": now,
    }


def get_knowledge_map() -> dict:
    from . import quiz as quiz_service

    return quiz_service.get_progress()


def build_weak_topics_brief(limit: int = 3) -> str:
    """复用现有错题复盘状态，提取最需追问的薄弱知识点供模拟面试官参考。"""
    if limit <= 0:
        return ""
    dashboard = get_dashboard()
    picked: list[tuple[str, int]] = []
    seen_ids: set[str] = set()
    for bucket in (dashboard.get("tasks") or [], dashboard.get("today_tasks") or []):
        for task in bucket:
            topic_id = str(task.get("topic_id") or "")
            topic = str(task.get("topic") or "").strip()
            count = int(task.get("due_count") or 0)
            if not topic or topic == "未分类" or topic_id in seen_ids:
                continue
            seen_ids.add(topic_id)
            picked.append((topic, max(1, count)))
            if len(picked) >= limit:
                break
        if len(picked) >= limit:
            break
    if len(picked) < limit:
        counts: dict[str, int] = {}
        labels: dict[str, str] = {}
        for item in _load_state()["records"]:
            if item.get("status") != "active":
                continue
            topic_id = str(item.get("topic_id") or _normalise_topic_id(item.get("topic") or ""))
            topic = str(item.get("topic") or "").strip()
            if not topic or topic == "未分类" or topic_id in seen_ids:
                continue
            counts[topic_id] = counts.get(topic_id, 0) + 1
            labels.setdefault(topic_id, topic)
        for topic_id, count in sorted(counts.items(), key=lambda pair: (-pair[1], labels[pair[0]])):
            picked.append((labels[topic_id], count))
            if len(picked) >= limit:
                break
    if not picked:
        return ""
    lines = ["【候选人近期薄弱知识点（来自错题复盘，可在合适时机结合岗位追问以检验掌握情况，不要生硬报题号）】"]
    lines.extend(f"- {topic}（待巩固 {count} 题）" for topic, count in picked)
    return "\n".join(lines)


def generate_practice_paper(
    topic_id: str,
    total: int = 5,
    include_today: bool = False,
    include_active: bool = False,
) -> dict:
    """为一个知识点生成 5 道复盘变形题，并绑定本次要推进的复盘记录。

    默认只取已到期的待巩固记录；全部错题页需要针对任意待巩固知识点重做，
    可以传 include_active=True，此时不再受 next_review_at 限制。
    """
    from . import knowledge as knowledge_service
    from . import quiz as quiz_service

    migrate_legacy_mistakes()
    now = int(time.time())
    today_start = _start_of_today(now)
    records = [
        item
        for item in _load_state()["records"]
        if item.get("topic_id") == topic_id
        and item.get("status") == "active"
        and (
            include_active
            or int(item.get("next_review_at") or 0) <= now
            or (
                include_today
                and int(item.get("created_at") or 0) >= today_start
            )
        )
    ]
    if not records:
        raise ReviewError("这个知识点当前没有可复盘的错题。")
    if total != 5:
        raise ReviewError("复盘练习固定一次 5 题。")

    topic = records[0].get("topic") or "未分类"
    valid_doc_ids = {
        str(doc.get("doc_id") or "")
        for doc in knowledge_service.list_documents()
        if doc.get("doc_id")
    }
    doc_ids: list[str] = []
    for record in records:
        lineage = record.get("source_lineage") if isinstance(record.get("source_lineage"), dict) else {}
        docs = record.get("source_docs") if isinstance(record.get("source_docs"), list) else []
        candidates = [str(lineage.get("source_doc_id") or "")]
        candidates.extend(str(doc.get("doc_id") or "") for doc in docs if isinstance(doc, dict))
        for doc_id in candidates:
            if doc_id in valid_doc_ids and doc_id not in doc_ids:
                doc_ids.append(doc_id)

    # 早期错题可能只保留了标题血缘，先做同标题兜底，最后让关键词在库内检索。
    if not doc_ids:
        titles = []
        for record in records:
            if record.get("source_title"):
                titles.append(str(record["source_title"]))
            lineage = record.get("source_lineage") if isinstance(record.get("source_lineage"), dict) else {}
            titles.extend(str(title) for title in lineage.get("paper_doc_titles") or [] if title)
        doc_ids = [
            str(doc["doc_id"])
            for doc in knowledge_service.list_documents()
            if doc.get("doc_id") and doc.get("title") in set(titles) and doc["doc_id"] not in doc_ids
        ]

    paper = quiz_service.generate_paper(
        [topic],
        doc_ids,
        single=2,
        multiple=1,
        judge=2,
        difficulty="mixed",
        focus_weak=True,
    )
    paper["generation_context"] = {
        "kind": "review_practice",
        "topic_id": topic_id,
        "topic": topic,
        "include_today": include_today,
        "include_active": include_active,
        "review_ids": [item.get("review_id") for item in records],
        "requested_total": total,
    }
    quiz_service._write_json(
        quiz_service.PAPERS_DIR / f"{paper['paper_id']}.json",
        paper,
    )
    return paper


def _record_source_docs(record: dict) -> list[dict]:
    lineage = record.get("source_lineage")
    if not isinstance(lineage, dict):
        lineage = {}
    docs: list[dict] = []
    for doc in lineage.get("source_docs") or record.get("source_docs") or []:
        if not isinstance(doc, dict):
            continue
        doc_id = str(doc.get("doc_id") or "")
        title = str(doc.get("title") or "")
        if not doc_id and not title:
            continue
        if any(
            item.get("doc_id") == doc_id and item.get("title") == title
            for item in docs
        ):
            continue
        docs.append({"doc_id": doc_id, "title": title})
    if not docs:
        doc_id = str(lineage.get("source_doc_id") or "")
        title = str(record.get("source_title") or "")
        if doc_id or title:
            docs.append({"doc_id": doc_id, "title": title})
    return docs


def generate_redo_paper(
    topic_id: str,
    review_ids: list[str] | None = None,
) -> dict:
    """按组内待巩固原题组卷，题量与本次实际绑定的复盘记录数一致。"""
    from . import quiz as quiz_service

    key = str(topic_id or "").strip()
    if not key:
        raise ReviewError("缺少知识点标识。")

    state = _load_state()
    by_id = {
        str(item.get("review_id") or ""): item
        for item in state["records"]
        if item.get("review_id")
    }
    requested: list[str] = []
    for review_id in review_ids or []:
        value = str(review_id or "").strip()
        if value and value not in requested:
            requested.append(value)

    if requested:
        records = [by_id[value] for value in requested if value in by_id]
    else:
        records = [
            item
            for item in state["records"]
            if str(
                item.get("topic_id")
                or _normalise_topic_id(item.get("topic") or "")
            )
            == key
            and item.get("status") == "active"
        ]

    records = [
        item
        for item in records
        if item.get("status") == "active"
        and str(
            item.get("topic_id")
            or _normalise_topic_id(item.get("topic") or "")
        )
        == key
    ]
    if requested and len(records) != len(requested):
        raise ReviewError("组内错题状态已变化，请刷新页面后重试。")
    if not records:
        raise ReviewError("这个知识点当前没有可重做的待巩固错题。")

    questions: list[dict] = []
    paper_docs: list[dict] = []
    for index, record in enumerate(records, start=1):
        options = [
            {
                "key": str(option.get("key") or "").strip().upper(),
                "text": str(option.get("text") or ""),
            }
            for option in record.get("options") or []
            if isinstance(option, dict)
            and str(option.get("key") or "").strip()
        ]
        answer = [
            str(item).strip().upper()
            for item in record.get("correct_answer") or []
            if str(item).strip()
        ]
        if not options or not answer:
            raise ReviewError(
                "组内有错题缺少选项或答案，暂时无法按原题重做，请改用换题再练。"
            )

        docs = _record_source_docs(record)
        for doc in docs:
            if doc not in paper_docs:
                paper_docs.append(doc)
        first_doc = docs[0] if docs else {}
        lineage = record.get("source_lineage")
        if not isinstance(lineage, dict):
            lineage = {}
        questions.append(
            {
                "question_id": f"q{index}",
                "type": str(record.get("type") or "single"),
                "stem": str(record.get("stem") or ""),
                "options": options,
                "topic": str(record.get("topic") or "未分类"),
                "difficulty": "mixed",
                "answer": answer,
                "explanation": str(record.get("explanation") or ""),
                "source_title": str(
                    record.get("source_title")
                    or first_doc.get("title")
                    or ""
                ),
                "source_doc_id": str(first_doc.get("doc_id") or ""),
                "source_docs": docs,
                "source_chunk_ids": list(lineage.get("source_chunk_ids") or []),
            }
        )

    topic = str(records[0].get("topic") or "未分类")
    paper_id = uuid.uuid4().hex
    paper = {
        "paper_id": paper_id,
        "title": f"{topic} · 错题重做",
        "keywords": [topic],
        "doc_titles": [
            doc["title"] for doc in paper_docs if doc.get("title")
        ],
        "doc_ids": [
            doc["doc_id"] for doc in paper_docs if doc.get("doc_id")
        ],
        "source_docs": paper_docs,
        "difficulty": "mixed",
        "questions": questions,
        "generation_context": {
            "kind": "review_practice",
            "topic_id": key,
            "topic": topic,
            "review_ids": [
                str(item.get("review_id")) for item in records
            ],
            "requested_total": len(questions),
            "redo_mode": "original",
        },
        "created_at": int(time.time()),
    }
    quiz_service._write_json(
        quiz_service.PAPERS_DIR / f"{paper_id}.json",
        paper,
    )
    return paper
