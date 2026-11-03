# ICRS – Intelligent Classroom Reservation System

Graduation project, Group 15020 · Department of Computer Science · Jazan University.
A local web application built from the project report (`GP-CS Report Template_UPDATE.docx`), the room list
(`ROOM OF G CLASS.pdf`) and the BS-CS study plan (`BS-CS-Curriculam Plan-160 Credits.pdf`).

## التشغيل السريع

1. يحتاج Node.js إصدار 22.13 أو أحدث (مثبّت على هذا الجهاز).
2. اضغط مرتين على `start.bat`، وسيفتح المتصفح على `http://localhost:3000`.
3. ادخل بأحد الحسابات التجريبية من صفحة الدخول.
4. لإيقاف النظام أغلق نافذة الأوامر أو اضغط `Ctrl+C`.

The same from a terminal inside this folder:

| Command | What it does |
|---|---|
| `npm start` | Starts the server and opens the browser (creates and fills the database on first run) |
| `npm run reset` | Deletes the database and rebuilds it from the data files |
| `npm test` | Runs the automated API tests on a temporary database |

No packages need to be installed: the server uses only Node.js built-ins, including its SQLite module.

### Demo accounts

| Role | Username | Password |
|---|---|---|
| Administrator | `admin` | `admin123` |
| Instructor | `instructor` (Dr. Ahmed Al-Harbi) | `123456` |
| Student | `student` (level 9) · `student2` (level 5) | `123456` |

The other instructors (`dr.khalid`, `dr.fahad`, `dr.omar`, …) also use `123456`.

## What the report asked for, and where it is

| Report item | In the application |
|---|---|
| Use case: Login / Logout | Login page, sign-out button |
| View Dashboard, View Daily Schedule | **Dashboard** (live room counts, today's lectures, upcoming bookings) and **My schedule** (weekly) |
| Search Available Classrooms | **Find a room**: date, time, number of people, room type, building |
| Reserve Classroom «include» Check Booking Conflict | Reserve dialog; every booking is checked against lectures, reservations and maintenance |
| Cancel Reservation, View Reservation Status | **My reservations** |
| Admin: Manage Reservations | **Requests** (approve / reject with a reason; conflicts re-checked before approval) |
| Admin: Manage Classrooms, Manage Maintenance Status | **Classrooms** (add / edit / delete, mark a room faulty until a date) |
| Admin: Manage Users | **Users** (accounts, roles, student course enrolments) |
| Admin: Upload Timetable (automated schedule analysis) | **Timetable**: upload a CSV, see the analysis, then import |
| Room status Available / Busy / Faulty | **Room status** board, refreshed every minute, plus a day timeline per room |
| DFD 5.0 Notification Management | Bell menu: request decisions, maintenance and timetable clashes |
| DFD 6.0 Reports & Analytics | Admin dashboard: utilisation per building and room type, busiest rooms, idle rooms |
| 3-tier architecture | `public/` presentation · `src/` application logic · SQLite data layer |

The note under the use case diagram ("students cannot directly book a classroom; they need permission from the
admin") is implemented as: **student bookings are sent as requests and wait for approval; instructor bookings are
confirmed immediately**. A pending request already holds the slot, so two people cannot ask for the same room and time.

### The "intelligent" parts

- **Room ranking.** Free rooms are scored and the best three are shown first: right size for the group (fewest empty
  seats), a quiet day for that room (spreads the load) and free time after the booking.
- **Alternatives on conflict.** When a booking clashes, the system offers the same room at the nearest free times
  (same day and the next working days) and similar rooms that are free at the requested time.
- **Nearby times.** When nothing matches, the search suggests the closest time windows that do have free rooms.
- **Timetable analysis.** The uploaded file is checked before anything changes. The analysis:
  - accepts English or Arabic column headers;
  - reads multi-day rows (`Sun/Tue`, `الأحد والثلاثاء`) and afternoon times written without PM (`1:30` → 13:30);
  - normalises room numbers (`g91` → `G091`);
  - rejects room clashes;
  - warns about instructors teaching two lectures at once;
  - lists existing reservations the new timetable would collide with, and notifies those users on import.

## Where the data comes from

| File | Source | Contents |
|---|---|---|
| `data/rooms.json` | ROOM OF G CLASS.pdf | 87 rooms: 26 in G (all labs), 53 in F (37 classrooms, 16 labs), 8 in S (7 classrooms, 1 lab) |
| `data/courses.json` | BS-CS study plan | 70 courses with level and credit hours, including electives and selected topics |
| `data/sample-timetable.csv` | Generated | A conflict-free weekly timetable (202 lectures) built from the study plan, for the demo |

Things that are **not** in the source files and were filled in as placeholders:

- **Seat counts.** The room list has none, so each room got an estimate by type. Edit them under **Classrooms**.
- **The timetable.** It is generated. Upload the real one under **Timetable** (*Template* downloads an example file).
- **G / F / S** are shown as buildings, as in the ERD. If they are floors (Ground, First, Second), only the labels change.
- The study plan uses **COMP 556** for both *Internet of Things* and *Soft Computing*. Only IoT is kept.

## Database (data layer)

The four ERD entities, with the fields the features need, plus four supporting tables:

| Table | Main columns |
|---|---|
| `users` | username, name, role (student / instructor / admin), email, password hash (scrypt) |
| `classrooms` | room_no, building, name_ar, name_en, type, capacity, maintenance, maintenance_note, maintenance_until |
| `schedules` | classroom, course_code, section, instructor, day_of_week, start_time, end_time |
| `reservations` | user, classroom, date, start_time, end_time, purpose, attendees, status, admin_note, decided_by |
| `courses` | code, name, level, credits, kind, track |
| `enrollments` | student, course_code, section |
| `notifications` | user, kind, data, is_read |
| `sessions` | login sessions |

Compared with the ERD in the report:

- **CLASSROOM** gains a status (maintenance fields) and a type.
- **RESERVATION** has separate start and end times plus a status.
- **SCHEDULE** is linked to a course, section and instructor.

Update the report's ERD and class diagram to match.

## Project structure

```
ICRS/
├─ start.bat              double-click to run on Windows
├─ server.js              entry point (--reset, --open)
├─ src/
│  ├─ app.js              HTTP server and JSON API (/api/...)
│  ├─ availability.js     room status, conflict detection, ranking, alternatives
│  ├─ reservations.js     booking rules, approval, cancellation
│  ├─ timetable.js        CSV parsing and timetable analysis / import / export
│  ├─ seed.js             loads rooms and courses, demo accounts, generated timetable
│  ├─ auth.js             password hashing and sessions
│  ├─ db.js               SQLite schema
│  ├─ notify.js, time.js, http.js
├─ public/                the web interface (Arabic / English, RTL aware)
│  ├─ index.html, css/style.css, js/app.js, js/ui.js, js/i18n.js
├─ data/                  rooms.json, courses.json, sample-timetable.csv, icrs.db (created on first run)
└─ test/api.test.js       automated tests (npm test)
```

## Booking rules

- Bookings can be made between 07:00 and 22:00, for up to 6 hours, up to 90 days ahead.
- Bookings that start in the past are rejected.
- A student can hold at most 5 active (pending or approved) reservations.
- The number of people cannot exceed the room's seats.
- A room under maintenance cannot be booked until its back-in-service date. If an administrator puts a room under
  maintenance, everyone holding a reservation in it is notified.

To reach the app from other devices on the same network (for a demo on a phone), start it with
`set HOST=0.0.0.0` before `npm start`.
