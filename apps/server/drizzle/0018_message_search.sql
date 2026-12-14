-- Positive rowids are messages' first event numbers. Negative ones are chat ids.
-- Index the repository as one token so even common words can skip other repositories.
CREATE VIRTUAL TABLE message_search USING fts5(
  body, repo, thread_id UNINDEXED, id UNINDEXED, at UNINDEXED, speaker UNINDEXED,
  prefix='1 2 3'
);
--> statement-breakpoint
CREATE VIEW searchable_items AS
  SELECT i.first_seq, i.brief ->> 'text' AS body, hex(t.channel_id) AS repo,
         i.thread_id, i.id, i.at, i.brief ->> 'by' AS speaker
    FROM thread_items i JOIN threads t ON t.id = i.thread_id
   WHERE i.kind = 'message' AND i.parent IS NULL;
--> statement-breakpoint
INSERT INTO message_search(rowid, body, repo, thread_id, id, at, speaker)
  SELECT * FROM searchable_items;
--> statement-breakpoint
CREATE TRIGGER search_item_insert AFTER INSERT ON thread_items WHEN NEW.kind = 'message' AND NEW.parent IS NULL
BEGIN
  INSERT INTO message_search(rowid, body, repo, thread_id, id, at, speaker)
    SELECT * FROM searchable_items WHERE first_seq = NEW.first_seq;
END;
--> statement-breakpoint
CREATE TRIGGER search_item_update AFTER UPDATE ON thread_items WHEN OLD.kind = 'message' OR NEW.kind = 'message'
BEGIN
  DELETE FROM message_search WHERE rowid = OLD.first_seq;
  INSERT INTO message_search(rowid, body, repo, thread_id, id, at, speaker)
    SELECT * FROM searchable_items WHERE first_seq = NEW.first_seq;
END;
--> statement-breakpoint
CREATE TRIGGER search_item_delete AFTER DELETE ON thread_items WHEN OLD.kind = 'message' AND OLD.parent IS NULL
BEGIN
  DELETE FROM message_search WHERE rowid = OLD.first_seq;
END;
--> statement-breakpoint
INSERT INTO message_search(rowid, body, repo, thread_id, id, at, speaker)
  SELECT -c.id, c.text, hex(t.channel_id), c.thread_id, CAST(c.id AS TEXT), c.at, 'chat'
    FROM chats c JOIN threads t ON t.id = c.thread_id;
--> statement-breakpoint
CREATE TRIGGER search_chat_insert AFTER INSERT ON chats
BEGIN
  INSERT INTO message_search(rowid, body, repo, thread_id, id, at, speaker)
    SELECT -NEW.id, NEW.text, hex(channel_id), NEW.thread_id, CAST(NEW.id AS TEXT), NEW.at, 'chat'
      FROM threads WHERE id = NEW.thread_id;
END;
--> statement-breakpoint
CREATE TRIGGER search_chat_update AFTER UPDATE OF text ON chats
BEGIN
  UPDATE message_search SET body = NEW.text WHERE rowid = -NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER search_chat_delete AFTER DELETE ON chats
BEGIN
  DELETE FROM message_search WHERE rowid = -OLD.id;
END;
