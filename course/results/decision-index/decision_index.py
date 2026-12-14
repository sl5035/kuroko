#!/usr/bin/env python3
"""Makes the picks file that `pnpm eval answers --versions decision-index --picks <file>` answers on.

The decision index is read at ingest to find, never to decide. A small model reads each chunk of a prepared home once and lists
what the chunk settles: for each statement one plain sentence that names the thing and its value, and the question that sentence
answers. Those sentences are embedded beside the chunk. A question is then ranked against the chunks by meaning alone, a chunk
scoring as the best of its own vector and its sentences' vectors, and the chunks that settle something come before all others.
Nothing the model wrote is shown to the model that answers: that one reads the chunks themselves, with their dates.

It reads a workspace's questions for their ids and words alone, never their answers. Every call of the small model is kept with
its model, its raw reply and its cost, by a hash of the request, and every vector by a hash of its text: a second run asks nothing
again. The key is read from OPENAI_API_KEY and is never printed or written.

usage: python3 decision_index.py --homes <dir> --cache <dir> --out <picks.jsonl> --workspace <dir> [--workspace <dir> ...]
           [--summary <file>] [--limit-usd <n>]
"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np

NOTES_MODEL = "gpt-6-luna"
NOTES_EFFORT = "none"
NOTES_VERSION = "find-1"
# A reply cut off at the first limit is asked again with room for a long list.
FIRST_OUTPUT_TOKENS = 600
LONG_OUTPUT_TOKENS = 4000
EMBEDDING_MODEL = "text-embedding-3-small"
DIMENSIONS = 512
# The chunks the small model reads. An issue or a pull request is not read: its fields are values already.
READ_KINDS = ("thread", "window", "meeting", "document")
ITEM_KINDS = ("issue", "pull_request")
# How many chunks are named for a question: more than the answers command opens.
MOST_PICKED = 100
LANES = 24
EMBEDDING_BATCH = 1000
# Dollars for a million tokens, as the core's price list has them.
PRICES = {"gpt-6-luna": dict(input=0.1, cached=0.01, write=0.125, output=0.5), "text-embedding-3-small": dict(input=0.02)}
# An issue's key or a pull request's number as people write one: ENG-101, #214.
WRITTEN_KEY = re.compile(r"(?<![\w#/-])(?:[A-Z][A-Z0-9]*-\d+|#\d+)(?![\w-])")

INSTRUCTIONS = """You index one excerpt of a software team's chat, meeting or document so that it can be found later. You do not judge what is true or current, and you add nothing the excerpt does not say.

List every statement in the excerpt that settles or changes something a person could later ask the value of: a number, a limit, a duration, a date, an owner, a vendor, a choice between options, a rule.
- For each, write "says": one plain sentence that names the thing and gives its value, complete enough to be understood without the excerpt. Where the excerpt says "it" or "that", name what is meant, if the excerpt itself tells. Keep the value word for word.
- Then write "answers": the question that sentence answers, in general words, as someone who has not read the excerpt would ask it. Do not put the value in the question.
- A statement for a narrower case than the general rule is listed with that case named.

Do not list a question, a guess, a proposal nobody accepts, a reminder, a request for help, small talk, or talk that names a thing without settling a value of it.

Example. Excerpt:
#design-system: Can we revisit the body font? It reads badly on small screens.
Dana Whitlock (2026-03-02 10:15): Can we revisit the body font? It reads badly on small screens.
Lee Marchetti (2026-03-02 10:17): Fine, go with Inter.
Reply: {"statements": [{"says": "The body font is changed to Inter.", "answers": "Which typeface is used for body text?"}]}

Example. Excerpt:
#design-system, 2026-03-04 09:30
Dana Whitlock (2026-03-04 09:31): Does anyone have the specimen sheet for the body font handy?
Reply: {"statements": []}

Reply with JSON only, in this form: {"statements": [{"says": "...", "answers": "..."}]}. An excerpt that settles nothing gets {"statements": []}."""

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["statements"],
    "properties": {
        "statements": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["says", "answers"],
                "properties": {"says": {"type": "string"}, "answers": {"type": "string"}},
            },
        }
    },
}

_lock = threading.Lock()


def api_key():
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        sys.exit("no key to ask with: set OPENAI_API_KEY")
    return key


def post(path, body, timeout):
    """One call of the provider, asked again after a failure that another try can mend."""
    data = json.dumps(body).encode()
    for attempt in range(7):
        try:
            request = urllib.request.Request(
                f"https://api.openai.com/v1/{path}", data=data, headers={"Authorization": f"Bearer {api_key()}", "Content-Type": "application/json"}
            )
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as err:
            # A request the provider turns down for what it holds would fail the same way again.
            if err.code in (400, 401, 403, 404):
                raise RuntimeError(f"the provider refused the request with {err.code}") from err
            if attempt == 6:
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            if attempt == 6:
                raise
        time.sleep(min(60, 2**attempt))


def read_chunks(db_file):
    """The chunks of a prepared home as its core cut them, read with nothing written beside the file."""
    con = sqlite3.connect(f"file:{db_file}?mode=ro&immutable=1", uri=True)
    rows = con.execute("select id, source, unit_kind, title, text, spans_json from chunk order by rowid").fetchall()
    con.close()
    chunks = []
    for chunk_id, source, unit_kind, title, text, spans in rows:
        object_ids = list(dict.fromkeys(span["objectId"] for span in json.loads(spans)))
        chunks.append(dict(id=chunk_id, source=source, unit_kind=unit_kind, title=title, text=text, objectIds=object_ids))
    return chunks


class Cassette:
    """The small model's raw replies by the hash of their requests, one a line, in a file that is only ever added to."""

    def __init__(self, file):
        self.file = file
        self.kept = {}
        if os.path.exists(file):
            with open(file) as f:
                for line in f:
                    if line.strip():
                        row = json.loads(line)
                        self.kept[row["key"]] = row
        self.asked = 0
        self.spent = 0.0

    def ask(self, user, max_output_tokens):
        body = {
            "model": NOTES_MODEL,
            "input": [{"role": "developer", "content": INSTRUCTIONS}, {"role": "user", "content": user}],
            "reasoning": {"effort": NOTES_EFFORT},
            "max_output_tokens": max_output_tokens,
            "text": {"format": {"type": "json_schema", "name": "indexed_excerpt", "schema": SCHEMA, "strict": True}},
            "store": False,
        }
        key = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
        row = self.kept.get(key)
        if row is None:
            began = time.time()
            reply = post("responses", body, 180)
            usage = reply.get("usage") or {}
            text = "".join(
                content.get("text", "")
                for item in reply.get("output") or []
                if item.get("type") == "message"
                for content in item.get("content") or []
                if content.get("type") == "output_text"
            )
            row = dict(key=key, model=NOTES_MODEL, effort=NOTES_EFFORT, ms=round((time.time() - began) * 1000), usage=usage, text=text, status=reply.get("status"))
            row["usd"] = cost_of(usage)
            with _lock:
                self.kept[key] = row
                self.asked += 1
                self.spent += row["usd"]
                with open(self.file, "a") as f:
                    f.write(json.dumps(row) + "\n")
        try:
            return json.loads(row["text"])
        except (json.JSONDecodeError, TypeError):
            return None

    def cost(self):
        return sum(row["usd"] for row in self.kept.values())


def cost_of(usage):
    price = PRICES[NOTES_MODEL]
    details = usage.get("input_tokens_details") or {}
    cached = details.get("cached_tokens", 0) or 0
    written = details.get("cache_write_tokens", 0) or 0
    fresh = usage.get("input_tokens", 0) - cached - written
    return (fresh * price["input"] + cached * price["cached"] + written * price["write"] + usage.get("output_tokens", 0) * price["output"]) / 1e6


class Vectors:
    """Unit-length vectors by the hash of their text, in one file of keys and one of numbers."""

    def __init__(self, base):
        self.keys_file, self.vectors_file = f"{base}.keys.json", f"{base}.vectors.npy"
        self.keys, self.vectors = {}, np.zeros((0, DIMENSIONS), dtype=np.float32)
        if os.path.exists(self.keys_file):
            with open(self.keys_file) as f:
                self.keys = json.load(f)
            self.vectors = np.load(self.vectors_file)
        self.tokens = 0

    def get(self, texts):
        key = lambda text: hashlib.sha256(f"{EMBEDDING_MODEL}\n{DIMENSIONS}\n{text}".encode()).hexdigest()
        missing = [text for text in dict.fromkeys(texts) if key(text) not in self.keys]
        if missing:
            new = []
            for start in range(0, len(missing), EMBEDDING_BATCH):
                batch = [text if text.strip() else " " for text in missing[start : start + EMBEDDING_BATCH]]
                reply = post("embeddings", {"model": EMBEDDING_MODEL, "input": batch, "dimensions": DIMENSIONS}, 120)
                new.extend(row["embedding"] for row in sorted(reply["data"], key=lambda row: row["index"]))
                self.tokens += reply["usage"]["total_tokens"]
            base = len(self.vectors)
            self.vectors = np.vstack([self.vectors, np.array(new, dtype=np.float32)])
            for place, text in enumerate(missing):
                self.keys[key(text)] = base + place
            np.save(self.vectors_file, self.vectors)
            with open(self.keys_file, "w") as f:
                json.dump(self.keys, f)
        found = self.vectors[[self.keys[key(text)] for text in texts]] if texts else np.zeros((0, DIMENSIONS), dtype=np.float32)
        norms = np.linalg.norm(found, axis=1, keepdims=True)
        return found / np.where(norms == 0, 1, norms)


def notes_of(chunks, cassette):
    """What the small model says each chunk settles, by the chunk's place: a list of statements, empty where it settles nothing."""

    def read(place):
        chunk = chunks[place]
        excerpt = f"{chunk['title']}\n{chunk['text']}"
        reply = cassette.ask(excerpt, FIRST_OUTPUT_TOKENS)
        if reply is None:
            reply = cassette.ask(excerpt, LONG_OUTPUT_TOKENS)
        statements = [s for s in (reply or {}).get("statements", []) if s.get("says", "").strip()]
        return place, statements, reply is None

    todo = [place for place, chunk in enumerate(chunks) if chunk["unit_kind"] in READ_KINDS and chunk["text"].strip()]
    with ThreadPoolExecutor(max_workers=LANES) as pool:
        results = list(pool.map(read, todo))
    return {place: statements for place, statements, _ in results}, sum(1 for _, _, unread in results if unread)


def tracker_key(object_id):
    found = re.match(r"^issue:(.+)$", object_id) or re.match(r"^pull_request:.*(#\d+)$", object_id)
    return found.group(1) if found else None


class Index:
    """A home's chunks with the vectors a question is ranked by, and which of them settle something."""

    def __init__(self, chunks, notes, cache_base):
        self.chunks = chunks
        own, of_lines = Vectors(f"{cache_base}-chunks"), Vectors(f"{cache_base}-librarian")
        self.chunk_vectors = own.get([f"{c['title']}\n{c['text']}" for c in chunks])
        # One line for each sentence of the notes, and the place of the chunk it belongs to.
        lines, owner = [], []
        for place, statements in notes.items():
            for statement in statements:
                for text in (statement["says"], statement["answers"]):
                    if text.strip():
                        lines.append(text)
                        owner.append(place)
        self.owner = np.array(owner, dtype=np.int64)
        self.line_vectors = of_lines.get(lines)
        self.embedded_tokens = own.tokens + of_lines.tokens
        noted = np.array([bool(notes.get(place)) for place in range(len(chunks))])
        self.settled = noted | np.array([c["unit_kind"] in ITEM_KINDS for c in chunks])
        self.lines = len(lines)

    def ranked(self, question, question_vector):
        """Every chunk's place, best first: those of an item the question names by key, then those that settle something, then the rest."""
        # The Mac's own matrix library warns of a division here that never happens.
        with np.errstate(all="ignore"):
            scores = self.chunk_vectors @ question_vector
            if self.lines:
                best = np.full(len(self.chunks), -2.0, dtype=np.float32)
                np.maximum.at(best, self.owner, self.line_vectors @ question_vector)
                scores = np.maximum(scores, best)
        by_meaning = [int(place) for place in np.argsort(-scores, kind="stable")]
        order = [place for place in by_meaning if self.settled[place]] + [place for place in by_meaning if not self.settled[place]]
        keys = {key.lower() for key in WRITTEN_KEY.findall(question)}
        if not keys:
            return order
        named = [place for place in order if any((tracker_key(o) or "").lower() in keys for o in self.chunks[place]["objectIds"])]
        taken = set(named)
        return named + [place for place in order if place not in taken]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace", action="append", required=True, help="a workspace folder, for its name and its questions")
    parser.add_argument("--homes", required=True, help="the folder of the homes prepare made")
    parser.add_argument("--cache", required=True, help="where the small model's replies and the vectors are kept")
    parser.add_argument("--out", required=True, help="the picks file to write")
    parser.add_argument("--summary", help="a file for what each workspace's index came to")
    parser.add_argument("--limit-usd", type=float, default=5.0, help="no further workspace is read once the run's calls cost more")
    args = parser.parse_args()
    os.makedirs(args.cache, exist_ok=True)
    picks, summary, spent = [], [], 0.0
    for folder in args.workspace:
        if spent > args.limit_usd:
            sys.exit(f"stopped: this run's calls cost ${spent:.2f}, more than the limit; the picks file was not written")
        with open(os.path.join(folder, "workspace.json")) as f:
            name = json.load(f)["name"]
        with open(os.path.join(folder, "questions.json")) as f:
            questions = [(q["id"], q["question"]) for q in json.load(f)]
        chunks = read_chunks(os.path.join(args.homes, name, "on", "db", "kuroko.db"))
        base = os.path.join(args.cache, name)
        cassette = Cassette(f"{base}-librarian-{NOTES_VERSION}.cassette.jsonl")
        began = time.time()
        notes, unread = notes_of(chunks, cassette)
        seconds = time.time() - began
        index = Index(chunks, notes, base)
        asked = Vectors(f"{base}-questions")
        question_vectors = asked.get([words for _, words in questions])
        embedded_usd = (index.embedded_tokens + asked.tokens) * PRICES[EMBEDDING_MODEL]["input"] / 1e6
        times = []
        for (question_id, words), vector in zip(questions, question_vectors):
            began_ranking = time.perf_counter()
            order = index.ranked(words, vector)
            times.append((time.perf_counter() - began_ranking) * 1000)
            picks.append(dict(workspace=name, questionId=question_id, chunkIds=[chunks[place]["id"] for place in order[:MOST_PICKED]]))
        spent += cassette.spent + embedded_usd
        summary.append(
            dict(
                workspace=name,
                chunks=len(chunks),
                read=len(notes),
                unreadable=unread,
                withNotes=sum(1 for statements in notes.values() if statements),
                items=sum(1 for c in chunks if c["unit_kind"] in ITEM_KINDS),
                settled=int(index.settled.sum()),
                statements=sum(len(statements) for statements in notes.values()),
                sentences=index.lines,
                notesUsd=round(cassette.cost(), 6),
                askedNow=cassette.asked,
                embeddedTokensNow=index.embedded_tokens + asked.tokens,
                embeddingUsdNow=round(embedded_usd, 6),
                readingSeconds=round(seconds, 1),
                rankingMsMedian=round(float(np.median(times)), 3),
                questions=len(questions),
            )
        )
        now = f"{cassette.asked} asked now for ${cassette.spent:.4f}, vectors for ${embedded_usd:.4f}"
        print(f"{name}: {len(chunks)} chunks, {summary[-1]['settled']} settle something, {now}", file=sys.stderr)
    with open(args.out, "w") as f:
        for line in picks:
            f.write(json.dumps(line) + "\n")
    if args.summary:
        made = dict(
            notesModel=NOTES_MODEL,
            notesEffort=NOTES_EFFORT,
            notesVersion=NOTES_VERSION,
            instructionsHash=hashlib.sha256(INSTRUCTIONS.encode()).hexdigest(),
            embeddingModel=EMBEDDING_MODEL,
            dimensions=DIMENSIONS,
            mostPicked=MOST_PICKED,
            workspaces=summary,
        )
        with open(args.summary, "w") as f:
            json.dump(made, f, indent=2)
            f.write("\n")
    print(f"wrote {len(picks)} questions' picks to {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
