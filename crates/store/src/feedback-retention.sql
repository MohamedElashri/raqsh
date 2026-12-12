UPDATE feedback SET state='cancelled'
    WHERE state='acknowledged' AND response_id IS NULL
      AND binding_id IN (SELECT id FROM bindings WHERE revoked_at IS NOT NULL);

DROP INDEX feedback_terminal;
CREATE INDEX feedback_terminal ON feedback(board_id, terminal_index DESC, sequence DESC)
    WHERE state='cancelled' OR response_id IS NOT NULL;
