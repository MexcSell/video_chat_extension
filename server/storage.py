import hashlib
import os
import secrets
import sqlite3
import time


def password_hash(password, salt=None):
    salt = salt or secrets.token_hex(16)
    key = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)
    return salt + "." + key.hex()


# Salted verifier for the initial administrator. An installation may override it.
ADMIN_VERIFIER = "d729505c11da8ed7d9b9395aa77a1b24.9649339719c6560d3c251e8a78e3cd549ae292b84ed43726dc1b5c27d4343d658a8be9676bf9cb5f82a39102f8d48276ddb8658ccf2c415797e1be289ce344f6"


class Store:
    def __init__(self, directory, speech, endpoint, llm):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = directory / "assistant.sqlite3"
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                verifier TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending', profile TEXT NOT NULL DEFAULT '',
                mode TEXT NOT NULL DEFAULT 'current', speech TEXT NOT NULL, llm TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions (
                digest TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), expires REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES users(id),
                created REAL NOT NULL, title TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS cases_owner ON cases(owner,id);
            CREATE TABLE IF NOT EXISTS turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT, case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
                question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', done INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '', t REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS turns_case ON turns(case_id,id);
            -- What an account has learned. Only the analysis model's notes are kept, never the uploaded files.
            CREATE TABLE IF NOT EXISTS knowledge (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES users(id),
                created REAL NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'learning', error TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS knowledge_owner ON knowledge(owner,id);
        """)
        # Columns added after the first release. sentences: how many sentences an answer has (1 to 10).
        # approve_each: every sign-in of the account waits for the administrator to allow it.
        have = {row["name"] for row in self.db.execute("PRAGMA table_info(users)")}
        for column, kind in (("sentences", "INTEGER NOT NULL DEFAULT 3"), ("approve_each", "INTEGER NOT NULL DEFAULT 0")):
            if column not in have:
                self.db.execute(f"ALTER TABLE users ADD COLUMN {column} {kind}")
        with self.db:
            if not self.one("SELECT id FROM users WHERE admin=1"):
                old = directory / "profile.txt"
                secret = os.getenv("ADMIN_PASSWORD")
                self.db.execute("""INSERT INTO users(username,verifier,admin,status,profile,speech,llm)
                    VALUES ('admin',?,1,'approved',?,?,?)""",
                    (password_hash(secret) if secret else ADMIN_VERIFIER,
                     old.read_text("utf-8") if old.exists() else "", speech, llm))
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('endpoint',?)", (endpoint,))
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('audio_every','0')")
            # How the Windows app types the English text: all at once, or like a person at wpm words per minute.
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('typing','instant')")
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('wpm','60')")
            # Typing speed in keys per second, 0 to 30, for the Windows app and the extension's Typing.
            # 0 puts the text in all at once. It replaces typing and wpm, which older Windows apps still read.
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('cps','12')")
            # The models are chosen once for every account. They start as the administrator's own choice.
            # The users' speech and llm columns are no longer read.
            for key in ("speech", "llm"):
                self.db.execute(f"INSERT OR IGNORE INTO settings SELECT '{key}', {key} FROM users WHERE admin=1 ORDER BY id LIMIT 1")
            self.db.execute("UPDATE turns SET done=1,error='Answer interrupted by server restart' WHERE done=0")
            self.db.execute("UPDATE knowledge SET status='failed',error='Learning interrupted by server restart' WHERE status='learning'")
            self.db.execute("DELETE FROM sessions WHERE expires <= ?", (time.time(),))

    def one(self, sql, args=()):
        return self.db.execute(sql, args).fetchone()

    def rows(self, sql, args=()):
        return [dict(row) for row in self.db.execute(sql, args)]

    def write(self, sql, args=()):
        with self.db:
            return self.db.execute(sql, args)

    def case(self, owner, case_id):
        return self.one("SELECT * FROM cases WHERE owner=? AND id=?", (owner, case_id))

    def latest(self, owner):
        return self.one("SELECT * FROM cases WHERE owner=? ORDER BY id DESC LIMIT 1", (owner,))

    def create_case(self, owner):
        case_id = self.write("INSERT INTO cases(owner,created) VALUES (?,?)", (owner, time.time())).lastrowid
        return self.case(owner, case_id)

    def items(self, case_id):
        return self.rows("SELECT id,question,answer,done,error,t FROM turns WHERE case_id=? ORDER BY id", (case_id,))

    def new_turn(self, case_id, question, consume_draft):
        with self.db:
            self.db.execute("UPDATE cases SET draft=CASE WHEN ? THEN '' ELSE draft END, title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?",
                            (consume_draft, question[:80], case_id))
            return self.db.execute("INSERT INTO turns(case_id,question,t) VALUES (?,?,?)",
                                   (case_id, question, time.time())).lastrowid

    def lessons(self, owner):
        return self.rows("""SELECT id,created,kind,source,model,title,summary,status,error FROM knowledge
                            WHERE owner=? ORDER BY id DESC""", (owner,))

    def knowledge(self, owner, budget):
        """The newest learned notes that fit in `budget` characters, as one text, and the IDs of the items used."""
        out, used, size = [], set(), 0
        for row in self.db.execute("SELECT id,title,notes FROM knowledge WHERE owner=? AND status='ready' ORDER BY id DESC", (owner,)):
            part = f"## {row['title']}\n{row['notes']}"
            if size + len(part) > budget:
                if out:
                    break
                part = part[:budget]
            out.append(part)
            used.add(row["id"])
            size += len(part) + 2
        return "\n\n".join(out), used
