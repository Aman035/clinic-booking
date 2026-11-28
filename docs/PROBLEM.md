# Problem statement: the clinic app

**Scale today:**
- 400 clinics, 1,200 doctors, about 25 lakh registered patients.
- 18,000 appointments a day, and 18,000 reminder messages a day.
- About 8,000 bookings between 9 and 11 a.m., roughly 70 a minute, with bursts of 200 a minute.
- 400 receptionist screens open all day.

**Scale to design for (18 months):**
- 1,500 clinics and 70,000 appointments a day.
- Morning bursts of 1,000 bookings a minute.
- 1,500 live receptionist screens.

**Product directives:**
- A patient must be able to confirm or cancel without installing the app or logging in.
- Everything must work for patients booked over the phone by a receptionist.
- No extra work for clinic staff; the receptionist screen stays the single source of truth.
- A slot is never double-booked unless the doctor has chosen to overbook.
- It must work on an ₹8,000 phone on patchy mobile data.
- This is health data: a link shows the minimum needed, and nothing about the reason for the visit.
- Messaging cost stays under ₹1 per appointment.

**Goals:**
- No-shows from 22% to 12% in one quarter.
- Average wait from 55 minutes to 30.
- Clinic cancellations from 40 a quarter to under 15.
- App rating back to 4.2 within six months.
- Booking screen loads in under 2 seconds at the morning peak.

**Load demonstration for the build:** 200 people try to take the same freed slot at the same
moment, and exactly one gets it.
