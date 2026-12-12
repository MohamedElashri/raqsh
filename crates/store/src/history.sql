ALTER TABLE receipts ADD COLUMN commit_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE receipts ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0;
UPDATE receipts SET payload_bytes = length(CAST(request AS BLOB)) + length(CAST(response AS BLOB));

ALTER TABLE bindings ADD COLUMN history_after INTEGER NOT NULL DEFAULT -1;

CREATE TABLE history_clock (id INTEGER PRIMARY KEY CHECK(id = 1), value INTEGER NOT NULL) STRICT;
INSERT INTO history_clock SELECT 1, COALESCE(MAX(sequence), 0) FROM feedback;

ALTER TABLE feedback ADD COLUMN terminal_index INTEGER NOT NULL DEFAULT 0;
UPDATE feedback SET terminal_index = sequence WHERE state IN ('acknowledged', 'cancelled');
CREATE INDEX feedback_terminal ON feedback(board_id, terminal_index DESC, sequence DESC)
    WHERE state IN ('acknowledged', 'cancelled');
