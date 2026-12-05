INSERT INTO providers (id, name, specialty) VALUES
  ('dr-chen', 'Dr. Maya Chen', 'General Dentistry'),
  ('dr-patel', 'Dr. Arjun Patel', 'General Dentistry'),
  ('hyg-lee', 'Jamie Lee, RDH', 'Hygiene')
ON CONFLICT (id) DO NOTHING;

INSERT INTO patients (name, phone, notes) VALUES
  ('Jordan Ellis', '+15550142', 'Prefers afternoon appointments.'),
  ('Sam Rivera', '+15550177', 'New patient, referred by a friend.'),
  ('Alex Morgan', '+15550199', 'Sensitive to cold water.')
ON CONFLICT (phone) DO NOTHING;

INSERT INTO appointments (provider_id, patient_name, patient_phone, starts_at, reason, status)
SELECT 'dr-chen', 'Jordan Ellis', '+15550142',
       (date_trunc('day', now() AT TIME ZONE 'America/New_York') + interval '3 days 15 hours')
         AT TIME ZONE 'America/New_York',
       'cleaning', 'booked'
WHERE NOT EXISTS (
  SELECT 1 FROM appointments WHERE patient_phone = '+15550142' AND status = 'booked'
);

INSERT INTO appointments (provider_id, patient_name, patient_phone, starts_at, reason, status)
SELECT 'hyg-lee', 'Sam Rivera', '+15550177',
       (date_trunc('day', now() AT TIME ZONE 'America/New_York') + interval '4 days 10 hours')
         AT TIME ZONE 'America/New_York',
       'cleaning', 'booked'
WHERE NOT EXISTS (
  SELECT 1 FROM appointments WHERE patient_phone = '+15550177' AND status = 'booked'
);
