"""Offline controls for read-only attribution. Run with python -B -m unittest."""
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

import trial


class DeliveryTrial(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.marker = "NCF-HOT-sample"
        self.body = self.marker + "\nСтрока проверки: ё / Ω.\nЗаверши ответ строкой ACK-" + self.marker
        self.envelope = "**Incoming NCF Agent Interconnect**\nFrom: sender\n\n" + self.body + "\n\nReply-To sender: r1"
        self.chat = "target"
        self.bound = ("key", self.chat, "adapter", 1)
        self.write("agents.sqlite", "create table agents(key,nickname,binding,generation)")
        self.write("agents.sqlite", "insert into agents values(?,?,?,?)", (
            "key", "Тест", json.dumps({"client": "Codex", "chatId": self.chat, "adapterId": "adapter"}), 1))
        (self.root / "settings.json").write_text(json.dumps({"adapters": [{
            "kind": "codex-desktop", "id": "adapter", "threadId": self.chat,
            "socket": str(self.root / "ipc" / "ipc.sock"),
        }]}), encoding="utf-8")
        self.write("agents.sqlite", "create table messages(id,local_key,direction,envelope)")
        self.write("agents.sqlite", "create table dispatches(message_id,attempt_meta)")
        self.write("agents.sqlite", "insert into messages values('m','key','in',?)",
                   (json.dumps({"text": self.body}),))
        self.write("agents.sqlite", "insert into dispatches values('m',?)", (json.dumps({
            "host": {"messageId": "client"}, "payloadHash": hashlib.sha256(self.envelope.encode()).hexdigest(),
        }),))
        self.write("queue_1.sqlite", "create table queued_items(thread_id,payload_json)")
        self.write("thread_history_1.sqlite",
                   "create table thread_turns(thread_id,turn_id,status,first_user_item_id,final_agent_item_id)")
        self.write("thread_history_1.sqlite",
                   "create table thread_items(thread_id,turn_id,item_id,item_json,item_type,completed_at_ms)")
        self.write("thread_history_1.sqlite", "insert into thread_turns values('target','hot','in_progress','seed',null)")

    def write(self, db, sql, values=()):
        conn = sqlite3.connect(self.root / db)
        try:
            conn.execute(sql, values)
            conn.commit()
        finally:
            conn.close()

    def received(self, turn, text=None, client="client", chat="target", item="native"):
        obj = {"type": "userMessage", "clientId": client,
               "content": [{"type": "text", "text": text if text is not None else self.envelope}]}
        self.write("thread_history_1.sqlite", "insert into thread_items values(?,?,?,?,'userMessage',1)",
                   (chat, turn, item, json.dumps(obj)))

    def snapshot(self):
        return trial.snapshot(self.root, self.root, self.bound, self.marker, self.body, "hot", {"hot"})

    def entry(self):
        return dict(observed=self.snapshot(), manual_action=False, focus_kept=True, same_binding_generation=True)

    def test_full_same_turn_and_controls(self):
        self.assertEqual(trial.binding(self.root, "тест"), self.bound)
        self.assertEqual(trial.bound_profile(self.root, self.bound), self.root)
        self.assertEqual(trial.current_turn(self.root, "target"), "hot")
        self.received("hot", self.envelope + "\n")
        self.received("hot", chat="other")
        entry = self.entry()
        self.assertEqual(len(entry["observed"]["history_items"]), 1)
        self.assertEqual(trial.verdict("HOT", entry), "Полная реплика в исходном ходе. Фокус сохранился.")
        for name, flag, keyword in (("manual_action", True, "вмешательство"),
                                    ("focus_kept", False, "сменилась"),
                                    ("focus_kept", None, "не зафиксировано"),
                                    ("same_binding_generation", False, "привязка")):
            self.assertIn(keyword, trial.verdict("HOT", dict(entry, **{name: flag})))
        self.received("hot", item="second-native-item")
        self.assertIn("несколько", trial.verdict("HOT", self.entry()))

    def test_active_journal_ahead_of_history(self):
        self.write("thread_history_1.sqlite", "update thread_turns set status='completed'")
        self.write("state_5.sqlite", "create table threads(id,rollout_path)")
        folder = self.root / "sessions"
        folder.mkdir()
        path = folder / "rollout-fixture-target.jsonl"
        self.write("state_5.sqlite", "insert into threads values('target',?)", (str(path),))
        def append(kind, payload):
            with path.open("a", encoding="utf-8") as f:
                f.write(json.dumps({"type": kind, "payload": payload}) + "\n")
        append("session_meta", {"id": "parent"})
        append("event_msg", {"type": "task_started", "turn_id": "foreign"})
        self.assertIsNone(trial.current_turn(self.root, "target"))
        append("session_meta", {"id": "target"})
        append("event_msg", {"type": "task_started", "turn_id": "new"})
        self.assertEqual(trial.current_turn(self.root, "target"), "new")
        append("event_msg", {"type": "item_completed", "turn_id": "new", "thread_id": "target",
                             "item": {"type": "UserMessage", "id": "native", "client_id": "client",
                                      "content": [{"type": "text", "text": self.envelope}]}})
        snap = lambda: trial.snapshot(self.root, self.root, self.bound, self.marker, self.body,
                                      None, set(), trial.digest("new"))["history_items"]
        self.assertTrue(snap()[0]["full_native_item"] and snap()[0]["same_turn"])
        self.received("new")
        self.assertEqual(len(snap()), 1)
        append("event_msg", {"type": "task_complete", "turn_id": "new",
                             "last_agent_message": "ACK-" + self.marker})
        self.assertIsNone(trial.current_turn(self.root, "target"))
        self.assertTrue(snap()[0]["final_ack"])
        self.assertFalse(snap()[0]["observed_while_active"])
        append("event_msg", {"type": "task_started", "turn_id": "aborted"})
        append("event_msg", {"type": "turn_aborted"})
        self.assertIsNone(trial.current_turn(self.root, "target"))

    def test_cold_delivery_and_backlog_checkpoint(self):
        self.write("queue_1.sqlite", "insert into queued_items values('target',?)",
                   (json.dumps({"clientUserMessageId": "client", "input": [{"text": self.envelope}]}),))
        closed = self.snapshot()
        self.assertEqual(closed["queue_entries"], 1)
        self.assertIn("оставалось", trial.verdict("HOT", self.entry()))
        self.write("queue_1.sqlite", "delete from queued_items")
        self.write("thread_history_1.sqlite", "insert into thread_turns values('target','new','completed','native','final')")
        self.received("new")
        self.write("thread_history_1.sqlite", "insert into thread_items values('target','new','final',?,'agentMessage',2)",
                   (json.dumps({"type": "agentMessage", "text": "ACK-" + self.marker}),))
        entry = self.entry()
        self.assertIn("другом ходе", trial.verdict("HOT", entry))
        self.assertIn("получатель ответил", trial.verdict("COLD", entry))
        self.assertIn("получатель ответил", trial.verdict("BACKLOG", dict(entry, desktop_closed=closed)))
        self.assertIn("не подтверждена", trial.verdict("BACKLOG", dict(entry, desktop_closed=entry["observed"])))

    def test_missing_truncated_and_unrelated(self):
        self.assertIn("Недостаточно", trial.verdict("HOT", self.entry()))
        self.received("hot", self.envelope[:-1])
        self.assertFalse(self.snapshot()["history_items"][0]["full_native_item"])
        self.write("thread_history_1.sqlite", "delete from thread_items")
        self.received("hot", client="other")
        item = self.snapshot()["history_items"][0]
        self.assertTrue(item["body_in_ncf_envelope"])
        self.assertFalse(item["full_native_item"])
        (self.root / "queue_1.sqlite").unlink()
        self.assertIsNone(self.snapshot()["queue_entries"])

    def test_sql_connections_are_read_only(self):
        with trial.connect(self.root / "agents.sqlite") as db, self.assertRaises(sqlite3.OperationalError):
            db.execute("delete from messages")


if __name__ == "__main__":
    unittest.main()
