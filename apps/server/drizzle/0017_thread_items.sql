-- Keep the latest version in the position where the item first appeared.
-- Full tool input/output stays in events, addressable by seq.
CREATE TABLE thread_items (
  first_seq INTEGER PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  parent TEXT,
  kind TEXT,
  brief TEXT NOT NULL,
  ongoing INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX thread_items_id ON thread_items(thread_id, id);
--> statement-breakpoint
CREATE VIEW event_briefs AS
SELECT seq AS first_seq, thread_id, item ->> 'id' AS id, seq,
       coalesce(item ->> 'at', 0) AS at, item ->> 'parent' AS parent, item ->> 'kind' AS kind,
       CASE WHEN item ->> 'kind' = 'tool' AND item ->> 'done'
            THEN json_remove(item, '$.input', '$.output') ELSE item END AS brief,
       CASE WHEN item ->> 'kind' = 'todos' OR (item ->> 'kind' = 'tool' AND NOT (item ->> 'done'))
            THEN 1 ELSE 0 END AS ongoing
FROM events;
--> statement-breakpoint
INSERT INTO thread_items SELECT * FROM event_briefs ORDER BY seq
ON CONFLICT(thread_id, id) DO UPDATE SET
  seq = excluded.seq, at = excluded.at, parent = excluded.parent, kind = excluded.kind,
  brief = excluded.brief, ongoing = excluded.ongoing;
--> statement-breakpoint
CREATE INDEX thread_items_page ON thread_items(thread_id, parent, at);
--> statement-breakpoint
CREATE INDEX thread_items_messages ON thread_items(thread_id, first_seq) WHERE kind = 'message';
--> statement-breakpoint
CREATE INDEX thread_items_ongoing ON thread_items(thread_id) WHERE ongoing = 1;
--> statement-breakpoint
CREATE TRIGGER thread_item_added AFTER INSERT ON events BEGIN
  INSERT INTO thread_items SELECT * FROM event_briefs WHERE seq = NEW.seq
  ON CONFLICT(thread_id, id) DO UPDATE SET
    seq = excluded.seq, at = excluded.at, parent = excluded.parent, kind = excluded.kind,
    brief = excluded.brief, ongoing = excluded.ongoing;
END;
--> statement-breakpoint
-- The first login assigns pre-account messages to their author.
CREATE TRIGGER thread_item_author AFTER UPDATE OF item ON events BEGIN
  UPDATE thread_items SET brief = (SELECT brief FROM event_briefs WHERE seq = NEW.seq)
  WHERE thread_id = NEW.thread_id AND id = NEW.item ->> 'id' AND seq = NEW.seq;
END;
