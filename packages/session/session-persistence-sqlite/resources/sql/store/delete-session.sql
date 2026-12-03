-- Remove one Session row while retaining its Segment chain for any forks.
DELETE FROM sessions WHERE session_id = ?;
