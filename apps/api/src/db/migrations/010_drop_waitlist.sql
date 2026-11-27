-- The waitlist was scoped out to keep the build focused on the brief. Remove its tables and put
-- messages back to "always about an appointment".
DELETE FROM messages WHERE waitlist_offer_id IS NOT NULL;
ALTER TABLE messages DROP CONSTRAINT messages_one_subject;
ALTER TABLE messages DROP COLUMN waitlist_offer_id;
ALTER TABLE messages ALTER COLUMN appointment_id SET NOT NULL;
ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
  CHECK (kind IN ('booking_confirmation', 'reminder', 'cancellation'));
DROP TABLE waitlist_offers;
DROP TABLE waitlist_entries;
