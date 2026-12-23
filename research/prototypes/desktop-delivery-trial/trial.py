"""Read-only field observations for the NCF Agent Interconnect desktop delivery trial."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import sqlite3
import sys
import uuid


def connect(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    db.execute("pragma query_only=on")
    db.execute("begin")
    return closing(db)


def binding(data, nickname):
    with connect(data / "agents.sqlite") as db:
        rows = db.execute("""
            select key, nickname, json_extract(binding,'$.client'), json_extract(binding,'$.chatId'),
                   json_extract(binding,'$.adapterId'), generation from agents where binding is not null
        """)
        matches = [(key, chat, adapter, gen) for key, name, client, chat, adapter, gen in rows
                   if client == "Codex" and name.casefold() == nickname.casefold()]
    if len(matches) != 1:
        raise ValueError("Нужен один привязанный к ChatGPT агент с указанным ником.")
    return matches[0]


def bound_profile(data, bound):
    settings = json.loads((data / "settings.json").read_text(encoding="utf-8"))
    routes = [a for a in settings["adapters"] if a.get("id") == bound[2]
              and a.get("threadId") == bound[1] and a.get("kind") == "codex-desktop"]
    if len(routes) != 1 or not routes[0].get("socket"):
        raise ValueError("Профиль не определён. Укажите его каталог через --profile.")
    socket = Path(routes[0]["socket"])
    if socket.parent.name not in ("ipc", "app-server-control"):
        raise ValueError("Маршрут не содержит каталог профиля. Укажите свой каталог через --profile.")
    return socket.parent.parent


def history_db(profile):
    return profile / "thread_history_1.sqlite"


def turns(profile, chat):
    with connect(history_db(profile)) as db:
        return {t: status for t, status in db.execute(
            "select turn_id,status from thread_turns where thread_id=?", (chat,))}


ACTIVE = ("inProgress", "in_progress", "running")


def chat_journal(profile, chat):
    state = profile / "state_5.sqlite"
    if not state.is_file():
        return None
    with connect(state) as db:
        row = db.execute("select rollout_path from threads where id=?", (chat,)).fetchone()
    if not row or not row[0]:
        return None
    raw_path = row[0]
    if os.name == "nt" and raw_path.startswith("\\\\?\\") and re.match(r"^[a-zA-Z]:", raw_path[4:]):
        raw_path = raw_path[4:]
    path = Path(raw_path).resolve()
    if (profile / "sessions").resolve() not in path.parents:
        return None
    if not re.search(r"-" + re.escape(chat) + r"(?:_[a-fA-F0-9-]{36})?\.jsonl$", path.name):
        return None
    return path if path.is_file() else None


def journal_events(profile, chat, needles):
    path = chat_journal(profile, chat)
    if path is None:
        return
    own = False
    needles = (b'session_meta', *needles)
    with path.open("rb") as lines:
        for raw in lines:
            if not raw.endswith(b"\n") or not any(key in raw for key in needles):
                continue
            record = json.loads(raw)
            event = record.get("payload", {})
            if record.get("type") == "session_meta":
                own = event.get("id") == chat
                continue
            if own and record.get("type") == "event_msg" and event.get("thread_id", chat) == chat:
                yield event


def journal_turn(profile, chat):
    turn, active = None, False
    for event in journal_events(profile, chat, (b'task_started', b'turn_started', b'task_complete',
                                                b'turn_complete', b'turn_aborted')):
        kind, event_turn = event.get("type"), event.get("turn_id")
        if kind in ("task_started", "turn_started") and event_turn:
            turn, active = event_turn, True
        elif kind in ("task_complete", "turn_complete", "turn_aborted"):
            if not event_turn or event_turn == turn:
                active = False
    return (turn, active) if turn else None


def current_turn(profile, chat):
    stored = turns(profile, chat)
    latest = journal_turn(profile, chat)
    if latest is not None:
        turn, active = latest
        if active and (turn not in stored or stored[turn] in ACTIVE):
            return turn
        return None
    active = [turn for turn, status in stored.items() if status in ACTIVE]
    return active[0] if len(active) == 1 else None


def dispatch(data, key, marker, body):
    with connect(data / "agents.sqlite") as db:
        rows = list(db.execute("""
            select json_extract(m.envelope,'$.text')=?,
                   json_extract(d.attempt_meta,'$.host.messageId'),
                   json_extract(d.attempt_meta,'$.payloadHash')
            from messages m left join dispatches d on d.message_id=m.id
            where m.local_key=? and m.direction='in' and instr(json_extract(m.envelope,'$.text'),?)>0
        """, (body, key, marker)))
    return rows


def queue_count(profile, chat, marker, client_id):
    path = profile / "queue_1.sqlite"
    if not path.is_file():
        return None
    with connect(path) as db:
        if not db.execute("select 1 from sqlite_master where type='table' and name='queued_items'").fetchone():
            return None
        rows = list(db.execute("select payload_json from queued_items where thread_id=?", (chat,)))
    hits = 0
    unknown = False
    for (raw,) in rows:
        if marker in raw or (client_id and client_id in raw):
            hits += 1
        elif not isinstance(json.loads(raw), dict) or '"input"' not in raw:
            unknown = True
    return None if unknown else hits


def payload_matches(value, expected_hash):
    if not isinstance(value, str) or not expected_hash:
        return False
    variants = [value, value[:-1]] if value.endswith("\n") else [value]
    return any(hashlib.sha256(v.encode("utf-8")).hexdigest() == expected_hash for v in variants)


def snapshot(data, profile, bound, marker, body, original_turn, previous_turns, turn_hash=None):
    key, chat, _, _ = bound
    deliveries = dispatch(data, key, marker, body)
    intact, client_id, expected_hash = deliveries[0] if len(deliveries) == 1 else (None, None, None)
    seen = {}

    def record(turn_id, item_id, item_client_id, content, completed, first, active, ack):
        value = content[0].get("text") if len(content) == 1 else None
        id_match = bool(client_id and item_client_id == client_id)
        if not id_match and not (value and value.startswith("**Incoming NCF Agent Interconnect**") and marker in value):
            return
        seen[turn_id, item_id] = {
            "full_native_item": bool(id_match and intact and completed and payload_matches(value, expected_hash)),
            "body_in_ncf_envelope": bool(value and value.startswith("**Incoming NCF Agent Interconnect**\n")
                                         and ("\n\n" + body + "\n\nReply-To ") in value),
            "same_turn": (digest(turn_id) == turn_hash if turn_hash else
                          turn_id == original_turn if original_turn else None),
            "observed_while_active": active,
            "new_turn_started_by_message": turn_id not in previous_turns and first,
            "final_ack": ack,
        }
    with connect(history_db(profile)) as db:
        rows = db.execute("""
            select i.turn_id,i.item_id,i.item_json,t.first_user_item_id,t.final_agent_item_id,
                   i.completed_at_ms,t.status from thread_items i left join thread_turns t
                   on t.thread_id=i.thread_id and t.turn_id=i.turn_id
            where i.thread_id=? and i.item_type='userMessage'
                  and (instr(i.item_json,?)>0 or json_extract(i.item_json,'$.clientId')=?)
        """, (chat, marker, client_id))
        for turn_id, item_id, raw, first_id, final_id, completed, status in rows:
            item = json.loads(raw)
            final = db.execute("""
                select json_extract(item_json,'$.text') from thread_items
                where thread_id=? and turn_id=? and item_id=? and item_type='agentMessage'
            """, (chat, turn_id, final_id)).fetchone()
            record(turn_id, item_id, item.get("clientId"), item.get("content", []),
                   completed is not None, first_id == item_id, status in ACTIVE,
                   bool(final and final[0] and "ACK-" + marker in final[0].splitlines()))
    first_users, replies, journal_hits = {}, {}, {}
    # The indexed history can still contain only previous turns while the journal
    # already holds the completed user item. Merge by native identity across both sources.
    active_turn = None
    for event in journal_events(profile, chat, (b'"UserMessage"', b'task_started', b'turn_started',
                                                b'task_complete', b'turn_complete', b'turn_aborted')):
        kind, tid = event.get("type"), event.get("turn_id")
        if kind in ("task_started", "turn_started"):
            active_turn = tid
        elif kind in ("task_complete", "turn_complete", "turn_aborted"):
            if not tid or tid == active_turn:
                active_turn = None
            if tid and kind != "turn_aborted":
                replies[tid] = "ACK-" + marker in (event.get("last_agent_message") or "").splitlines()
        elif kind == "item_completed" and tid:
            item = event.get("item", {})
            if item.get("type") != "UserMessage" or not item.get("id"):
                continue
            item_id = item["id"]
            first_users.setdefault(tid, item_id)
            content = item.get("content", [])
            if (client_id and item.get("client_id") == client_id) or any(marker in (part.get("text") or "") for part in content):
                journal_hits[tid, item_id] = item
    for (tid, item_id), item in journal_hits.items():
        previous = seen.get((tid, item_id), {})
        record(tid, item_id, item.get("client_id"), item.get("content", []), True,
               first_users[tid] == item_id, tid == active_turn, replies.get(tid, previous.get("final_ack", False)))
    return {
        "ncf_received": len(deliveries), "sender_body_exact": bool(intact) if intact is not None else None,
        "client_witness": bool(client_id and expected_hash), "history_items": list(seen.values()),
        "queue_entries": queue_count(profile, chat, marker, client_id),
    }


def observation(data, profile, bound, marker, body, turn, before):
    while True:
        result = snapshot(data, profile, bound, marker, body, turn, before)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        if input("Enter — прочитать снова; s — зафиксировать этот снимок: ").strip().lower() == "s":
            return result


def yes_no(label):
    answer = input(label + " [д/н/Enter — неизвестно]: ").strip().lower()
    return {"д": True, "y": True, "н": False, "n": False}.get(answer)


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def probe_body(marker):
    return marker + "\nСтрока проверки: ё / Ω.\nЗаверши ответ строкой ACK-" + marker


def agent_hot(data, profile, bound, read_code):
    if read_code is None:
        turn = current_turn(profile, bound[1])
        if turn is None:
            raise ValueError("Активный ход ещё не подтверждён. READY отправлять рано.")
        code = uuid.uuid4().hex[:12]
        anchor = {"chat": digest(bound[1]), "turn": digest(turn), "generation": bound[3]}
        with Path("ncf-hot-" + code + ".anchor").open("x", encoding="utf-8") as file:
            json.dump(anchor, file)
        print("READY " + code)
        return
    if not re.fullmatch("[0-9a-f]{12}", read_code):
        raise ValueError("Укажите код, который напечатал --hot-arm.")
    anchor = json.loads(Path("ncf-hot-" + read_code + ".anchor").read_text(encoding="utf-8"))
    if digest(bound[1]) != anchor["chat"] or bound[3] != anchor["generation"]:
        raise ValueError("Привязка получателя изменилась после READY.")
    marker = "NCF-HOT-" + read_code
    view = snapshot(data, profile, bound, marker, probe_body(marker), None, set(), anchor["turn"])
    active = current_turn(profile, bound[1])
    view["original_turn_active_now"] = bool(active and digest(active) == anchor["turn"])
    print(json.dumps(view, ensure_ascii=False))


def verdict(phase, entry):
    view = entry["observed"]
    items = view["history_items"]
    if entry["manual_action"] is True:
        return "Было ручное вмешательство."
    if entry["focus_kept"] is False:
        return "Выбранная вкладка сменилась."
    if not entry["same_binding_generation"]:
        return "Изменилась привязка."
    if len(items) > 1 or view["ncf_received"] > 1:
        return "Обнаружено несколько записей. Проверьте, сколько раз отправили сообщение."
    if view["queue_entries"] and not items:
        return "При снятии показаний сообщение оставалось в очереди."
    if not items or not items[0]["full_native_item"] or view["queue_entries"] != 0:
        return "Недостаточно данных для подтверждения полной доставки."
    if entry["focus_kept"] is None or entry["manual_action"] is None:
        return "Полная реплика найдена. Наблюдение за вкладкой или вмешательством не зафиксировано."
    item = items[0]
    if phase == "HOT":
        if item["same_turn"]:
            return "Полная реплика в исходном ходе. Фокус сохранился."
        return "Полная реплика в другом ходе. Окно для доставки в исходный ход могло закрыться до отправки."
    if phase == "BACKLOG":
        initial = entry["desktop_closed"]
        if (initial["queue_entries"] != 1 or initial["history_items"] or
                initial["ncf_received"] != 1 or initial["sender_body_exact"] is not True):
            return "Доставка наблюдалась. Исходная запись в очереди закрытого ChatGPT не подтверждена."
    if item["new_turn_started_by_message"] and item["final_ack"]:
        return "Сообщение открыло новый ход, получатель ответил. Фокус сохранился."
    return "Полная реплика в истории. Запуск хода этим сообщением и ответ ещё не подтверждены."


def run(args):
    data = args.ncf_data
    if data is None:
        base = Path(os.environ["APPDATA"]) if os.name == "nt" else Path.home() / "Library/Application Support"
        data = base / "NCF Agent Interconnect"
    nickname = (args.nickname or input("Ник уже подключённого получателя на этом узле: ")).strip()
    bound = binding(data, nickname)
    profile = args.profile
    if profile is None:
        try:
            profile = bound_profile(data, bound)
        except ValueError:
            profile = Path(input("Каталог вашего текущего профиля Codex: ").strip().strip('"')).expanduser()
    if args.hot_arm or args.hot_read is not None:
        agent_hot(data, profile, bound, args.hot_read)
        return
    if not turns(profile, bound[1]) and journal_turn(profile, bound[1]) is None:
        raise ValueError("В выбранном профиле нет истории этого привязанного чата.")
    queue_count(profile, bound[1], "NCF-SCHEMA-PREFLIGHT", None)
    run_id = uuid.uuid4().hex[:12]
    out = Path.cwd() / ("ncf-trial-" + run_id + ".json")
    report = {
        "run": run_id, "platform": platform.system(), "arch": platform.machine(),
        "chatgpt_version_build": input("Версия и build ChatGPT из окна приложения: ").strip(),
        "ncf_version": input("Версия установленного NCF Agent Interconnect: ").strip(),
        "launch": input("Как запущен ChatGPT (обычный значок / другой способ): ").strip(),
        "phases": {},
    }
    out.touch(exist_ok=False)
    def save():
        temp = out.with_suffix(".tmp")
        temp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temp.replace(out)
    save()
    print("Результат:", out)
    for phase in ("HOT", "BACKLOG", "COLD"):
        if binding(data, nickname) != bound:
            raise ValueError("Привязка тестового получателя изменилась. Предыдущие снимки сохранены.")
        marker = "NCF-" + phase + "-" + run_id
        body = probe_body(marker)
        turn = None
        if phase == "HOT":
            print("\nПока получатель размышляет, выберите другую вкладку этого профиля. "
                  "Можно использовать текущий ход. Если чат свободен, пример задания: "
                  "«Вручную найди первые 20 простых чисел после 10000 и проверь каждое. Работай без инструментов».")
            while not turn:
                choice = input("Когда получатель размышляет в фоне, нажмите Enter; s — пропустить HOT: ")
                if choice.strip().lower() == "s":
                    break
                turn = current_turn(profile, bound[1])
                if not turn:
                    print("Начало текущего ответа не подтверждено. Контрольное сообщение ещё не отправлено.")
            if not turn:
                report["phases"][phase] = {"outcome": "no active target captured"}
                save()
                continue
        elif phase == "BACKLOG":
            print("\nДождитесь окончания рабочих ходов. Оставьте выбранной вкладку наблюдателя. "
                  "Полностью выйдите из ChatGPT. NCF пока оставьте запущенным.")
            input("Когда ChatGPT закрыт, нажмите Enter: ")
        else:
            print("\nПолностью выйдите из ChatGPT и NCF. Запустите NCF, затем ChatGPT обычным значком. "
                  "Оставьте вкладку наблюдателя выбранной. Получателя не открывайте.")
            input("Когда оба приложения запущены, нажмите Enter: ")

        before = set(turns(profile, bound[1]))
        print("\nНа другом узле поручите отправителю ОДИН раз передать через NCF агенту «"
              + nickname + "» следующие три строки без кавычек и правок:\n\n" + body + "\n")
        input("После подтверждения отправки нажмите Enter: ")
        entry = {}
        report["phases"][phase] = entry
        if phase == "BACKLOG":
            print("Зафиксируйте состояние при ещё закрытом ChatGPT.")
            entry["desktop_closed"] = observation(data, profile, bound, marker, body, turn, before)
            save()
            print("Оставьте сообщение в очереди. Полностью перезапустите NCF, затем откройте ChatGPT обычным значком. "
                  "Оставьте выбранной вкладку наблюдателя.")
            input("Когда приложения запущены, нажмите Enter: ")
        print("Снимок доступен без открытия получателя. Полученное сообщение повторно не отправляйте.")
        entry["observed"] = observation(data, profile, bound, marker, body, turn, before)
        save()
        entry["same_binding_generation"] = binding(data, nickname) == bound
        entry["focus_kept"] = yes_no("Вкладка наблюдателя оставалась выбранной")
        entry["manual_action"] = yes_no("После отправки и до снимка вы открыли получателя, написали ему или нажали «Скорректировать»")
        entry["confirmation_seen"] = yes_no("Вы увидели новое сообщение подтверждения подключения")
        entry["result"] = verdict(phase, entry)
        save()
        print(phase, "—", entry["result"])
    report["version_change_after_restarts"] = input(
        "Если при перезапуске версия приложения изменилась, укажите приложение и новую версию. Иначе Enter: "
    ).strip() or None
    save()
    print("Отчёт сохранён:", out)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--nickname")
    p.add_argument("--ncf-data", type=Path, help="NCF Agent Interconnect data directory")
    p.add_argument("--profile", type=Path, help="exact bound Codex home directory")
    modes = p.add_mutually_exclusive_group()
    modes.add_argument("--hot-arm", action="store_true", help="record this active turn and print a fresh READY code")
    modes.add_argument("--hot-read", metavar="CODE", help="inspect delivery for a previously recorded READY code")
    args = p.parse_args()
    try:
        run(args)
    except (KeyError, ValueError, OSError, sqlite3.Error, EOFError, KeyboardInterrupt) as exc:
        print("Проверка остановлена.", exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
