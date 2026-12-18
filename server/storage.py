import hashlib
import os
import re
import secrets
import sqlite3
import time

import learning


def build_digest(token):
    """How a build's token is kept: a long random token needs no salt, so a sign-in finds its build at once."""
    return hashlib.sha256(token.encode()).hexdigest()


def device_digest(device_id):
    return hashlib.sha256(device_id.encode()).hexdigest()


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
            -- Metadata for a learning source. Older versions kept analysis in the notes column.
            CREATE TABLE IF NOT EXISTS knowledge (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES users(id),
                created REAL NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'learning', error TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS knowledge_owner ON knowledge(owner,id);
            CREATE TABLE IF NOT EXISTS knowledge_prompts (
                id INTEGER PRIMARY KEY, lesson INTEGER NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
                position INTEGER NOT NULL, prompt TEXT NOT NULL, UNIQUE(lesson,position)
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS prompt_search USING fts5(
                prompt, content='knowledge_prompts', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER IF NOT EXISTS prompt_search_insert AFTER INSERT ON knowledge_prompts BEGIN
                INSERT INTO prompt_search(rowid,prompt) VALUES (new.id,new.prompt);
            END;
            CREATE TRIGGER IF NOT EXISTS prompt_search_delete AFTER DELETE ON knowledge_prompts BEGIN
                INSERT INTO prompt_search(prompt_search,rowid,prompt) VALUES ('delete',old.id,old.prompt);
            END;
        """)
        # Columns added after the first release. sentences: how many sentences an answer has (1 to 10).
        # approve_each: every sign-in of the account waits for the administrator to allow it.
        have = {row["name"] for row in self.db.execute("PRAGMA table_info(users)")}
        # effort: the depth of thinking the model uses for this account's answers (low, low, medium, high).
        for column, kind in (("sentences", "INTEGER NOT NULL DEFAULT 3"), ("approve_each", "INTEGER NOT NULL DEFAULT 0"),
                             ("effort", "TEXT NOT NULL DEFAULT 'low'"),
                             ("device_id", "TEXT"), ("device_info", "TEXT NOT NULL DEFAULT ''"),
                             ("label", "TEXT NOT NULL DEFAULT ''"), ("first_seen", "REAL NOT NULL DEFAULT 0"),
                             ("last_seen", "REAL NOT NULL DEFAULT 0"),
                             ("operator", "INTEGER NOT NULL DEFAULT 0"),
                             # ext_verifier: the hash of the token in the extension build the account downloaded
                             # for itself ('' when it has none). It signs in only the extension, never the website.
                             ("ext_verifier", "TEXT NOT NULL DEFAULT ''"),
                             # signup_device/signup_info: the device an account signed up from (its digest), approved
                             # together with the account.
                             ("signup_device", "TEXT NOT NULL DEFAULT ''"), ("signup_info", "TEXT NOT NULL DEFAULT ''"),
                             # support_approval: Start support and new devices also wait for the administrator after the password.
                             ("support_approval", "INTEGER NOT NULL DEFAULT 0")):
            if column not in have:
                self.db.execute(f"ALTER TABLE users ADD COLUMN {column} {kind}")
        # The extension builds of each account. Every build an account downloads, and every build the administrator
        # makes for an operator, has its own token, and they all work at once. digest: the token's SHA-256 (see
        # build_digest). verifier: the salted hash of a build from before this table, whose token has no digest.
        self.db.execute("""CREATE TABLE IF NOT EXISTS builds (
            id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), digest TEXT UNIQUE,
            verifier TEXT NOT NULL DEFAULT '', created REAL NOT NULL)""")
        self.db.execute("CREATE INDEX IF NOT EXISTS builds_owner ON builds(owner)")
        # build: the extension build (builds.id) a session was started by, 0 for a password sign-in. Revoking the
        # build ends it.
        session_columns = {row["name"] for row in self.db.execute("PRAGMA table_info(sessions)")}
        if "build" not in session_columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN build INTEGER NOT NULL DEFAULT 0")
        # An account had one build (users.ext_verifier) before it could have several. It becomes the account's first
        # build, and the sessions it had (marked build=1 then) belong to it. Operators made before they had passwords
        # kept their build token as the password: it is their build too. That happens once, before the builds table:
        # later, an operator with a password and no builds (all revoked) keeps the password as a password.
        with self.db:
            if not self.db.execute("SELECT 1 FROM settings WHERE key='builds_v1'").fetchone():
                self.db.execute("UPDATE users SET ext_verifier=verifier, verifier='' "
                                "WHERE operator=1 AND ext_verifier='' AND verifier<>''")
                self.db.execute("INSERT INTO settings VALUES ('builds_v1','1')")
            for row in self.db.execute("SELECT id,ext_verifier FROM users WHERE ext_verifier<>''").fetchall():
                build = self.db.execute("INSERT INTO builds(owner,verifier,created) VALUES (?,?,?)",
                                        (row["id"], row["ext_verifier"], time.time())).lastrowid
                self.db.execute("UPDATE sessions SET build=? WHERE owner=? AND build=1", (build, row["id"]))
                self.db.execute("UPDATE users SET ext_verifier='' WHERE id=?", (row["id"],))
        # device: the approved device (devices.id) a session was started from; NULL for the administrator and for
        # sessions older than the device list.
        if "device" not in session_columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN device INTEGER")
        # client: the program that signed in ("extension", "desktop" for the Windows program, "website"); '' for
        # sessions older than this column.
        if "client" not in session_columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN client TEXT NOT NULL DEFAULT ''")
        # The computers each account may sign in from. Only a digest of the device ID is kept; never an address.
        self.db.execute("""CREATE TABLE IF NOT EXISTS devices (
            id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), digest TEXT NOT NULL,
            info TEXT NOT NULL DEFAULT '', first_seen REAL NOT NULL, last_seen REAL NOT NULL, UNIQUE(owner,digest))""")
        # device_id names the device an account was made for. Two accounts never share one.
        self.db.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_device ON users(device_id) WHERE device_id IS NOT NULL")
        with self.db:
            if not self.one("SELECT 1 FROM settings WHERE key='knowledge_prompts_v1'"):
                for row in self.db.execute("SELECT id,title,summary,notes FROM knowledge WHERE status='ready'"):
                    facts = row["notes"] or row["summary"]
                    if facts:
                        self.insert_prompt(row["id"], 0, row["title"], facts)
                self.db.execute("INSERT INTO settings VALUES ('knowledge_prompts_v1','1')")
                for trigger in ("knowledge_search_insert", "knowledge_search_update", "knowledge_search_delete"):
                    self.db.execute(f"DROP TRIGGER IF EXISTS {trigger}")
                self.db.execute("DROP TABLE IF EXISTS knowledge_search")
            if not self.one("SELECT id FROM users WHERE admin=1"):
                secret = os.getenv("ADMIN_PASSWORD")
                self.db.execute("""INSERT INTO users(username,verifier,admin,status,speech,llm)
                    VALUES ('admin',?,1,'approved',?,?)""",
                    (password_hash(secret) if secret else ADMIN_VERIFIER, speech, llm))
            # The profile was removed (Learning covers it). Each saved profile becomes a ready "Profile" lesson once,
            # with searchable passages and no model call, so no one's facts are lost.
            if not self.one("SELECT 1 FROM settings WHERE key='profile_to_lesson_v1'"):
                for row in self.db.execute("SELECT id,profile FROM users WHERE trim(profile)<>''").fetchall():
                    lesson = self.db.execute("""INSERT INTO knowledge(owner,created,kind,source,title,summary,status)
                        VALUES (?,?,'text','profile','Profile','Moved from the former profile.','ready')""",
                        (row["id"], time.time())).lastrowid
                    for position, passage in enumerate(learning.passages(row["profile"]), 1):
                        self.insert_prompt(lesson, position, "Profile", passage)
                self.db.execute("INSERT INTO settings VALUES ('profile_to_lesson_v1','1')")
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('endpoint',?)", (endpoint,))
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('audio_every','0')")
            # How the Windows app types the English text: all at once, or like a person at wpm words per minute.
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('typing','instant')")
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('wpm','60')")
            # Typing speed in keys per second, 0 to 30, for the Windows app and the extension's Typing.
            # 0 puts the text in all at once. It replaces typing and wpm, which older Windows apps still read.
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('cps','12')")
            # Casual typing for the extension's Typing: now and then lowercase starts, no apostrophes, no
            # last period, as people write in a chat. Off unless the administrator turns it on.
            self.db.execute("INSERT OR IGNORE INTO settings VALUES ('casual','0')")
            # The models are chosen once for every account. They start as the administrator's own choice.
            # The users' speech and llm columns are no longer read.
            for key in ("speech", "llm"):
                self.db.execute(f"INSERT OR IGNORE INTO settings SELECT '{key}', {key} FROM users WHERE admin=1 ORDER BY id LIMIT 1")
            self.db.execute("UPDATE turns SET done=1,error='Answer interrupted by server restart' WHERE done=0")
            self.db.execute("UPDATE knowledge SET status='failed',error='Learning interrupted by server restart' WHERE status='learning'")
            self.db.execute("DELETE FROM sessions WHERE expires <= ?", (time.time(),))
            # Accounts left from the removed device sign-in (a device_id, not an operator or the administrator) can no
            # longer sign in. Their sessions end at every start; their rows, cases and knowledge stay
            # until the administrator deletes the account in the console.
            self.db.execute("DELETE FROM sessions WHERE owner IN "
                            "(SELECT id FROM users WHERE device_id IS NOT NULL AND operator=0 AND admin=0)")

    def one(self, sql, args=()):
        return self.db.execute(sql, args).fetchone()

    def rows(self, sql, args=()):
        return [dict(row) for row in self.db.execute(sql, args)]

    def write(self, sql, args=()):
        with self.db:
            return self.db.execute(sql, args)

    def add_operator(self, display_name, password=None):
        """Create a named operator account: a users row with operator=1 whose extension signs in with a generated
        build token, and whose password (set by the administrator, optional) is asked at Start support. Returns
        {"id", "username", "token"}; the plaintext token is shown once and only its salted hash is kept. Raises ValueError if an operator already has this name (case-insensitive)."""
        if self.one("SELECT 1 FROM users WHERE operator=1 AND lower(label)=lower(?)", (display_name,)):
            raise ValueError("An operator with this name already exists")
        username = "op_" + secrets.token_hex(8)
        # speech and llm are required columns nobody reads any more; copy the administrator's, as signup's defaults do.
        # The build token signs in the operator's extension (see builds); the password, which the administrator
        # sets, is what the operator types at Start support ('' until set).
        row = self.write("INSERT INTO users(username,verifier,label,operator,status,admin,speech,llm) "
                         "SELECT ?,?,?,1,'approved',0,speech,llm FROM users WHERE admin=1 ORDER BY id LIMIT 1",
                         (username, password_hash(password) if password else "", display_name))
        return {"id": row.lastrowid, "username": username, "token": self.add_build(row.lastrowid)}

    def rotate_operator(self, uid):
        """Replace every build of an operator with one new build, and return its token once. The old tokens stop
        working at once; ending sessions already signed in is the caller's job (see App.sign_out)."""
        if not self.one("SELECT 1 FROM users WHERE id=? AND operator=1", (uid,)):
            raise KeyError(uid)
        self.revoke_builds(uid)
        return self.add_build(uid)

    def add_build(self, uid):
        """A new extension build for an account: returns its token once. Only the token's digest is kept. The
        account's other builds go on working."""
        token = secrets.token_urlsafe(32)
        self.write("INSERT INTO builds(owner,digest,created) VALUES (?,?,?)", (uid, build_digest(token), time.time()))
        return token

    def build_for(self, uid, token):
        """The id of the account's build this token belongs to, or None. Builds from before the builds table are
        not found here: they have only a salted hash (see old_builds)."""
        row = self.one("SELECT id FROM builds WHERE owner=? AND digest=?", (uid, build_digest(token)))
        return row["id"] if row else None

    def old_builds(self, uid):
        """The account's build from before the builds table, kept as a salted hash: [{id, verifier}], at most one."""
        return self.rows("SELECT id,verifier FROM builds WHERE owner=? AND digest IS NULL AND verifier<>''", (uid,))

    def revoke_builds(self, uid):
        """Every extension build of the account stops working. Ending their sessions is the caller's job."""
        self.write("DELETE FROM builds WHERE owner=?", (uid,))

    def device_row(self, owner, device_id):
        """The approved device with this ID for the account, or None."""
        return self.one("SELECT * FROM devices WHERE owner=? AND digest=?", (owner, device_digest(device_id)))

    def add_device(self, owner, device_id, info, digested=False):
        """Approve a device for an account and return its id. Already approved: its info and last_seen are refreshed."""
        key, now = device_id if digested else device_digest(device_id), time.time()
        self.write("INSERT INTO devices(owner,digest,info,first_seen,last_seen) VALUES (?,?,?,?,?) "
                   "ON CONFLICT(owner,digest) DO UPDATE SET info=excluded.info, last_seen=excluded.last_seen",
                   (owner, key, info, now, now))
        return self.one("SELECT id FROM devices WHERE owner=? AND digest=?", (owner, key))["id"]

    def devices(self, owner):
        """An account's approved devices, newest use first. The digest never leaves the store."""
        return self.rows("SELECT id,info,first_seen,last_seen FROM devices WHERE owner=? ORDER BY last_seen DESC", (owner,))

    def delete_device(self, owner, device):
        """Remove an approved device. True if it existed. Ending its sessions is the caller's job."""
        return bool(self.write("DELETE FROM devices WHERE owner=? AND id=?", (owner, device)).rowcount)

    def issue_build(self, uid):
        """A new token for an extension build an account downloads for itself, returned once. Builds it downloaded
        before go on working, so the account can use its extension in several browsers at once."""
        if not self.one("SELECT 1 FROM users WHERE id=? AND operator=0", (uid,)):
            raise KeyError(uid)
        return self.add_build(uid)

    def case(self, owner, case_id):
        return self.one("SELECT * FROM cases WHERE owner=? AND id=?", (owner, case_id))

    def latest(self, owner):
        return self.one("SELECT * FROM cases WHERE owner=? ORDER BY id DESC LIMIT 1", (owner,))

    def create_case(self, owner):
        case_id = self.write("INSERT INTO cases(owner,created) VALUES (?,?)", (owner, time.time())).lastrowid
        return self.case(owner, case_id)

    def items(self, case_id):
        return self.rows("SELECT id,question,answer,done,error,t FROM turns WHERE case_id=? ORDER BY id", (case_id,))

    def case_list(self, owner):
        return self.rows("""SELECT c.id,c.title,c.created,COUNT(t.id) AS turns FROM cases c
                            LEFT JOIN turns t ON t.case_id=c.id WHERE c.owner=?
                            GROUP BY c.id ORDER BY c.id DESC""", (owner,))

    def new_turn(self, case_id, question, consume_draft):
        with self.db:
            self.db.execute("UPDATE cases SET draft=CASE WHEN ? THEN '' ELSE draft END, title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?",
                            (consume_draft, question[:80], case_id))
            return self.db.execute("INSERT INTO turns(case_id,question,t) VALUES (?,?,?)",
                                   (case_id, question, time.time())).lastrowid

    def lessons(self, owner):
        return self.rows("""SELECT id,created,kind,source,model,title,summary,status,error FROM knowledge
                            WHERE owner=? ORDER BY id DESC""", (owner,))

    def insert_prompt(self, lesson, position, title, text):
        prompt = f"Reference from {title[:120]}\n{text.strip()}"
        self.db.execute("INSERT INTO knowledge_prompts(lesson,position,prompt) VALUES (?,?,?)",
                        (lesson, position, prompt))

    def save_passages(self, lesson, title, passages):
        with self.db:
            for position, passage in enumerate(passages, 1):
                self.insert_prompt(lesson, position, title, passage)
            self.db.execute("UPDATE knowledge SET status='ready' WHERE id=?", (lesson,))

    def save_analysis(self, lesson, title, summary, notes):
        with self.db:
            self.insert_prompt(lesson, 0, title, notes)
            self.db.execute("UPDATE knowledge SET title=?,summary=?,status='ready',error='' WHERE id=?",
                            (title, summary, lesson))

    def knowledge(self, owner, budget, question=""):
        """Return ranked notes for a question, or recent notes when there is no match."""
        terms = dict.fromkeys(re.findall(r"[^\W_]+", question.casefold()))
        keywords = [word for word in terms if word not in {
            "i", "a", "an", "is", "it", "in", "on", "of", "as", "at", "to", "do", "my", "me", "the", "and", "for", "what", "where", "when", "how", "who", "why", "which",
            "can", "you", "are", "was", "does", "with", "this", "that", "about", "tell",
            "der", "die", "das", "ist", "sind", "und", "was", "wie", "wer", "woher",
        }][:24]
        rows = []
        if keywords:
            query = " OR ".join(f'"{word}"' for word in keywords)
            rows = self.db.execute("""SELECT p.prompt FROM prompt_search
                JOIN knowledge_prompts p ON p.id=prompt_search.rowid JOIN knowledge k ON k.id=p.lesson
                WHERE prompt_search MATCH ? AND k.owner=? AND k.status='ready'
                ORDER BY rank,k.id DESC,p.position LIMIT 12""", (query, owner)).fetchall()
        if not rows:
            rows = self.db.execute("""SELECT prompt FROM knowledge_prompts WHERE lesson IN (
                SELECT id FROM knowledge WHERE owner=? AND status='ready' ORDER BY id DESC LIMIT 8)
                ORDER BY position,lesson DESC LIMIT 12""", (owner,))
        out, size = [], 0
        for row in rows:
            part = row["prompt"]
            separator = 2 if out else 0
            if size + separator + len(part) > budget:
                if out:
                    continue
                part = part[:budget]
            out.append(part)
            size += separator + len(part)
        return "\n\n".join(out)
