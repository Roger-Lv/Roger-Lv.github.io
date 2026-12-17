# /// script
# requires-python = ">=3.11"
# dependencies = ["langgraph==1.2.9", "langgraph-checkpoint-sqlite==3.1.0"]
# ///
"""Two sequential workers, one interrupted graph, no LLM or network calls."""
import json
import sqlite3
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypedDict

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class State(TypedDict, total=False):
    run: str
    text: str
    draft: int
    approved: bool


def save_draft(directory, key, text, deduplicate):
    # This database has its own commit boundary, separate from the graph.
    db = sqlite3.connect(directory / "drafts.db")
    try:
        with db:
            db.execute("CREATE TABLE IF NOT EXISTS drafts "
                       "(id INTEGER PRIMARY KEY, op TEXT UNIQUE, body TEXT NOT NULL)")
            if not deduplicate:
                # NULL keys allow independent inserts in SQLite.
                return db.execute("INSERT INTO drafts(body) VALUES (?)", (text,)).lastrowid
            db.execute("INSERT INTO drafts(op, body) VALUES (?, ?) "
                       "ON CONFLICT(op) DO NOTHING", (key, text))
            draft_id, saved = db.execute(
                "SELECT id, body FROM drafts WHERE op = ?", (key,)
            ).fetchone()
            if saved != text:
                raise ValueError("A different draft needs a new operation key")
            return draft_id
    finally:
        db.close()


def worker(directory, mode, phase):
    def diagnose(state: State):
        # Synthetic inputs, using only the single-node capacity check.
        free = [4, 4]
        assert sum(free) == 8 and max(free) < 8
        return {"text": "train-42: need 8 GPUs on one node, largest free block = 4"}

    def review(state: State):
        key = state["run"] + "/draft/v1"
        draft_id = save_draft(directory, key, state["text"], mode == "keyed")
        decision = interrupt({"draft": draft_id, "text": state["text"]})
        # A mismatch is evidence of replay. Never submit a different draft.
        return {"draft": draft_id, "approved": decision["approve"]
                and decision["draft"] == draft_id}

    graph = StateGraph(State)
    graph.add_node("diagnose", diagnose)
    graph.add_node("review", review)
    graph.add_edge(START, "diagnose")
    graph.add_edge("diagnose", "review")
    graph.add_edge("review", END)
    config = {"configurable": {"thread_id": "conversation-7"}}
    with SqliteSaver.from_conn_string(str(directory / "checkpoints.db")) as saver:
        app = graph.compile(checkpointer=saver)
        if phase == "start":
            result = app.invoke({"run": "run-51"}, config)
            return result["__interrupt__"][0].value
        return app.invoke(Command(resume={"approve": True, "draft": int(phase)}), config)


def run(mode):
    with TemporaryDirectory() as directory:
        def invoke(phase):
            cmd = [sys.executable, str(Path(__file__).resolve()), directory, mode, str(phase)]
            return json.loads(subprocess.check_output(cmd, text=True))

        first = invoke("start")["draft"]
        result = invoke(first)
        db = sqlite3.connect(Path(directory) / "drafts.db")
        try:
            count = db.execute("SELECT COUNT(*) FROM drafts").fetchone()[0]
        finally:
            db.close()
        current = result["draft"]
        approved = result["approved"]
        expected = (1, 1, 1, True) if mode == "keyed" else (1, 2, 2, False)
        assert (first, current, count, approved) == expected
        print(f"{mode}: shown={first} resumed={current} rows={count} approved={approved}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        for strategy in ("plain", "keyed"):
            run(strategy)
    else:
        print(json.dumps(worker(Path(sys.argv[1]), sys.argv[2], sys.argv[3])))
