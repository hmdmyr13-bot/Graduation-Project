# ICRS – Intelligent Classroom Reservation System

Graduation project, Group 15020 · Department of Computer Science · Jazan University.
A local web application built from the project report (`GP-CS Report Template_UPDATE.docx`), the room list
(`ROOM OF G CLASS.pdf`) and the BS-CS study plan (`BS-CS-Curriculam Plan-160 Credits.pdf`).

## التشغيل السريع

1. يحتاج Node.js إصدار 22.13 أو أحدث (مثبّت على هذا الجهاز).
2. اضغط مرتين على `start.bat`، وسيفتح المتصفح على `http://localhost:3000`.
3. أنشئ حساباً جديداً ببريدك الجامعي من صفحة الدخول، أو ادخل بحساب مسؤول النظام.
4. لإيقاف النظام أغلق نافذة الأوامر أو اضغط `Ctrl+C`.
5. زر القمر / الشمس أعلى الصفحة يبدّل بين الوضع الفاتح والداكن، ويُحفظ اختيارك في المتصفح. إذا لم تختر، يتبع النظام إعداد جهازك.

The same from a terminal inside this folder:

| Command | What it does |
|---|---|
| `npm start` | Starts the server and opens the browser (creates and fills the database on first run) |
| `npm run reset` | Deletes the database and rebuilds it from the data files |
| `npm test` | Runs the automated API tests on a temporary database |

No packages need to be installed: the server uses only Node.js built-ins, including its SQLite module.

### Accounts

**Sign-up.** Students and faculty create their own account on the sign-in page (*Create a new account*) with
their university email, their name and a password of their choice (at least 8 characters, letters and numbers).
The email decides the kind of account (students and faculty have different domains):

| Account | University email | Rule before `@` |
|---|---|---|
| Student | `202201760@stu.jazanu.edu.sa` | the 9-digit university number; its first four digits are a year from 2017 to 2040 |
| Faculty | `aalharbi@jazanu.edu.sa` | letters (and digits) |

A 4-digit code is then emailed to that address, and the account is created only when that code is entered
(it works for 10 minutes and 5 tries; a new one can be asked for after a minute). After that, people sign in with
their university email and password.

**Administrator.** Signs in with the username `hmdmyr-ICRS-ad@s`. Its password is not written anywhere in the
project, only its scrypt hash (in `src/seed.js`); the owner of the project has it. Give the administrator account
an email (*Users*) so it can use *Forgot your password?* too.

**Passwords.**
- *Change password*: anyone signed in clicks their name at the top (*My account*); the current password is needed.
- *Forgot your password?* (sign-in page): a 4-digit code is emailed to the account's address (10 minutes, 5 tries),
  then a new password is chosen. The answer looks the same for an email with no account, so the form cannot reveal
  who has one.
- An administrator can also set a new password for anyone from *Users*.
- Any new password (all three ways) signs the account out on its other devices.

**Protection against guessing.** Five wrong passwords for one account from one address pause signing in to it
from there for 15 minutes (even with the right password); 100 from one address pause that address. The form says
how many tries are left. Code emails (sign-up and password reset) are capped at 5 per email address per hour,
30 per visitor address per hour (a campus can share one address) and 300 per day for the whole site, so the
sending Gmail account cannot be used to flood inboxes. Behind the Cloudflare tunnel the visitor's real address
comes from the `CF-Connecting-IP` header (trusted only on requests that reach the server from this computer).

**Sending the codes.** Copy `mail.example.json` to `mail.json` (kept out of git), fill in a Gmail address and its
16-letter app password (the Google account needs 2-Step Verification: Google Account → Security → App passwords),
set `"enabled": true` and restart. Until then nothing is sent: each code is printed in the server window, so sign-up
can still be tried. The startup message says which mode is on. (Outlook.com accounts such as `ICRS1@outlook.sa`
refuse password login for sending, `535 5.7.139 SmtpClientAuthentication is disabled`; they would need OAuth.)

**Demo data.** The generated timetable and bookings belong to demo accounts (`instructor`, `student`, `student2`,
`dr.khalid`, …, password `123456`). They are no longer shown on the sign-in page, and `server.js` locks the ones that still have that password at
startup (an administrator can give one a new password from *Users*). The automated tests still use them on their
own temporary database.

## What the report asked for, and where it is

| Report item | In the application |
|---|---|
| Use case: Login / Logout | Login page, sign-out button |
| View Dashboard, View Daily Schedule | **Dashboard**: live room counts, today's lectures, upcoming bookings |
| Search Available Classrooms | **Find a room** → *Smart search*: by time (date, time, number of people, room type, floor) or by a specific room (its three nearest free times) |
| Reserve Classroom «include» Check Booking Conflict | Reserve dialog; every booking is checked against lectures, reservations and maintenance |
| Cancel Reservation, View Reservation Status | **My reservations** |
| Admin: Manage Reservations | **Requests** (approve / reject with a reason; conflicts re-checked before approval) |
| Admin: Manage Classrooms, Manage Maintenance Status | **Classrooms** (add / edit / delete, mark a room faulty until a date) |
| Admin: Manage Users | **Users** (accounts, roles, student course enrolments) |
| Admin: Upload Timetable (automated schedule analysis) | **Timetable**: upload an Excel or CSV file, check the three conditions, then apply |
| Room status Available / Busy / Faulty | **Room status** board, refreshed every minute, plus a day timeline per room |
| DFD 5.0 Notification Management | Bell menu: request decisions, maintenance and timetable clashes |
| DFD 6.0 Reports & Analytics | Admin dashboard: utilisation per floor and room type, busiest rooms, idle rooms |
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
- **Smart search by room.** Type a room code (`G188`, `g188`, `G-91`) and a duration, and the system offers the
  room's three nearest free times from now on (working days, booking hours, one per free gap, skipping lectures,
  bookings, pending requests and maintenance), each with a *Book* button that opens the booking form already filled in.
- **Timetable analysis.** The uploaded file is checked before anything changes. The analysis:
  - reads Excel workbooks (`.xlsx`) and CSV files (UTF-8, or Windows Arabic from older Excel), with English or Arabic
    column headers, including the university system's export as it is: title rows above the header, a merged
    *Time* header with *From / To* below it, and follow-on rows that hold a section's second meeting;
  - reads days as names or numbers (`Sun/Tue`, `الأحد والثلاثاء`, `2` = Monday, where 1 = Sunday), times with
    `AM/PM` or `ص/م`, and afternoon times written without PM (`1:30` → 13:30);
  - normalises room numbers (`g91`, `F095 - قاعة دراسية` → `G091`, `F095`);
  - lists rows it cannot read (unknown room, day or time) and skips them;
  - lists existing reservations the new timetable would collide with, and notifies those users on import.

  The timetable is **accepted only when all three conditions hold**; otherwise it is rejected and nothing changes:

  | Condition | Shown as | Rule |
  |---|---|---|
  | Courses | لا يوجد تعارض في المواد | A course's theory (نظري) and lab (عملي) for the same student group (التسلسل, or the section when there is no sequence column) do not overlap |
  | Time | لا يوجد تعارض في الوقت | A room holds one lecture at a time |
  | Instructors | لا يوجد تعارض في وقت مواد الدكاترة | An instructor (matched by staff number or name) teaches one lecture at a time; department placeholders such as "Mathematics Dept." are not checked |

  A failed condition has a **Show details** button that lists each clash with the course, section, room, instructor
  and row number. In *Add to the current timetable* mode the lectures already in the timetable take part in all checks.

## Where the data comes from

| File | Source | Contents |
|---|---|---|
| `data/rooms.json` | ROOM OF G CLASS.pdf | 87 rooms: 26 in G (all labs), 53 in F (37 classrooms, 16 labs), 8 in S (7 classrooms, 1 lab) |
| `data/courses.json` | BS-CS study plan | 70 courses with level and credit hours, including electives and selected topics |
| `data/sample-timetable.csv` | Generated | A conflict-free weekly timetable (202 lectures) built from the study plan, for the demo |

Things that are **not** in the source files and were filled in as placeholders:

- **Seat counts.** The room list has none, so each room got an estimate by type. Edit them under **Classrooms**.
- **The timetable.** It is generated. Upload the real one under **Timetable** (*Template* downloads an example file).
- **G / F / S** are shown as floors ('الدور G' / 'Floor G'). The database column keeps the ERD name `building`.
- **Digits are always 0-9**, in Arabic and English. Dates and times are entered with the app's own calendar and
  hour / minute lists, because the browser's built-in pickers follow the computer's language and can show Arabic-Indic digits.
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
| `signups`, `password_resets` | emailed 4-digit codes waiting to be entered (sign-up, forgot password) |
| `mail_log` | code emails asked for, to cap them per visitor address and per day |
| `reservations_trash` | requests the administrator deleted, restorable for two hours |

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
│  ├─ timetable.js        timetable reading, the three acceptance checks, import / export
│  ├─ xlsx.js             Excel (.xlsx) reader built on zlib (no packages)
│  ├─ seed.js             loads rooms and courses, demo accounts, generated timetable
│  ├─ auth.js             password hashing and sessions
│  ├─ accounts.js         sign-up, forgot / change password, emailed codes and their limits
│  ├─ guard.js            pauses signing in after too many wrong passwords
│  ├─ mail.js             small SMTP client for the code emails
│  ├─ db.js               SQLite schema
│  ├─ notify.js, time.js, http.js
├─ public/                the web interface (Arabic / English, RTL aware, light / dark theme)
│  ├─ index.html, css/style.css, js/app.js, js/ui.js, js/i18n.js, js/theme.js
├─ data/                  rooms.json, courses.json, sample-timetable.csv, icrs.db (created on first run)
└─ test/api.test.js       automated tests (npm test)
```

## Booking rules

- Bookings can be made between 07:00 and 22:00, for up to 6 hours, up to 90 days ahead.
- Bookings that start in the past are rejected.
- **A student can hold at most 2 open bookings** (pending or approved, not over yet), which with the rule below
  means two different rooms. At the limit, the searches say so and show no *Book* buttons until one is cancelled,
  rejected or over. Instructors have no limit.
- **Students book at least two hours ahead.** A student's request must start two hours from now or later; sooner
  windows list no rooms (the search offers the earliest allowed time instead), the smart search by room starts
  there, and the booking form moves a too-near time to it. Instructors are not bound by this.
- **One open request per room (students).** While a student's request for a room waits for an answer, they cannot
  ask for that room again. After a rejection they can; after an approval, not until that booking is over. The
  searches mark such rooms ("your request is pending" / "you have a booking here").
- The number of people cannot exceed the room's seats.
- A room under maintenance cannot be booked until its back-in-service date. If an administrator puts a room under
  maintenance, everyone holding a reservation in it is notified.
- **Lecture times belong to the lectures.** Nobody (student, instructor or administrator) can book a room while the
  timetable has a lecture in it. When a new timetable is applied, upcoming bookings (approved or pending) that fall in
  its lecture times are cancelled and their owners notified; the analysis lists them before anything is applied.
- **A booked slot is held.** A student's request holds the room from the moment it is sent, while it waits for
  approval, and an approved booking holds it until it ends, so no other student or instructor can book it.
  A rejected or cancelled request holds nothing: the time is free again at once for everyone.
- **A time that has already started** can still be booked from now on: the booking form moves the start to the
  next five minutes (for example a slot freed by a request rejected after its start time).
- **The current timetable shows both.** *Timetable → Current timetable* lists the weekly lectures and the upcoming
  bookings together (filter: all / lectures / bookings). *Delete current timetable* removes every lecture after a
  confirmation (between terms, say): all rooms become available at those times; bookings are kept.
- **Cleaning up requests.** On *Requests*, finished requests (rejected, cancelled, approved bookings that are
  over, pending requests whose time passed unanswered) can be deleted one by one, or a whole tab at once with
  *Clean up this list*. Open requests and bookings that have not ended cannot be deleted. Deleted requests go to
  the *Trash* tab for two hours, where they can be restored (the last one, all, or one by one); after two hours
  they are deleted from the system for good.
- **Emergency cancellation.** An administrator can cancel any upcoming approved booking, from *Requests* or from the
  current timetable, with an optional reason. The room is free again at once and the owner gets a notification
  with the reason.

To reach the app from other devices on the same network (for a demo on a phone), start it with
`set HOST=0.0.0.0` before `npm start`.

**A public link (any phone, any network).** With the server running, start a free Cloudflare quick tunnel:
`cloudflared tunnel --url http://localhost:3000` ([download](https://github.com/cloudflare/cloudflared/releases/latest)). It prints
an `https://….trycloudflare.com` address that works while that window and the server stay open; the address changes
each time. The server locks the demo accounts that still use the public password `123456` every time it starts, so
nobody can sign in with them from outside.
